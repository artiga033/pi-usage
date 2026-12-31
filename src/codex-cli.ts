import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { CodexUsage, UsageContext } from "./types.ts";
import { readStoredCredential, resolveBoundProviderAuth } from "./auth.ts";
import {
	OPENAI_DIRECT_SCOPE,
	OPENAI_PROVIDER,
	codexCliBin,
	codexCliTimeoutMs,
} from "./config.ts";
import { clampPercent } from "./format.ts";
import { bearerToken } from "./headers.ts";
import { httpOrigin, unrefTimer } from "./http.ts";
import { jsonNumber, jsonObject } from "./json.ts";

const MAX_CODEX_CLI_OUTPUT = 256 * 1024;
const CODEX_CLI_ARGS = [
	["app-server", "--listen", "stdio://"],
	["app-server"],
] as const;

// ───────── OpenAI ChatGPT plan detection ─────────

/**
 * True when pi's `openai` provider is using Sign in with ChatGPT OAuth rather
 * than an API key or a custom gateway. The direct token cannot query ChatGPT
 * usage endpoints, so this only gates the local Codex CLI fallback.
 */
export async function isOpenAIChatGPTPlanActive(
	ctx: Pick<UsageContext, "modelRegistry">,
): Promise<boolean> {
	const stored = await readStoredCredential(OPENAI_PROVIDER);
	if (stored?.type !== "oauth" || !Array.isArray(stored.scopes) || !stored.scopes.includes(OPENAI_DIRECT_SCOPE)) {
		return false;
	}
	const resolved = await resolveBoundProviderAuth(ctx, OPENAI_PROVIDER);
	if (!resolved) return false;
	const token = bearerToken(resolved.headers) ?? resolved.apiKey;
	if (!token || token.startsWith("sk-")) return false;
	return httpOrigin(resolved.baseUrl) === "https://api.openai.com";
}

// ───────── Codex CLI rate-limit parsing ─────────

interface CliWindow {
	usedPercent: number;
	windowMinutes?: number;
	resetAt?: number;
}

function parseCliWindow(value: unknown): CliWindow | undefined {
	const window = jsonObject(value);
	if (!window) return undefined;
	const used = jsonNumber(window.usedPercent);
	if (used === undefined) return undefined;
	const minutes = jsonNumber(window.windowDurationMins);
	const resetsAt = jsonNumber(window.resetsAt);
	return {
		usedPercent: clampPercent(used),
		windowMinutes: minutes !== undefined && minutes > 0 ? minutes : undefined,
		resetAt: resetsAt !== undefined && resetsAt > 0 ? Math.round(resetsAt) : undefined,
	};
}

function pickRateLimitSnapshot(root: Record<string, unknown>): Record<string, unknown> | undefined {
	const direct = jsonObject(root.rateLimits);
	if (direct) return direct;

	const byId = jsonObject(root.rateLimitsByLimitId);
	if (byId) {
		const entries = Object.entries(byId)
			.map(([key, value]) => ({ key, snapshot: jsonObject(value) }))
			.filter((entry): entry is { key: string; snapshot: Record<string, unknown> } => entry.snapshot !== undefined);
		const codex = entries.find((entry) => entry.key === "codex" || entry.snapshot.limitId === "codex");
		if (codex) return codex.snapshot;
		if (entries.length === 1) return entries[0].snapshot;
	}

	return root;
}

/** Convert the Codex app-server `account/rateLimits/read` result into CodexUsage. */
export function parseCodexCliRateLimits(value: unknown): CodexUsage | undefined {
	const root = jsonObject(value);
	if (!root) return undefined;
	const snapshot = pickRateLimitSnapshot(root);
	if (!snapshot) return undefined;

	const primary = parseCliWindow(snapshot.primary);
	const secondary = parseCliWindow(snapshot.secondary);
	const reachedType = typeof snapshot.rateLimitReachedType === "string" && snapshot.rateLimitReachedType.trim()
		? snapshot.rateLimitReachedType.trim()
		: undefined;
	const spendControlReached = snapshot.spendControlReached === true;
	const rateLimited = reachedType !== undefined
		|| spendControlReached
		|| (primary?.usedPercent ?? 0) >= 100
		|| (secondary?.usedPercent ?? 0) >= 100;
	if (!primary && !secondary && !rateLimited) return undefined;

	const nowSec = Math.round(Date.now() / 1000);
	const resetFields = (window: CliWindow | undefined, fallbackMinutes: number) => ({
		usedPercent: window?.usedPercent,
		windowMinutes: window?.windowMinutes ?? fallbackMinutes,
		resetAt: window?.resetAt ?? 0,
		resetAfterSeconds: window?.resetAt !== undefined ? Math.max(0, window.resetAt - nowSec) : 0,
	});
	const primaryFields = resetFields(primary, 300);
	const secondaryFields = resetFields(secondary, 10080);
	const credits = jsonObject(snapshot.credits);
	const creditsBalanceNumber = jsonNumber(credits?.balance);
	const creditsBalance = typeof credits?.balance === "string"
		? credits.balance
		: creditsBalanceNumber !== undefined ? String(creditsBalanceNumber) : "";
	const planType = typeof snapshot.planType === "string" && snapshot.planType.trim()
		? snapshot.planType.trim()
		: "unknown";

	return {
		planType,
		activeLimit: "unknown",
		rateLimited,
		primaryUsedPercent: primaryFields.usedPercent,
		secondaryUsedPercent: secondaryFields.usedPercent,
		primaryWindowMinutes: primaryFields.windowMinutes,
		secondaryWindowMinutes: secondaryFields.windowMinutes,
		primaryResetAfterSeconds: primaryFields.resetAfterSeconds,
		secondaryResetAfterSeconds: secondaryFields.resetAfterSeconds,
		primaryResetAt: primaryFields.resetAt,
		secondaryResetAt: secondaryFields.resetAt,
		primaryOverSecondaryLimitPercent: 0,
		creditsHasCredits: credits?.hasCredits === true,
		creditsBalance,
		creditsUnlimited: credits?.unlimited === true,
		source: "codex_cli",
	};
}

// ───────── Codex CLI app-server invocation ─────────

type RunOutcome =
	| { status: "ok"; result: unknown }
	| { status: "unavailable"; retryable: boolean };

function sendJsonRpc(child: ChildProcessWithoutNullStreams, message: unknown): void {
	if (!child.stdin.writable) return;
	child.stdin.write(`${JSON.stringify(message)}\n`);
}

function runCodexAppServer(
	args: readonly string[],
	signal: AbortSignal | undefined,
	timeoutMs: number,
): Promise<RunOutcome> {
	return new Promise((resolve) => {
		let child: ChildProcessWithoutNullStreams;
		let settled = false;
		let buffer = "";
		let timer: ReturnType<typeof setTimeout> | undefined;

		const finish = (outcome: RunOutcome): void => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			try { child.stdin.end(); } catch {}
			try { child.kill("SIGTERM"); } catch {}
			resolve(outcome);
		};
		const onAbort = (): void => finish({ status: "unavailable", retryable: false });

		if (signal?.aborted) {
			resolve({ status: "unavailable", retryable: false });
			return;
		}

		try {
			child = spawn(codexCliBin(), [...args], { stdio: ["pipe", "pipe", "pipe"] });
		} catch {
			resolve({ status: "unavailable", retryable: false });
			return;
		}

		child.stderr.resume();
		child.on("error", () => finish({ status: "unavailable", retryable: false }));
		child.on("exit", () => finish({ status: "unavailable", retryable: true }));
		child.stdin.on("error", () => finish({ status: "unavailable", retryable: false }));

		timer = setTimeout(
			() => finish({ status: "unavailable", retryable: false }),
			timeoutMs,
		);
		unrefTimer(timer);
		signal?.addEventListener("abort", onAbort, { once: true });

		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			buffer += chunk;
			if (buffer.length > MAX_CODEX_CLI_OUTPUT) {
				finish({ status: "unavailable", retryable: false });
				return;
			}
			for (;;) {
				const newline = buffer.indexOf("\n");
				if (newline < 0) break;
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				if (!line) continue;

				let message: unknown;
				try {
					message = JSON.parse(line);
				} catch {
					continue;
				}
				const object = jsonObject(message);
				if (!object) continue;

				if (object.id === 1 || object.id === "1") {
					if (object.error !== undefined) {
						finish({ status: "unavailable", retryable: false });
						return;
					}
					sendJsonRpc(child, { jsonrpc: "2.0", method: "initialized" });
					sendJsonRpc(child, {
						jsonrpc: "2.0",
						id: 2,
						method: "account/rateLimits/read",
						params: null,
					});
				} else if (object.id === 2 || object.id === "2") {
					if (object.error !== undefined) {
						finish({ status: "unavailable", retryable: false });
						return;
					}
					finish({ status: "ok", result: object.result });
					return;
				}
			}
		});

		sendJsonRpc(child, {
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {
				clientInfo: { name: "pi-usage", title: "pi-usage", version: "0.0.0" },
				capabilities: { experimentalApi: true },
			},
		});
	});
}

/**
 * Query ChatGPT plan rate limits through the locally installed Codex CLI's
 * app-server. Returns undefined when the CLI is missing, not logged in, or
 * unable to answer, so the fallback never adds noise for non-Codex users.
 */
export async function checkCodexCliUsage(signal?: AbortSignal): Promise<CodexUsage | undefined> {
	const timeoutMs = codexCliTimeoutMs();
	for (const args of CODEX_CLI_ARGS) {
		if (signal?.aborted) return undefined;
		const outcome = await runCodexAppServer(args, signal, timeoutMs);
		if (outcome.status === "ok") return parseCodexCliRateLimits(outcome.result);
		if (!outcome.retryable) return undefined;
	}
	return undefined;
}

import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { checkCodexCliUsage, isOpenAIChatGPTPlanActive, parseCodexCliRateLimits } from "./src/codex-cli.ts";
import type { UsageContext } from "./src/types.ts";

const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousCodexBin = process.env.PI_USAGE_CODEX_BIN;
let agentDir: string;

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "pi-usage-codex-cli-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	delete process.env.PI_USAGE_CODEX_BIN;
});

afterEach(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	if (previousCodexBin === undefined) delete process.env.PI_USAGE_CODEX_BIN;
	else process.env.PI_USAGE_CODEX_BIN = previousCodexBin;
	rmSync(agentDir, { recursive: true, force: true });
});

function context(provider: string, auth: { apiKey?: string; baseUrl?: string }): UsageContext {
	return {
		modelRegistry: {
			find: () => undefined,
			getProviderAuth: async (id: string) => id === provider ? { auth, source: "test" } : undefined,
			getProvider: (id: string) => id === provider ? { baseUrl: auth.baseUrl, getModels: () => [] } : undefined,
		},
	} as unknown as UsageContext;
}

function writeOpenAICredential(scopes: string[] | undefined): void {
	writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ openai: {
		type: "oauth",
		access: "new-chatgpt-token",
		refresh: "refresh-token",
		expires: Date.now() + 3_600_000,
		clientId: "oaiapp_test",
		...(scopes ? { scopes } : {}),
	} }));
}

test("detects only active Sign in with ChatGPT credentials on the official OpenAI origin", async () => {
	writeOpenAICredential(["chatgpt.tokens.use.direct", "openid"]);
	const active = context("openai", { apiKey: "new-chatgpt-token", baseUrl: "https://api.openai.com/v1" });
	assert.equal(await isOpenAIChatGPTPlanActive(active), true);

	assert.equal(
		await isOpenAIChatGPTPlanActive(context("openai", { apiKey: "new-chatgpt-token", baseUrl: "https://gateway.example/v1" })),
		false,
	);
	assert.equal(
		await isOpenAIChatGPTPlanActive(context("openai", { apiKey: "sk-api-key", baseUrl: "https://api.openai.com/v1" })),
		false,
	);

	writeOpenAICredential(["openid"]);
	assert.equal(
		await isOpenAIChatGPTPlanActive(context("openai", { apiKey: "new-chatgpt-token", baseUrl: "https://api.openai.com/v1" })),
		false,
	);

	writeOpenAICredential(["chatgpt.tokens.use.direct"]);
	assert.equal(
		await isOpenAIChatGPTPlanActive(context("openai-codex", { apiKey: "legacy-token", baseUrl: "https://chatgpt.com/backend-api" })),
		false,
	);
});

test("parses Codex CLI rate-limit snapshots into CodexUsage", () => {
	const resetPrimary = Math.round(Date.now() / 1000) + 3600;
	const resetSecondary = resetPrimary + 86_400;
	const usage = parseCodexCliRateLimits({
		rateLimits: {
			planType: "plus",
			primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: resetPrimary },
			secondary: { usedPercent: 55, windowDurationMins: 10080, resetsAt: resetSecondary },
			credits: { hasCredits: true, unlimited: false, balance: "7.5" },
		},
	});
	assert.ok(usage);
	assert.equal(usage.source, "codex_cli");
	assert.equal(usage.planType, "plus");
	assert.equal(usage.primaryUsedPercent, 42);
	assert.equal(usage.primaryWindowMinutes, 300);
	assert.equal(usage.primaryResetAt, resetPrimary);
	assert.ok(usage.primaryResetAfterSeconds > 0);
	assert.equal(usage.secondaryUsedPercent, 55);
	assert.equal(usage.secondaryWindowMinutes, 10080);
	assert.equal(usage.secondaryResetAt, resetSecondary);
	assert.equal(usage.creditsHasCredits, true);
	assert.equal(usage.creditsBalance, "7.5");
	assert.equal(usage.rateLimited, false);

	const byId = parseCodexCliRateLimits({
		rateLimitsByLimitId: {
			codex: {
				limitId: "codex",
				primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: resetPrimary },
				secondary: null,
			},
		},
	});
	assert.ok(byId);
	assert.equal(byId.rateLimited, true);
	assert.equal(byId.primaryUsedPercent, 100);
	assert.equal(byId.secondaryUsedPercent, undefined);

	assert.equal(parseCodexCliRateLimits({ rateLimits: { primary: null, secondary: null } }), undefined);
	assert.equal(parseCodexCliRateLimits(null), undefined);
});

function fakeCodexScript(body: string): string {
	const scriptPath = join(agentDir, "codex");
	writeFileSync(scriptPath, `#!${process.execPath}\n${body}\n`);
	chmodSync(scriptPath, 0o755);
	return scriptPath;
}

const RATE_LIMIT_SERVER = `
process.stdin.setEncoding("utf8");
let buffer = "";
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	for (;;) {
		const newline = buffer.indexOf("\\n");
		if (newline < 0) break;
		const line = buffer.slice(0, newline).trim();
		buffer = buffer.slice(newline + 1);
		if (!line) continue;
		const message = JSON.parse(line);
		if (message.id === 1) {
			process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }) + "\\n");
		} else if (message.method === "account/rateLimits/read") {
			process.stdout.write(JSON.stringify({
				jsonrpc: "2.0",
				id: 2,
				result: {
					rateLimits: {
						planType: "pro",
						primary: { usedPercent: 17, windowDurationMins: 300, resetsAt: ${Math.round(Date.now() / 1000) + 3600} },
						secondary: { usedPercent: 3, windowDurationMins: 10080, resetsAt: ${Math.round(Date.now() / 1000) + 86_400} },
					},
				},
			}) + "\\n");
		}
	}
});
`;

test("queries the local Codex CLI app-server and hides missing or unauthenticated CLIs", async () => {
	process.env.PI_USAGE_CODEX_BIN = fakeCodexScript(RATE_LIMIT_SERVER);
	const usage = await checkCodexCliUsage();
	assert.ok(usage);
	assert.equal(usage.planType, "pro");
	assert.equal(usage.primaryUsedPercent, 17);
	assert.equal(usage.secondaryUsedPercent, 3);
	assert.equal(usage.source, "codex_cli");

	process.env.PI_USAGE_CODEX_BIN = fakeCodexScript(`
process.stdin.setEncoding("utf8");
let buffer = "";
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	for (;;) {
		const newline = buffer.indexOf("\\n");
		if (newline < 0) break;
		const line = buffer.slice(0, newline).trim();
		buffer = buffer.slice(newline + 1);
		if (!line) continue;
		const message = JSON.parse(line);
		if (message.id === 1) {
			process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }) + "\\n");
		} else if (message.method === "account/rateLimits/read") {
			process.stdout.write(JSON.stringify({
				jsonrpc: "2.0",
				id: 2,
				error: { code: -32600, message: "codex account authentication required to read rate limits" },
			}) + "\\n");
		}
	}
});
`);
	assert.equal(await checkCodexCliUsage(), undefined);

	process.env.PI_USAGE_CODEX_BIN = join(agentDir, "missing-codex");
	assert.equal(await checkCodexCliUsage(), undefined);
});

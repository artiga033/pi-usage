/**
 * Unit tests for pi-usage core parsing and formatting helpers.
 * Run with: npm test
 */

import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	clampPercent,
	formatDuration,
	formatResetTime,
	progressBar,
	quotaWindowIsExpired,
	sanitizeDisplayText,
	statusIcon,
	truncate,
	usageColor,
} from "./src/format.ts";
import {
	hasHeaderPrefix,
	headerValue,
	parseHeaderBool,
	parseHeaderNumber,
	parseOptionalNumber,
	parseResetAtSeconds,
	parseRetryAfterSeconds,
	resetAfterFromAt,
	retryResetFields,
} from "./src/headers.ts";
import {
	extractAccountId,
	OPENCODE_GO_USAGE_URL,
	parseBoolValue,
	parseEnvBool,
	parseEnvInt,
	readJsonObject,
	resolveConfigValue,
	widgetSettingFromConfig,
} from "./src/config.ts";
import {
	checkCodexUsageFromUsageApi,
	parseCodexUsageHeaders,
	windowMinutes,
	windowResetAfterSeconds,
	windowResetAt,
	windowUsedPercent,
} from "./src/codex.ts";
import {
	cancelResponseBody,
	fetchSameOrigin,
	isSameHttpOrigin,
	readErrorDetail,
	readResponseText,
} from "./src/http.ts";
import { mergeConcurrentFields, runIsolatedTask } from "./src/concurrent.ts";
import { readStoredCredential, resolveBoundProviderAuth } from "./src/auth.ts";
import {
	buildStartupUsageMessage,
	buildUsageWidget,
	codexUsageHasData,
	codexWindowLabel,
	footerUsageColor,
	renderAnthropicWindows,
	renderCodexWindows,
	renderCopilotWindows,
	renderGoWindows,
	renderSubscriptionWindows,
	resetDuration,
	updateFooterStatus,
	usageHasData,
} from "./src/render.ts";
import {
	checkAnthropicUsageFromUsageApi,
	parseAnthropicUsageHeaders,
} from "./src/anthropic.ts";
import {
	getCopilotBaseUrl,
	getCopilotUsageUrl,
	normalizeCopilotDomain,
	parseCopilotUsageHeaders,
	parseCopilotUsagePayload,
} from "./src/copilot.ts";
import {
	checkOpenCodeGoUsage,
	getOpenCodeGoQuotaHeaderWindows,
	hasCompleteGoQuotaData,
	hasOpenCodeGoQuotaHeaders,
	isOpenCodeGoUsageRateLimited,
	parseOpenCodeGoUsageHeaders,
	parseOpenCodeGoUsagePayload,
	reconcileOpenCodeGoRefresh,
} from "./src/opencode-go.ts";
import { parseKimiUsagePayload } from "./src/kimi.ts";
import {
	checkSubscriptionProviderUsage,
	parseSubscriptionUsageHeaders,
	type SubscriptionProviderConfig,
} from "./src/subscription-usage.ts";
import usageExtension from "./index.ts";
import type {
	AnthropicUsage,
	CodexUsage,
	CopilotUsage,
	OpenCodeGoUsage,
	SubscriptionUsage,
	UsageContext,
	UsageSnapshot,
} from "./src/types.ts";

// ───────── Test Fixtures ─────────

/** Plain formatter used where color output is irrelevant. */
const identity = (_color: string, text: string): string => text;

/** Complete CodexUsage with quiet defaults; override what a test cares about. */
function makeCodexUsage(overrides: Partial<CodexUsage> = {}): CodexUsage {
	return {
		planType: "unknown",
		activeLimit: "unknown",
		rateLimited: false,
		primaryUsedPercent: 0,
		secondaryUsedPercent: 0,
		primaryWindowMinutes: 300,
		secondaryWindowMinutes: 10080,
		primaryResetAfterSeconds: 0,
		secondaryResetAfterSeconds: 0,
		primaryResetAt: 0,
		secondaryResetAt: 0,
		primaryOverSecondaryLimitPercent: 0,
		creditsHasCredits: false,
		creditsBalance: "",
		creditsUnlimited: false,
		source: "usage_api",
		...overrides,
	};
}

/** Minimal available OpenCodeGoUsage with provider identity filled in. */
function makeGoUsage(overrides: Partial<OpenCodeGoUsage> = {}): OpenCodeGoUsage {
	return {
		provider: "opencode-go",
		label: "OpenCode Go",
		shortLabel: "Go",
		available: true,
		status: "available",
		...overrides,
	};
}

// ───────── pi auth storage ─────────

describe("readStoredCredential", () => {
	it("reads an OAuth credential through pi's public one-off API", async () => {
		const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-usage-auth-"));
		const credential = {
			type: "oauth" as const,
			access: "access-token",
			refresh: "refresh-token",
			expires: Date.now() + 60_000,
			accountId: "account-id",
		};
		try {
			process.env.PI_CODING_AGENT_DIR = tempDir;
			fs.writeFileSync(path.join(tempDir, "auth.json"), JSON.stringify({ "openai-codex": credential }));
			assert.deepEqual(await readStoredCredential("openai-codex"), credential);
		} finally {
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});
});

// ───────── Refresh orchestration ─────────

describe("usage refresh orchestration", () => {
	it("renders a completed provider while another provider's auth times out", async () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		const previousFetch = globalThis.fetch;
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-usage-refresh-"));
		let commandHandler: ((args: string, ctx: UsageContext) => Promise<void>) | undefined;
		const widgets: string[][] = [];
		const notifications: string[] = [];
		const zaiBaseUrl = "https://api.z.ai/v1";

		try {
			process.env.PI_CODING_AGENT_DIR = tempDir;
			globalThis.fetch = mock.fn(async () => new Response(null, { status: 200 }));

			const pi = {
				registerFlag: () => {},
				getFlag: (name: string) => name === "usage-widget",
				on: () => {},
				registerCommand: (name: string, command: { handler: typeof commandHandler }) => {
					if (name === "usage") commandHandler = command.handler;
				},
			};
			usageExtension(pi as any);
			assert.ok(commandHandler);

			const ctx = {
				hasUI: true,
				cwd: tempDir,
				ui: {
					theme: {
						fg: (_color: string, text: string) => text,
						bold: (text: string) => text,
					},
					setWidget: (_id: string, lines: string[] | undefined) => {
						if (lines) widgets.push(lines);
					},
					setStatus: () => {},
					notify: (message: string) => { notifications.push(message); },
				},
				modelRegistry: {
					find: () => undefined,
					getProviderAuth: (provider: string) => {
						if (provider === "kimi-coding") return new Promise(() => {});
						if (provider === "zai") {
							return Promise.resolve({ auth: { apiKey: "zai-key", baseUrl: zaiBaseUrl }, source: "test" });
						}
						return Promise.resolve(undefined);
					},
					getProvider: (provider: string) => provider === "zai"
						? {
							baseUrl: zaiBaseUrl,
							getModels: () => [{
								id: "glm-test",
								api: "openai-completions",
								baseUrl: zaiBaseUrl,
								cost: { input: 1, output: 1 },
							}],
						}
						: undefined,
				},
				isProjectTrusted: () => false,
			} as any as UsageContext;

			const refresh = commandHandler("", ctx);
			// Allow the dedicated quota endpoint attempt to settle.
			for (let i = 0; i < 50; i += 1) await Promise.resolve();

			const partialWidget = widgets.at(-1)?.join("\n") ?? "";
			assert.match(partialWidget, /Z\.AI/);
			assert.match(partialWidget, /Checking usage limits/);

			mock.timers.tick(30_000);
			await refresh;

			const finalWidget = widgets.at(-1)?.join("\n") ?? "";
			assert.match(finalWidget, /Z\.AI/);
			assert.doesNotMatch(finalWidget, /Checking usage limits/);
			assert.ok(notifications.includes("Some usage checks timed out"));
		} finally {
			mock.timers.reset();
			globalThis.fetch = previousFetch;
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});
});

// ───────── Provider task isolation ─────────

describe("runIsolatedTask", () => {
	it("lets a fast provider complete when a peer times out", async () => {
		let slowAborted = false;
		const slow = runIsolatedTask(async (signal) => {
			signal.addEventListener("abort", () => { slowAborted = true; }, { once: true });
			return new Promise<string>(() => {});
		}, 10);
		const fast = runIsolatedTask(async () => "available", 100);

		const [slowResult, fastResult] = await Promise.all([slow, fast]);
		assert.deepEqual(slowResult, { status: "timed_out" });
		assert.deepEqual(fastResult, { status: "fulfilled", value: "available" });
		assert.equal(slowAborted, true);
	});

	it("distinguishes parent cancellation from a provider timeout", async () => {
		const parent = new AbortController();
		parent.abort();
		let started = false;
		const result = await runIsolatedTask(async () => {
			started = true;
			return "unused";
		}, 100, parent.signal);

		assert.deepEqual(result, { status: "aborted" });
		assert.equal(started, false);
	});

	it("captures provider rejection without rejecting the coordinator", async () => {
		const error = new Error("provider failed");
		const result = await runIsolatedTask(async () => { throw error; }, 100);
		assert.deepEqual(result, { status: "rejected", reason: error });
	});
});

// ───────── mergeConcurrentFields ─────────

describe("mergeConcurrentFields", () => {
	interface Usage {
		status: string;
		quota?: number;
		error?: string;
	}

	it("merges refreshed fields without overwriting a newer passive status", () => {
		const before: Usage = { status: "available", quota: 10 };
		const current: Usage = { status: "rate_limited", quota: 10 };
		const result: Usage = { status: "available", quota: 20, error: "stale error" };

		assert.deepEqual(mergeConcurrentFields(result, before, current, ["quota"]), {
			status: "rate_limited",
			quota: 20,
		});
	});

	it("preserves a field changed by the passive update", () => {
		const before: Usage = { status: "available", quota: 10 };
		const current: Usage = { status: "available", quota: 25 };
		const result: Usage = { status: "available", quota: 20 };

		assert.equal(mergeConcurrentFields(result, before, current, ["quota"]).quota, 25);
	});

	it("fills fields missing from the first passive update", () => {
		const current: Usage = { status: "available" };
		const result: Usage = { status: "available", quota: 20 };

		assert.deepEqual(mergeConcurrentFields(result, undefined, current, ["quota"]), {
			status: "available",
			quota: 20,
		});
	});

	it("clears an unchanged field omitted by the refreshed result", () => {
		const before: Usage = { status: "available", error: "stale quota error" };
		const current: Usage = { status: "rate_limited", error: "stale quota error" };
		const result: Usage = { status: "available" };

		assert.equal(mergeConcurrentFields(result, before, current, ["error"]).error, undefined);
	});

	it("keeps the newer passive value when the refreshed result is not authoritative", () => {
		const before: Usage = { status: "available", quota: 10 };
		const current: Usage = { status: "rate_limited", quota: 10 };
		const result: Usage = { status: "error", quota: 0, error: "check failed" };

		assert.equal(mergeConcurrentFields(result, before, current, ["quota"], false), current);
	});
});

// ───────── parseEnvInt ─────────

describe("parseEnvInt", () => {
	it("returns fallback when env var is missing", () => {
		assert.equal(parseEnvInt("MISSING_VAR_X12345", 30), 30);
	});

	it("returns parsed positive integer", () => {
		process.env.TEST_PARSE_INT = "42";
		assert.equal(parseEnvInt("TEST_PARSE_INT", 10), 42);
		delete process.env.TEST_PARSE_INT;
	});

	it("returns fallback for zero", () => {
		process.env.TEST_PARSE_INT = "0";
		assert.equal(parseEnvInt("TEST_PARSE_INT", 30), 30);
		delete process.env.TEST_PARSE_INT;
	});

	it("returns fallback for negative", () => {
		process.env.TEST_PARSE_INT = "-5";
		assert.equal(parseEnvInt("TEST_PARSE_INT", 30), 30);
		delete process.env.TEST_PARSE_INT;
	});

	it("returns fallback for NaN", () => {
		process.env.TEST_PARSE_INT = "abc";
		assert.equal(parseEnvInt("TEST_PARSE_INT", 30), 30);
		delete process.env.TEST_PARSE_INT;
	});
});

// ───────── parseEnvBool ─────────

describe("parseEnvBool", () => {
	afterEach(() => {
		delete process.env.TEST_PARSE_BOOL;
	});

	it("returns fallback when env var is missing", () => {
		assert.equal(parseEnvBool("TEST_PARSE_BOOL", true), true);
		assert.equal(parseEnvBool("TEST_PARSE_BOOL", false), false);
	});

	it("returns parsed boolean", () => {
		process.env.TEST_PARSE_BOOL = "false";
		assert.equal(parseEnvBool("TEST_PARSE_BOOL", true), false);
		process.env.TEST_PARSE_BOOL = "yes";
		assert.equal(parseEnvBool("TEST_PARSE_BOOL", false), true);
	});

	it("returns fallback for unrecognized value", () => {
		process.env.TEST_PARSE_BOOL = "maybe";
		assert.equal(parseEnvBool("TEST_PARSE_BOOL", true), true);
	});
});

// ───────── parseBoolValue ─────────

describe("parseBoolValue", () => {
	it("returns undefined for undefined", () => {
		assert.equal(parseBoolValue(undefined), undefined);
	});

	it("parses truthy values", () => {
		assert.equal(parseBoolValue("1"), true);
		assert.equal(parseBoolValue("true"), true);
		assert.equal(parseBoolValue("yes"), true);
		assert.equal(parseBoolValue("on"), true);
	});

	it("parses falsy values", () => {
		assert.equal(parseBoolValue("0"), false);
		assert.equal(parseBoolValue("false"), false);
		assert.equal(parseBoolValue("no"), false);
		assert.equal(parseBoolValue("off"), false);
	});

	it("handles case-insensitive", () => {
		assert.equal(parseBoolValue("TRUE"), true);
		assert.equal(parseBoolValue("YeS"), true);
		assert.equal(parseBoolValue("FALSE"), false);
	});

	it("handles whitespace", () => {
		assert.equal(parseBoolValue(" true "), true);
		assert.equal(parseBoolValue("false "), false);
	});

	it("returns undefined for unrecognized", () => {
		assert.equal(parseBoolValue("maybe"), undefined);
		assert.equal(parseBoolValue(""), undefined);
	});
});

// ───────── truncate ─────────

describe("truncate", () => {
	it("returns text unchanged when within limit", () => {
		assert.equal(truncate("hello", 10), "hello");
	});

	it("truncates with ellipsis when over limit", () => {
		assert.equal(truncate("hello world", 5), "hello…");
	});

	it("handles empty string", () => {
		assert.equal(truncate("", 5), "");
	});

	it("handles exact length", () => {
		assert.equal(truncate("hello", 5), "hello");
	});

	it("sanitizes terminal control text before display", async () => {
		const cleaned = sanitizeDisplayText("safe\u001b[31m\nnext\u0007", 120);
		assert.doesNotMatch(cleaned, /[\u0000-\u001f\u007f-\u009f]/);
		assert.match(cleaned, /^safe/);
		assert.equal(sanitizeDisplayText("x".repeat(20), 10), "xxxxxxxxxx…");
		const detail = await readErrorDetail(new Response("oops\u001b[31m\nnext"));
		assert.doesNotMatch(detail, /[\u0000-\u001f\u007f-\u009f]/);
	});
});

// ───────── formatDuration ─────────

describe("formatDuration", () => {
	it("returns 'now' for <= 0", () => {
		assert.equal(formatDuration(0), "now");
		assert.equal(formatDuration(-1), "now");
	});

	it("returns seconds for < 60", () => {
		assert.equal(formatDuration(30), "30s");
		assert.equal(formatDuration(1), "1s");
		assert.equal(formatDuration(59), "59s");
	});

	it("returns minutes for < 3600", () => {
		assert.equal(formatDuration(60), "1m");
		assert.equal(formatDuration(300), "5m");
		assert.equal(formatDuration(3599), "60m");
	});

	it("returns hours for < 86400", () => {
		assert.equal(formatDuration(3600), "1h");
		assert.equal(formatDuration(5400), "1.5h");
		assert.equal(formatDuration(86399), "24h");
	});

	it("returns days for >= 86400", () => {
		assert.equal(formatDuration(86400), "1d");
		assert.equal(formatDuration(432000), "5d");
		assert.equal(formatDuration(864000), "10d");
	});
});

describe("quotaWindowIsExpired", () => {
	it("expires exactly at the reset boundary, not a rounded second early", () => {
		const window = { resetAt: 1_800_000_001 };
		mock.timers.enable({ apis: ["Date"], now: window.resetAt * 1000 - 1 });
		try {
			assert.equal(quotaWindowIsExpired(window), false);
			mock.timers.tick(1);
			assert.equal(quotaWindowIsExpired(window), true);
			mock.timers.tick(1);
			assert.equal(quotaWindowIsExpired(window), true);
		} finally {
			mock.timers.reset();
		}
	});

	it("ignores absent or nonpositive reset times", () => {
		assert.equal(quotaWindowIsExpired(), false);
		assert.equal(quotaWindowIsExpired({}), false);
		assert.equal(quotaWindowIsExpired({ resetAt: 0 }), false);
		assert.equal(quotaWindowIsExpired({ resetAt: -1 }), false);
	});
});

// ───────── progressBar ─────────

describe("progressBar", () => {
	it("returns empty bar for 0%", () => {
		assert.equal(progressBar(0), "░".repeat(20));
	});

	it("returns full bar for 100%", () => {
		assert.equal(progressBar(100), "█".repeat(20));
	});

	it("returns full bar for >100%", () => {
		assert.equal(progressBar(150), "█".repeat(20));
	});

	it("clamps negative to 0%", () => {
		assert.equal(progressBar(-10), "░".repeat(20));
	});

	it("uses custom width", () => {
		assert.equal(progressBar(50, 10), "█████░░░░░");
	});

	it("returns correct proportion", () => {
		assert.equal(progressBar(25, 20), "█████░░░░░░░░░░░░░░░");
		assert.equal(progressBar(75, 20), "███████████████░░░░░");
	});
});

// ───────── parseHeaderNumber ─────────

describe("parseHeaderNumber", () => {
	it("returns fallback for undefined", () => {
		assert.equal(parseHeaderNumber(undefined, 42), 42);
	});

	it("returns fallback for empty string", () => {
		assert.equal(parseHeaderNumber("", 42), 42);
	});

	it("parses valid number string", () => {
		assert.equal(parseHeaderNumber("123", 42), 123);
	});

	it("returns fallback for NaN", () => {
		assert.equal(parseHeaderNumber("abc", 42), 42);
	});

	it("parses zero", () => {
		assert.equal(parseHeaderNumber("0", 42), 0);
	});

	it("parses float", () => {
		assert.equal(parseHeaderNumber("3.14", 0), 3.14);
	});
});

// ───────── parseHeaderBool ─────────

describe("parseHeaderBool", () => {
	it("returns false for undefined", () => {
		assert.equal(parseHeaderBool(undefined), false);
	});

	it("returns true for 'true'", () => {
		assert.equal(parseHeaderBool("true"), true);
	});

	it("handles case-insensitive", () => {
		assert.equal(parseHeaderBool("True"), true);
		assert.equal(parseHeaderBool("TRUE"), true);
	});

	it("returns false for 'false'", () => {
		assert.equal(parseHeaderBool("false"), false);
	});

	it("returns false for other values", () => {
		assert.equal(parseHeaderBool("yes"), false);
		assert.equal(parseHeaderBool("1"), false);
	});
});

// ───────── headerValue / hasHeaderPrefix ─────────

describe("headerValue", () => {
	it("looks up header names case-insensitively", () => {
		assert.equal(headerValue({ "X-Test": "1" }, "x-test"), "1");
		assert.equal(headerValue({ "x-test": "1" }, "X-TEST"), "1");
	});

	it("returns undefined when missing", () => {
		assert.equal(headerValue({ "x-other": "1" }, "x-test"), undefined);
	});
});

describe("hasHeaderPrefix", () => {
	it("matches header prefixes case-insensitively", () => {
		assert.equal(hasHeaderPrefix({ "X-Codex-Plan": "plus" }, "x-codex-"), true);
	});

	it("returns false without a match", () => {
		assert.equal(hasHeaderPrefix({ server: "test" }, "x-codex-"), false);
	});
});

// ───────── parseOptionalNumber ─────────

describe("parseOptionalNumber", () => {
	it("returns the first finite number among named headers", () => {
		assert.equal(parseOptionalNumber({ "x-b": "7" }, "x-a", "x-b"), 7);
	});

	it("skips empty and non-numeric values", () => {
		assert.equal(parseOptionalNumber({ "x-a": "", "x-b": "abc", "x-c": "3" }, "x-a", "x-b", "x-c"), 3);
	});

	it("returns undefined when nothing parses", () => {
		assert.equal(parseOptionalNumber({ "x-a": "abc" }, "x-a"), undefined);
	});
});

// ───────── parseRetryAfterSeconds ─────────

describe("parseRetryAfterSeconds", () => {
	it("parses delay seconds", () => {
		assert.equal(parseRetryAfterSeconds("30"), 30);
	});

	it("parses HTTP dates into seconds from now", () => {
		const result = parseRetryAfterSeconds(new Date(Date.now() + 60_000).toUTCString());
		assert.ok(result >= 58 && result <= 62);
	});

	it("returns 0 for missing or invalid values", () => {
		assert.equal(parseRetryAfterSeconds(undefined), 0);
		assert.equal(parseRetryAfterSeconds("soon"), 0);
	});

	it("clamps negative delays to 0", () => {
		assert.equal(parseRetryAfterSeconds("-5"), 0);
	});
});

// ───────── parseResetAtSeconds ─────────

describe("parseResetAtSeconds", () => {
	it("parses unix seconds", () => {
		assert.equal(parseResetAtSeconds("2000000000"), 2000000000);
	});

	it("parses unix milliseconds", () => {
		assert.equal(parseResetAtSeconds("2000000000000"), 2000000000);
	});

	it("parses date strings", () => {
		assert.equal(parseResetAtSeconds("2030-01-01T00:00:00.000Z"), 1893456000);
	});

	it("returns zero for missing or invalid values", () => {
		assert.equal(parseResetAtSeconds(undefined), 0);
		assert.equal(parseResetAtSeconds("not-a-date"), 0);
	});
});

// ───────── resetAfterFromAt ─────────

describe("resetAfterFromAt", () => {
	it("returns seconds until a future timestamp", () => {
		const result = resetAfterFromAt(Math.round(Date.now() / 1000) + 120);
		assert.ok(result! >= 118 && result! <= 122);
	});

	it("clamps past timestamps to 0", () => {
		assert.equal(resetAfterFromAt(Math.round(Date.now() / 1000) - 60), 0);
	});

	it("returns undefined when unknown", () => {
		assert.equal(resetAfterFromAt(undefined), undefined);
		assert.equal(resetAfterFromAt(0), undefined);
	});
});

// ───────── retryResetFields ─────────

describe("retryResetFields", () => {
	it("clears retry fields when not limited", () => {
		assert.deepEqual(retryResetFields(false, 30, { retryAfterSeconds: 10, retryResetAt: 123 }), {
			retryAfterSeconds: undefined,
			retryResetAt: undefined,
		});
	});

	it("computes retryResetAt from a fresh Retry-After", () => {
		const before = Math.round(Date.now() / 1000);
		const result = retryResetFields(true, 30);
		assert.equal(result.retryAfterSeconds, 30);
		assert.ok(result.retryResetAt! >= before + 30);
	});

	it("preserves previous values without a fresh Retry-After", () => {
		assert.deepEqual(retryResetFields(true, 0, { retryAfterSeconds: 15, retryResetAt: 456 }), {
			retryAfterSeconds: 15,
			retryResetAt: 456,
		});
	});
});

// ───────── clampPercent ─────────

describe("clampPercent", () => {
	it("returns 0 for negative", () => {
		assert.equal(clampPercent(-5), 0);
	});

	it("returns 100 for over max", () => {
		assert.equal(clampPercent(150), 100);
	});

	it("returns value in range", () => {
		assert.equal(clampPercent(50), 50);
		assert.equal(clampPercent(0), 0);
		assert.equal(clampPercent(100), 100);
	});

	it("returns 0 for non-finite values", () => {
		assert.equal(clampPercent(NaN), 0);
		assert.equal(clampPercent(Infinity), 0);
		assert.equal(clampPercent(-Infinity), 0);
	});
});

// ───────── usageColor ─────────

describe("usageColor", () => {
	it("returns success for < 70%", () => {
		assert.equal(usageColor(0), "success");
		assert.equal(usageColor(50), "success");
		assert.equal(usageColor(69), "success");
	});

	it("returns warning for 70-89%", () => {
		assert.equal(usageColor(70), "warning");
		assert.equal(usageColor(80), "warning");
		assert.equal(usageColor(89), "warning");
	});

	it("returns error for >= 90%", () => {
		assert.equal(usageColor(90), "error");
		assert.equal(usageColor(100), "error");
		assert.equal(usageColor(200), "error");
	});
});

// ───────── footerUsageColor ─────────

describe("footerUsageColor", () => {
	it("returns dim for 0-50%", () => {
		assert.equal(footerUsageColor(0), "dim");
		assert.equal(footerUsageColor(25), "dim");
		assert.equal(footerUsageColor(50), "dim");
	});

	it("returns accent for 51-80%", () => {
		assert.equal(footerUsageColor(51), "accent");
		assert.equal(footerUsageColor(65), "accent");
		assert.equal(footerUsageColor(80), "accent");
	});

	it("returns warning for 81-99%", () => {
		assert.equal(footerUsageColor(81), "warning");
		assert.equal(footerUsageColor(90), "warning");
		assert.equal(footerUsageColor(99), "warning");
	});

	it("returns error for 100%", () => {
		assert.equal(footerUsageColor(100), "error");
	});
});

// ───────── resetDuration ─────────

describe("resetDuration", () => {
	it("returns formatted reset time from resetAt", () => {
		// Use a timestamp far enough ahead that sub-second drift won't matter
		const future = Math.floor(Date.now() / 1000) + 9000;
		assert.equal(resetDuration(future, undefined), "2.5h");
	});

	it("returns formatted duration from resetAfterSeconds", () => {
		assert.equal(resetDuration(undefined, 60), "1m");
		assert.equal(resetDuration(undefined, 3600), "1h");
	});

	it("returns undefined with no args", () => {
		assert.equal(resetDuration(undefined, undefined), undefined);
	});

	it("prefers resetAt over resetAfterSeconds", () => {
		const future = Math.floor(Date.now() / 1000) + 12600;
		assert.equal(resetDuration(future, 60), "3.5h");
	});

	it("returns undefined for resetAt=0", () => {
		assert.equal(resetDuration(0, undefined), undefined);
	});
});

// ───────── Credential origin enforcement ─────────

describe("credential origin enforcement", () => {
	const realFetch = globalThis.fetch;
	afterEach(() => { globalThis.fetch = realFetch; });

	it("compares normalized HTTP origins", () => {
		assert.equal(isSameHttpOrigin("https://api.example.com/v1", "https://API.example.com:443/root"), true);
		assert.equal(isSameHttpOrigin("https://api.example.com", "http://api.example.com"), false);
		assert.equal(isSameHttpOrigin("data:text/plain,test", "data:text/plain,other"), false);
	});

	it("rejects a cross-origin credentialed request before fetch", async () => {
		let called = false;
		globalThis.fetch = (async () => {
			called = true;
			return new Response();
		}) as typeof fetch;

		await assert.rejects(
			fetchSameOrigin("https://unrelated.example/v1/messages", "https://proxy.example/api", {
				headers: { "x-api-key": "secret" },
			}),
			/Refusing credentialed request/,
		);
		assert.equal(called, false);
	});

	it("forces redirect rejection on an allowed request", async () => {
		let requestInit: RequestInit | undefined;
		globalThis.fetch = (async (_url, init) => {
			requestInit = init;
			return new Response();
		}) as typeof fetch;

		await fetchSameOrigin("https://proxy.example/v1/messages", "https://proxy.example/api", {
			redirect: "follow",
			headers: { "x-api-key": "secret" },
		});
		assert.equal(requestInit?.redirect, "error");
	});

	it("binds a resolved key to the provider's effective base URL", async () => {
		const ctx = {
			modelRegistry: {
				find: () => undefined,
				getProviderAuth: async () => ({ auth: { apiKey: "proxy-key" }, source: "test" }),
				getProvider: () => ({ baseUrl: "https://proxy.example/anthropic", getModels: () => [] }),
			},
		} as unknown as Pick<UsageContext, "modelRegistry">;

		assert.deepEqual(await resolveBoundProviderAuth(ctx, "anthropic"), {
			apiKey: "proxy-key",
			baseUrl: "https://proxy.example/anthropic",
			source: "test",
		});
	});

	it("does not bind a provider key when catalog models span origins without a provider base URL", async () => {
		const ctx = {
			modelRegistry: {
				find: () => undefined,
				getProviderAuth: async () => ({ auth: { apiKey: "ambiguous-key" } }),
				getProvider: () => ({
					getModels: () => [
						{ baseUrl: "https://one.example/v1" },
						{ baseUrl: "https://two.example/v1" },
					],
				}),
			},
		} as unknown as Pick<UsageContext, "modelRegistry">;

		assert.equal(await resolveBoundProviderAuth(ctx, "custom"), undefined);
	});

});

// ───────── resolveConfigValue ─────────

describe("resolveConfigValue", () => {
	it("returns env var value when set", () => {
		process.env.TEST_RESOLVE = "env-value";
		assert.equal(resolveConfigValue("TEST_RESOLVE"), "env-value");
		delete process.env.TEST_RESOLVE;
	});

	it("returns literal string when env var not set", () => {
		assert.equal(resolveConfigValue("literal-key"), "literal-key");
	});

	it("returns empty string when env var is empty", () => {
		process.env.TEST_RESOLVE = "";
		assert.equal(resolveConfigValue("TEST_RESOLVE"), "");
		delete process.env.TEST_RESOLVE;
	});
});

// ───────── passive header parsing ─────────

describe("passive parser contract", () => {
	const providers = [
		{ name: "Codex", parse: (headers: Record<string, string>, status: number, _modelId?: string) => parseCodexUsageHeaders(headers, status), header: "x-codex-primary-used-percent", bareRecovery: false },
		{ name: "Anthropic", parse: parseAnthropicUsageHeaders, header: "anthropic-ratelimit-unified-5h-utilization", bareRecovery: true },
		{ name: "Copilot", parse: parseCopilotUsageHeaders, header: "x-ratelimit-remaining", bareRecovery: true },
		{ name: "Go", parse: parseOpenCodeGoUsageHeaders, header: "x-opencode-go-rolling-used-percent", bareRecovery: true },
		{ name: "subscription", parse: (headers: Record<string, string>, status: number, modelId?: string) => parseSubscriptionUsageHeaders({ provider: "demo", label: "Demo", shortLabel: "Demo" }, headers, status, modelId), header: "x-demo-rolling-used-percent", bareRecovery: true },
	];
	for (const provider of providers) {
		it(`${provider.name} returns usage and freshness together`, () => {
			const parsed = provider.parse({ [provider.header]: "1" }, 200, "test-model");
			assert.ok(parsed);
			assert.equal(parsed.hasSignal, true);
			assert.equal(parsed.usage.source, "headers");
		});
		it(`${provider.name} distinguishes availability from quota signals`, () => {
			const parsed = provider.parse({}, 200, "test-model");
			if (provider.bareRecovery) {
				assert.ok(parsed);
				assert.equal(parsed.hasSignal, false);
			} else {
				assert.equal(parsed, undefined);
			}
			assert.equal(provider.parse({}, 500, "test-model"), undefined);
		});
		it(`${provider.name} reports bare HTTP 429 as a signal`, () => {
			assert.equal(provider.parse({}, 429)?.hasSignal, true);
		});
	}
});

describe("parseCodexUsageHeaders", () => {
	it("parses Codex quota headers", () => {
		const usage = parseCodexUsageHeaders({
			"x-codex-plan-type": "plus",
			"x-codex-active-limit": "normal",
			"x-codex-primary-used-percent": "42",
			"x-codex-secondary-used-percent": "55",
			"x-codex-primary-window-minutes": "300",
			"x-codex-secondary-window-minutes": "10080",
			"x-codex-primary-reset-after-seconds": "120",
			"x-codex-secondary-reset-at": "2000000000",
			"x-codex-credits-has-credits": "true",
			"x-codex-credits-balance": "$5.00",
		})?.usage;

		assert.ok(usage);
		assert.equal(usage.planType, "plus");
		assert.equal(usage.primaryUsedPercent, 42);
		assert.equal(usage.secondaryUsedPercent, 55);
		assert.equal(usage.primaryResetAfterSeconds, 120);
		assert.equal(usage.secondaryResetAt, 2000000000);
		assert.equal(usage.creditsHasCredits, true);
		assert.equal(usage.creditsBalance, "$5.00");
		assert.equal(usage.source, "headers");
	});

	it("parses Codex 429 retry-after without confusing the active tier with status", () => {
		const usage = parseCodexUsageHeaders({
			"x-codex-active-limit": "premium",
			"retry-after": "30",
		}, 429)?.usage;
		assert.ok(usage);
		assert.equal(usage.activeLimit, "premium");
		assert.equal(usage.rateLimited, true);
		assert.equal(usage.primaryUsedPercent, undefined);
		assert.equal(usage.secondaryUsedPercent, undefined);
		assert.equal(usage.primaryResetAfterSeconds, 30);
	});

	it("preserves cached Codex fields when passive headers are partial", () => {
		const previous = makeCodexUsage({
			planType: "plus",
			primaryUsedPercent: 42,
			secondaryUsedPercent: 55,
			primaryResetAt: 2_000_000_000,
		});
		const usage = parseCodexUsageHeaders({ "x-codex-active-limit": "normal" }, 200, previous)?.usage;
		assert.ok(usage);
		assert.equal(usage.planType, "plus");
		assert.equal(usage.primaryUsedPercent, 42);
		assert.equal(usage.secondaryUsedPercent, 55);
		assert.equal(usage.primaryResetAt, 2_000_000_000);
	});

	it("clears stale Codex rate-limit status without clearing the active tier", () => {
		const usage = parseCodexUsageHeaders(
			{ "x-codex-primary-used-percent": "43" },
			200,
			makeCodexUsage({ activeLimit: "premium", rateLimited: true, primaryUsedPercent: 42 }),
		)?.usage;
		assert.ok(usage);
		assert.equal(usage.activeLimit, "premium");
		assert.equal(usage.rateLimited, false);
		assert.equal(usage.primaryUsedPercent, 43);
	});

	it("discards stale absolute Codex resets when a fresh relative reset arrives", () => {
		const previous = makeCodexUsage({
			primaryResetAt: 2_000_000_000,
			secondaryResetAt: 2_000_000_100,
			codeReviewResetAt: 2_000_000_200,
		});
		const usage = parseCodexUsageHeaders({
			"x-codex-primary-reset-after-seconds": "30",
			"x-codex-secondary-reset-after-seconds": "60",
			"x-codex-code-review-reset-after-seconds": "90",
		}, 200, previous)?.usage;
		assert.ok(usage);
		assert.equal(usage.primaryResetAt, 0);
		assert.equal(usage.secondaryResetAt, 0);
		assert.equal(usage.codeReviewResetAt, 0);
	});

	it("discards a stale primary reset when Retry-After arrives", () => {
		const usage = parseCodexUsageHeaders(
			{ "retry-after": "30" },
			429,
			makeCodexUsage({ primaryResetAt: 2_000_000_000 }),
		)?.usage;
		assert.ok(usage);
		assert.equal(usage.primaryResetAfterSeconds, 30);
		assert.equal(usage.primaryResetAt, 0);
	});

	it("clears a stale primary reset when Retry-After is zero", () => {
		const usage = parseCodexUsageHeaders(
			{ "retry-after": "0" },
			429,
			makeCodexUsage({
				primaryResetAfterSeconds: 3600,
				primaryResetAt: 2_000_000_000,
			}),
		)?.usage;
		assert.ok(usage);
		assert.equal(usage.primaryResetAfterSeconds, 0);
		assert.equal(usage.primaryResetAt, 0);
	});

	it("returns undefined when no relevant headers", () => {
		assert.equal(parseCodexUsageHeaders({ server: "test" }, 200), undefined);
	});
});

describe("checkCodexUsageFromUsageApi", () => {
	const realFetch = globalThis.fetch;
	afterEach(() => { globalThis.fetch = realFetch; });

	it("keeps a weekly-only primary window without inventing a secondary window", async () => {
		globalThis.fetch = (async () => new Response(JSON.stringify({
			plan_type: "team",
			rate_limit: {
				limit_reached: false,
				primary_window: {
					used_percent: 12,
					limit_window_seconds: 7 * 24 * 60 * 60,
					reset_after_seconds: 6 * 24 * 60 * 60,
				},
				secondary_window: null,
			},
		}), { status: 200 })) as typeof fetch;

		const result = await checkCodexUsageFromUsageApi("token", "account");
		assert.ok(result.success);
		if (!result.success) return;
		assert.equal(result.usage.primaryUsedPercent, 12);
		assert.equal(result.usage.primaryWindowMinutes, 7 * 24 * 60);
		assert.equal(result.usage.secondaryUsedPercent, undefined);

		const rendered = renderCodexWindows(result.usage, identity, false).join("\n");
		assert.match(rendered, /week.*12%/);
		assert.doesNotMatch(rendered, /168h/);
		assert.doesNotMatch(rendered, /week.*0%/);
	});

	it("does not send a proxy-bound token to the official usage endpoint", async () => {
		let called = false;
		globalThis.fetch = (async () => {
			called = true;
			return new Response();
		}) as typeof fetch;
		const result = await checkCodexUsageFromUsageApi(
			"token",
			"account",
			undefined,
			"https://proxy.example/backend-api",
		);
		assert.equal(result.success, false);
		assert.equal(called, false);
	});
});

describe("parseAnthropicUsageHeaders", () => {
	it("parses unified 5h/7d rate-limit headers", () => {
		const usage = parseAnthropicUsageHeaders({
			"anthropic-ratelimit-unified-5h-utilization": "0.36",
			"anthropic-ratelimit-unified-5h-reset": "2000000000",
			"anthropic-ratelimit-unified-5h-status": "allowed",
			"anthropic-ratelimit-unified-7d-utilization": "0.03",
			"anthropic-ratelimit-unified-7d-reset": "2000500000",
			"anthropic-ratelimit-unified-status": "allowed",
		}, 200, "claude-haiku-4-5")?.usage;

		assert.ok(usage);
		assert.equal(usage.status, "available");
		assert.equal(usage.workingModel, "claude-haiku-4-5");
		assert.equal(usage.fiveHour?.utilizationPercent, 36);
		assert.equal(usage.fiveHour?.resetAt, 2000000000);
		assert.equal(usage.weekly?.utilizationPercent, 3);
		assert.equal(usage.weekly?.resetAt, 2000500000);
		assert.equal(usage.source, "headers");
	});

	it("marks rate limited when unified status is rejected", () => {
		const usage = parseAnthropicUsageHeaders({
			"anthropic-ratelimit-unified-5h-utilization": "1",
			"anthropic-ratelimit-unified-status": "rejected",
		}, 200, "claude-opus-4-8")?.usage;
		assert.ok(usage);
		assert.equal(usage.status, "rate_limited");
		assert.equal(usage.fiveHour?.utilizationPercent, 100);
	});

	it("infers Anthropic rate limit from 429 retry-after", () => {
		const usage = parseAnthropicUsageHeaders({ "retry-after": "30" }, 429, "claude-sonnet-4-5")?.usage;
		assert.ok(usage);
		assert.equal(usage.status, "rate_limited");
		assert.equal(usage.rateLimitedModel, "claude-sonnet-4-5");
		assert.equal(usage.retryAfterSeconds, 30);
		assert.match(usage.errorMessage ?? "", /30s/);
	});

	it("preserves previous Anthropic windows on plain availability headers", () => {
		const usage = parseAnthropicUsageHeaders({}, 200, "claude-haiku-4-5", {
			available: false,
			status: "rate_limited",
			fiveHour: { utilizationPercent: 90 },
			retryAfterSeconds: 30,
		})?.usage;
		assert.ok(usage);
		assert.equal(usage.status, "available");
		assert.equal(usage.fiveHour?.utilizationPercent, 90);
		assert.equal(usage.retryAfterSeconds, undefined);
	});

	it("returns undefined when no Anthropic signal is present", () => {
		assert.equal(parseAnthropicUsageHeaders({ server: "test" }, 200), undefined);
	});

	it("distinguishes real Anthropic signal from bare successful responses", () => {
		assert.equal(parseAnthropicUsageHeaders({ "anthropic-ratelimit-unified-status": "allowed" }, 200)?.hasSignal, true);
		assert.equal(parseAnthropicUsageHeaders({}, 429)?.hasSignal, true);
		assert.equal(parseAnthropicUsageHeaders({}, 402)?.hasSignal, true);
		assert.equal(parseAnthropicUsageHeaders({ server: "test" }, 200, "claude-test")?.hasSignal, false);
	});
});

describe("checkAnthropicUsageFromUsageApi", () => {
	const realFetch = globalThis.fetch;
	afterEach(() => { globalThis.fetch = realFetch; });

	it("maps five_hour/seven_day utilization to windows", async () => {
		globalThis.fetch = (async () => new Response(JSON.stringify({
			five_hour: { utilization: 37, resets_at: "2030-01-01T00:00:00+00:00" },
			seven_day: { utilization: 4, resets_at: "2030-01-08T00:00:00+00:00" },
		}), { status: 200 })) as typeof fetch;
		const r = await checkAnthropicUsageFromUsageApi("tok");
		assert.ok(r.success);
		if (!r.success) return;
		assert.equal(r.usage.status, "available");
		assert.equal(r.usage.source, "usage_api");
		assert.equal(r.usage.authType, "oauth");
		assert.equal(r.usage.fiveHour?.utilizationPercent, 37);
		assert.equal(r.usage.weekly?.utilizationPercent, 4);
		assert.ok((r.usage.fiveHour?.resetAt ?? 0) > 0);
	});

	it("marks rate limited at >=100% utilization", async () => {
		globalThis.fetch = (async () => new Response(JSON.stringify({
			five_hour: { utilization: 100 }, seven_day: { utilization: 50 },
		}), { status: 200 })) as typeof fetch;
		const r = await checkAnthropicUsageFromUsageApi("tok");
		assert.ok(r.success);
		if (!r.success) return;
		assert.equal(r.usage.status, "rate_limited");
	});

	it("fails on non-ok responses", async () => {
		globalThis.fetch = (async () => new Response("nope", { status: 403 })) as typeof fetch;
		const r = await checkAnthropicUsageFromUsageApi("tok");
		assert.equal(r.success, false);
	});

	it("does not send a proxy-bound token to the official usage endpoint", async () => {
		let called = false;
		globalThis.fetch = (async () => {
			called = true;
			return new Response();
		}) as typeof fetch;
		const r = await checkAnthropicUsageFromUsageApi("tok", undefined, "https://proxy.example/anthropic");
		assert.equal(r.success, false);
		assert.equal(called, false);
	});
});

describe("parseCopilotUsageHeaders", () => {
	it("parses generic Copilot rate-limit headers", () => {
		const reset = Math.round(Date.now() / 1000) + 60;
		const usage = parseCopilotUsageHeaders({
			"x-ratelimit-limit": "100",
			"x-ratelimit-remaining": "80",
			"x-ratelimit-used": "20",
			"x-ratelimit-reset": String(reset),
			"x-ratelimit-resource": "copilot",
		}, 200, "gpt-5-mini")?.usage;

		assert.ok(usage);
		assert.equal(usage.status, "available");
		assert.equal(usage.workingModel, "gpt-5-mini");
		assert.equal(usage.requests?.usedPercent, 20);
		assert.equal(usage.requests?.remainingPercent, 80);
		assert.equal(usage.requests?.resource, "copilot");
		assert.ok((usage.requests?.resetAfterSeconds ?? 0) > 0);
	});

	it("parses future Copilot premium request headers", () => {
		const usage = parseCopilotUsageHeaders({
			"x-copilot-premium-requests-used-percent": "40",
			"x-copilot-premium-requests-remaining-percent": "60",
			"x-copilot-premium-requests-reset-after-seconds": "120",
		}, 200, "gpt-5-mini")?.usage;

		assert.ok(usage);
		assert.equal(usage.premiumRequests?.usedPercent, 40);
		assert.equal(usage.premiumRequests?.remainingPercent, 60);
		assert.equal(usage.premiumRequests?.resetAfterSeconds, 120);
	});

	it("infers Copilot rate limit from 429 retry-after", () => {
		const usage = parseCopilotUsageHeaders({ "retry-after": "45" }, 429, "gpt-5-mini")?.usage;
		assert.ok(usage);
		assert.equal(usage.status, "rate_limited");
		assert.equal(usage.rateLimitedModel, "gpt-5-mini");
		assert.equal(usage.retryAfterSeconds, 45);
		assert.match(usage.errorMessage ?? "", /45s/);
	});

	it("preserves previous Copilot quota on successful availability headers", () => {
		const usage = parseCopilotUsageHeaders({}, 200, "gpt-5-mini", {
			available: false,
			status: "rate_limited",
			premiumRequests: { usedPercent: 70, remainingPercent: 30 },
			retryAfterSeconds: 30,
		})?.usage;
		assert.ok(usage);
		assert.equal(usage.status, "available");
		assert.equal(usage.premiumRequests?.usedPercent, 70);
		assert.equal(usage.retryAfterSeconds, undefined);
	});

	it("returns undefined when no Copilot signal is present", () => {
		assert.equal(parseCopilotUsageHeaders({ server: "test" }, 200), undefined);
	});

	it("distinguishes real Copilot signal from bare successful responses", () => {
		assert.equal(parseCopilotUsageHeaders({ "x-ratelimit-remaining": "10" }, 200)?.hasSignal, true);
		assert.equal(parseCopilotUsageHeaders({ "x-copilot-quota": "1" }, 200)?.hasSignal, true);
		assert.equal(parseCopilotUsageHeaders({}, 429)?.hasSignal, true);
		assert.equal(parseCopilotUsageHeaders({}, 402)?.hasSignal, true);
		assert.equal(parseCopilotUsageHeaders({ server: "test" }, 200, "gpt-test")?.hasSignal, false);
	});
});

describe("parseCopilotUsagePayload", () => {
	it("parses the premium interaction quota snapshot", () => {
		const usage = parseCopilotUsagePayload({
			quota_reset_date_utc: "2030-01-01T00:00:00.000Z",
			quota_snapshots: {
				premium_interactions: {
					has_quota: true,
					unlimited: false,
					entitlement: 1500,
					remaining: 468,
					credits_used: 1031,
					percent_remaining: 31.2,
					quota_reset_at: 0,
				},
			},
		});
		assert.ok(usage);
		assert.equal(usage.source, "usage_api");
		assert.equal(usage.status, "available");
		assert.equal(usage.premiumRequests?.limit, 1500);
		assert.equal(usage.premiumRequests?.remaining, 468);
		assert.equal(usage.premiumRequests?.used, 1031);
		assert.equal(usage.premiumRequests?.usedPercent, 68.8);
		assert.equal(usage.premiumRequests?.remainingPercent, 31.2);
		assert.equal(usage.premiumRequests?.resource, "premium");
		assert.ok((usage.premiumRequests?.resetAt ?? 0) > 0);
	});

	it("marks an exhausted premium quota as credits_error", () => {
		const usage = parseCopilotUsagePayload({
			quota_snapshots: { premium_interactions: { entitlement: 300, remaining: 0, credits_used: 300, percent_remaining: 0 } },
		});
		assert.ok(usage);
		assert.equal(usage.available, false);
		assert.equal(usage.status, "credits_error");
		assert.equal(usage.premiumRequests?.usedPercent, 100);
		assert.equal(usage.errorMessage, "Quota exhausted");
	});

	it("falls back to counts when percent_remaining is malformed or missing", () => {
		const usage = parseCopilotUsagePayload({
			quota_snapshots: { premium_interactions: { entitlement: 100, remaining: 75, percent_remaining: "bad" } },
		});
		assert.equal(usage?.premiumRequests?.usedPercent, 25);
		assert.equal(usage?.premiumRequests?.remainingPercent, 75);
	});

	it("handles unlimited and malformed snapshots without inventing usage", () => {
		const unlimited = parseCopilotUsagePayload({
			quota_snapshots: { premium_interactions: { unlimited: true, entitlement: 0, remaining: 0 } },
		});
		assert.equal(unlimited?.premiumRequests?.usedPercent, 0);
		assert.equal(unlimited?.premiumRequests?.remainingPercent, 100);
		for (const payload of [null, {}, { quota_snapshots: {} }, { quota_snapshots: { premium_interactions: { has_quota: false } } }, { quota_snapshots: { premium_interactions: { entitlement: "bad" } } }]) {
			assert.equal(parseCopilotUsagePayload(payload), undefined);
		}
	});
});

describe("Copilot helpers", () => {
	it("normalizes enterprise domains", () => {
		assert.equal(normalizeCopilotDomain("https://company.ghe.com/path"), "company.ghe.com");
		assert.equal(normalizeCopilotDomain("company.ghe.com"), "company.ghe.com");
	});

	it("builds the usage API URL for github.com and enterprise domains", () => {
		assert.equal(getCopilotUsageUrl(), "https://api.github.com/copilot_internal/user");
		assert.equal(getCopilotUsageUrl("company.ghe.com"), "https://api.company.ghe.com/copilot_internal/user");
	});

	it("extracts base URL from Copilot token proxy endpoint", () => {
		assert.equal(getCopilotBaseUrl("tid=x;proxy-ep=proxy.enterprise.githubcopilot.com;exp=1"), "https://api.enterprise.githubcopilot.com");
	});

	it("falls back to enterprise base URL", () => {
		assert.equal(getCopilotBaseUrl("token", "company.ghe.com"), "https://copilot-api.company.ghe.com");
	});

});

describe("parseSubscriptionUsageHeaders", () => {
	const zenConfig: SubscriptionProviderConfig = {
		provider: "opencode",
		label: "OpenCode Zen",
		shortLabel: "Zen",
		quotaHeaderPrefixes: ["opencode"],
	};

	it("parses generic subscription quota headers", () => {
		const parsed = parseSubscriptionUsageHeaders(zenConfig, {
			"x-opencode-status": "available",
			"x-opencode-model": "big-pickle",
			"x-opencode-rolling-used-percent": "33",
			"x-opencode-weekly-remaining-percent": "44",
			"x-opencode-monthly-reset-after-seconds": "7200",
		}, 200);

		assert.ok(parsed);
		assert.equal(parsed.hasSignal, true);
		const usage = parsed.usage;
		assert.equal(usage.provider, "opencode");
		assert.equal(usage.status, "available");
		assert.equal(usage.workingModel, "big-pickle");
		assert.equal(usage.rolling?.usedPercent, 33);
		assert.equal(usage.rolling?.remainingPercent, 67);
		assert.equal(usage.weekly?.remainingPercent, 44);
		assert.equal(usage.monthly?.resetAfterSeconds, 7200);
	});

	it("infers generic subscription rate limit from 429", () => {
		const parsed = parseSubscriptionUsageHeaders(zenConfig, { "retry-after": "20" }, 429, "big-pickle");
		assert.ok(parsed);
		assert.equal(parsed.hasSignal, true);
		assert.equal(parsed.usage.status, "rate_limited");
		assert.equal(parsed.usage.rateLimitedModel, "big-pickle");
		assert.match(parsed.usage.errorMessage ?? "", /20s/);
	});

	for (const modelId of [undefined, "big-pickle"]) {
		it(`recognizes bare HTTP 402 as a signal (${modelId ?? "no model"})`, () => {
			const parsed = parseSubscriptionUsageHeaders(zenConfig, {}, 402, modelId);
			assert.ok(parsed);
			assert.equal(parsed.hasSignal, true);
			assert.equal(parsed.usage.available, false);
			assert.equal(parsed.usage.status, "credits_error");
			assert.equal(parsed.usage.rateLimitedModel, modelId);
			assert.equal(parsed.usage.errorMessage, "Quota exhausted");
		});
	}

	it("returns undefined without a generic subscription signal", () => {
		assert.equal(parseSubscriptionUsageHeaders(zenConfig, { server: "test" }, 200), undefined);
	});

	it("treats bare successful responses as no quota signal", () => {
		const previous = {
			provider: "opencode",
			label: "OpenCode Zen",
			shortLabel: "Zen",
			available: true,
			status: "available",
			rolling: { usedPercent: 100, resetAt: 1 },
		} satisfies SubscriptionUsage;
		const parsed = parseSubscriptionUsageHeaders(zenConfig, { server: "test" }, 200, "big-pickle", previous);

		// Still parses (status/model recovery), but must not count as freshness.
		assert.ok(parsed);
		assert.equal(parsed.hasSignal, false);
		assert.equal(parsed.usage.status, "available");
		assert.equal(parsed.usage.workingModel, "big-pickle");
		assert.equal(parsed.usage.rolling?.usedPercent, 100);
	});
});

describe("checkSubscriptionProviderUsage with a usage endpoint", () => {
	const realFetch = globalThis.fetch;
	afterEach(() => { globalThis.fetch = realFetch; });
	const auth = { apiKey: "test-key", baseUrl: "https://api.example/v1", source: "test" };
	const config: SubscriptionProviderConfig = {
		provider: "demo",
		label: "Demo",
		shortLabel: "Demo",
		usageApi: { url: "https://api.example/v1/usages", parse: parseKimiUsagePayload },
	};

	for (const used of [32, 100]) {
		it(`uses the quota endpoint without a model request (${used}% used)`, async () => {
			const requests: string[] = [];
			globalThis.fetch = async (url, init) => {
				requests.push(String(url));
				assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer test-key");
				assert.equal(init?.redirect, "error");
				assert.ok(init?.signal);
				return Response.json({ usage: { limit: "100", used: String(used) } });
			};
			const usage = await checkSubscriptionProviderUsage(config, auth);
			assert.ok(usage);
			assert.deepEqual(requests, [config.usageApi!.url]);
			assert.equal(usage.source, "usage_api");
			assert.equal(usage.weekly?.usedPercent, used);
			assert.equal(usage.available, used < 100);
			assert.equal(usage.status, used < 100 ? "available" : "rate_limited");
		});
	}

	it("reports the usage API failure without a fallback model request", async () => {
		const requests: string[] = [];
		globalThis.fetch = async (url) => {
			requests.push(String(url));
			return new Response("usage exploded", { status: 500 });
		};
		const usage = await checkSubscriptionProviderUsage(config, auth);
		assert.ok(usage);
		assert.equal(usage.status, "error");
		assert.deepEqual(requests, [config.usageApi!.url]);
		const expected = "Demo usage API: usage exploded";
		assert.equal(usage.errorMessage, expected);
		assert.equal(usage.error, expected);
		assert.ok(buildStartupUsageMessage({ subscriptions: [usage] }).includes(expected));
	});

	it("reports an unusable usage payload as an error", async () => {
		const requests: string[] = [];
		globalThis.fetch = async (url) => {
			requests.push(String(url));
			return Response.json({});
		};
		const usage = await checkSubscriptionProviderUsage(config, auth);
		assert.ok(usage);
		assert.deepEqual(requests, [config.usageApi!.url]);
		assert.equal(usage.status, "error");
		assert.match(usage.error ?? "", /no usage windows/);
	});

	it("stops after the usage request is aborted", async () => {
		const controller = new AbortController();
		let requests = 0;
		globalThis.fetch = async () => {
			requests++;
			controller.abort();
			throw new Error("usage request aborted");
		};
		const usage = await checkSubscriptionProviderUsage(config, auth, controller.signal);
		assert.ok(usage);
		assert.equal(requests, 1);
		assert.equal(usage.source, "usage_api");
		assert.equal(usage.status, "error");
	});

	it("never sends a custom-provider key to a foreign quota endpoint", async () => {
		const requests: string[] = [];
		globalThis.fetch = async (url) => {
			requests.push(String(url));
			return new Response(null, { status: 200 });
		};
		const usage = await checkSubscriptionProviderUsage(config, { ...auth, baseUrl: "https://proxy.example/v1" });
		assert.ok(usage);
		assert.equal(usage.status, "error");
		assert.match(usage.error ?? "", /Refusing credentialed request/);
		assert.deepEqual(requests, []);
	});

	it("skips active checks entirely without a usage endpoint", async () => {
		let requests = 0;
		globalThis.fetch = async () => {
			requests++;
			return new Response(null, { status: 200 });
		};
		const usage = await checkSubscriptionProviderUsage({ provider: "demo", label: "Demo", shortLabel: "Demo" }, auth);
		assert.equal(usage, null);
		assert.equal(requests, 0);
	});
});

describe("reconcileOpenCodeGoRefresh", () => {
	it("keeps exhausted merged quota limited after a passive success", () => {
		const result = makeGoUsage({
			available: false,
			status: "rate_limited",
			rolling: { usedPercent: 100 },
		});
		const merged = makeGoUsage({ rolling: { usedPercent: 100 }, source: "headers" });

		assert.deepEqual(reconcileOpenCodeGoRefresh(result, merged), {
			...merged,
			available: false,
			status: "rate_limited",
		});
	});

	it("preserves a newer passive limit", () => {
		const result = makeGoUsage({ rolling: { usedPercent: 20 } });
		const merged = makeGoUsage({ available: false, status: "rate_limited" });
		assert.equal(reconcileOpenCodeGoRefresh(result, merged), merged);
	});

	it("does not apply stale exhaustion to newer non-exhausted quota", () => {
		const result = makeGoUsage({
			available: false,
			status: "rate_limited",
			rolling: { usedPercent: 100 },
		});
		const merged = makeGoUsage({ rolling: { usedPercent: 20 }, source: "headers" });
		assert.equal(reconcileOpenCodeGoRefresh(result, merged), merged);
	});
});

describe("parseOpenCodeGoUsageHeaders", () => {
	it("identifies quota windows present in the current headers", () => {
		assert.deepEqual(getOpenCodeGoQuotaHeaderWindows({
			"x-opencode-go-rolling-used-percent": "25",
			"x-opencode-quota-monthly-reset-at": "2000000000",
		}), ["rolling", "monthly"]);
		assert.equal(hasOpenCodeGoQuotaHeaders({
			"x-opencode-quota-weekly-reset-at": "2000000000",
		}), true);
		assert.equal(hasOpenCodeGoQuotaHeaders({
			"x-opencode-go-status": "available",
		}), false);
	});

	it("requires usage data for every window before treating quota as complete", () => {
		assert.equal(hasCompleteGoQuotaData(makeGoUsage({
			rolling: { usedPercent: 25 },
			weekly: { usedPercent: 50 },
		})), false);
		assert.equal(hasCompleteGoQuotaData(makeGoUsage({
			rolling: { usedPercent: 25 },
			weekly: { usedPercent: 50 },
			monthly: { usedPercent: 0 },
		})), true);
	});

	it("parses passive Go quota headers", () => {
		const usage = parseOpenCodeGoUsageHeaders({
			"x-opencode-go-status": "available",
			"x-opencode-go-model": "glm-5.1",
			"x-opencode-go-rolling-used-percent": "25",
			"x-opencode-go-weekly-used-percent": "50",
			"x-opencode-go-monthly-reset-after-seconds": "3600",
		}, 200)?.usage;

		assert.ok(usage);
		assert.equal(usage.status, "available");
		assert.equal(usage.workingModel, "glm-5.1");
		assert.equal(usage.rolling?.usedPercent, 25);
		assert.equal(usage.rolling?.remainingPercent, 75);
		assert.equal(usage.weekly?.usedPercent, 50);
		assert.equal(usage.monthly?.resetAfterSeconds, 3600);
		assert.equal(usage.quotaSource, "response headers");
	});

	it("infers rate limited Go status from 429", () => {
		const usage = parseOpenCodeGoUsageHeaders({ "retry-after": "15" }, 429, "glm-5.1")?.usage;
		assert.ok(usage);
		assert.equal(usage.status, "rate_limited");
		assert.equal(usage.rateLimitedModel, "glm-5.1");
		assert.match(usage.errorMessage ?? "", /15s/);
	});

	it("preserves previous Go quota when only model availability is known", () => {
		const usage = parseOpenCodeGoUsageHeaders({}, 200, "glm-5.1", makeGoUsage({
			available: false,
			status: "rate_limited",
			rolling: { usedPercent: 20, remainingPercent: 80 },
		}))?.usage;
		assert.ok(usage);
		assert.equal(usage.status, "available");
		assert.equal(usage.workingModel, "glm-5.1");
		assert.equal(usage.rolling?.usedPercent, 20);
		assert.equal(usage.errorMessage, undefined);
	});

	it("distinguishes real Go signal from bare successful responses", () => {
		assert.equal(parseOpenCodeGoUsageHeaders({ "x-opencode-go-rolling-used-percent": "25" }, 200)?.hasSignal, true);
		assert.equal(parseOpenCodeGoUsageHeaders({}, 429)?.hasSignal, true);
		assert.equal(parseOpenCodeGoUsageHeaders({}, 402)?.hasSignal, true);
		assert.equal(parseOpenCodeGoUsageHeaders({ server: "test" }, 200, "glm-test")?.hasSignal, false);
	});
});

// ───────── window helpers ─────────

describe("windowUsedPercent", () => {
	it("returns clamped percent from window", () => {
		assert.equal(windowUsedPercent({ used_percent: 50 }), 50);
	});

	it("returns 0 for null/undefined", () => {
		assert.equal(windowUsedPercent(null), 0);
		assert.equal(windowUsedPercent(undefined), 0);
	});

	it("clamps out-of-range", () => {
		assert.equal(windowUsedPercent({ used_percent: 150 }), 100);
		assert.equal(windowUsedPercent({ used_percent: -10 }), 0);
	});
});

describe("windowMinutes", () => {
	it("converts seconds to minutes", () => {
		assert.equal(windowMinutes({ limit_window_seconds: 300 }, 100), 5);
	});

	it("returns fallback for null/undefined", () => {
		assert.equal(windowMinutes(null, 100), 100);
		assert.equal(windowMinutes(undefined, 100), 100);
	});

	it("returns fallback for zero seconds", () => {
		assert.equal(windowMinutes({ limit_window_seconds: 0 }, 42), 42);
	});
});

describe("windowResetAfterSeconds", () => {
	it("returns rounded reset_after_seconds", () => {
		assert.equal(windowResetAfterSeconds({ reset_after_seconds: 3600.7 }), 3601);
	});

	it("returns 0 for null/undefined", () => {
		assert.equal(windowResetAfterSeconds(null), 0);
		assert.equal(windowResetAfterSeconds(undefined), 0);
	});

	it("returns 0 for zero/negative", () => {
		assert.equal(windowResetAfterSeconds({ reset_after_seconds: 0 }), 0);
		assert.equal(windowResetAfterSeconds({ reset_after_seconds: -5 }), 0);
	});
});

describe("windowResetAt", () => {
	it("returns reset_at when present", () => {
		assert.equal(windowResetAt({ reset_at: 1000 }), 1000);
	});

	it("computes from reset_after when reset_at missing", () => {
		const before = Math.round(Date.now() / 1000);
		const result = windowResetAt({ reset_after_seconds: 3600 });
		const after = Math.round(Date.now() / 1000);
		assert.ok(result! >= before + 3600 && result! <= after + 3600);
	});

	it("returns 0 when both missing", () => {
		assert.equal(windowResetAt(null), 0);
		assert.equal(windowResetAt(undefined), 0);
	});
});

// ───────── formatResetTime ─────────

describe("formatResetTime", () => {
	it("returns 'now' for past timestamp", () => {
		const past = Math.round(Date.now() / 1000) - 10;
		assert.equal(formatResetTime(past), "now");
	});

	it("returns duration for future timestamp", () => {
		const future = Math.floor(Date.now() / 1000) + 9000;
		const result = formatResetTime(future);
		assert.equal(result, "2.5h");
	});
});

// ───────── statusIcon ─────────

describe("statusIcon", () => {
	it("returns check for available", () => {
		assert.equal(statusIcon("available"), "✓");
	});

	it("returns hourglass for rate_limited", () => {
		assert.equal(statusIcon("rate_limited"), "⏳");
	});

	it("returns cross for credits_error", () => {
		assert.equal(statusIcon("credits_error"), "✗");
	});

	it("returns warning for error", () => {
		assert.equal(statusIcon("error"), "⚠");
	});

	it("returns em-dash for no_key", () => {
		assert.equal(statusIcon("no_key"), "—");
	});
});

// ───────── codexUsageHasData ─────────

describe("codexUsageHasData", () => {
	it("returns true for normal usage", () => {
		assert.equal(codexUsageHasData(makeCodexUsage()), true);
	});

	it("returns false for undefined", () => {
		assert.equal(codexUsageHasData(undefined), false);
	});

	it("returns false when error is set", () => {
		assert.equal(codexUsageHasData(makeCodexUsage({ error: "some error" })), false);
	});

	it("returns true for a rate limit with an active tier and error detail", () => {
		assert.equal(codexUsageHasData(makeCodexUsage({
			activeLimit: "premium",
			rateLimited: true,
			error: "Rate limited (429)",
		})), true);
	});
});

// ───────── usageHasData ─────────

describe("usageHasData", () => {
	it("returns true for available and limited statuses", () => {
		assert.equal(usageHasData({ status: "available" }), true);
		assert.equal(usageHasData({ status: "rate_limited" }), true);
		assert.equal(usageHasData({ status: "credits_error" }), true);
		assert.equal(usageHasData({ status: "error" }), true);
	});

	it("returns false for undefined", () => {
		assert.equal(usageHasData(undefined), false);
	});

	it("returns false for no_key", () => {
		assert.equal(usageHasData({ status: "no_key" }), false);
	});
});

// ───────── extractAccountId ─────────

describe("extractAccountId", () => {
	it("extracts account ID from valid JWT", () => {
		const payload = Buffer.from(JSON.stringify({
			"https://api.openai.com/auth": { chatgpt_account_id: "acc_123" },
		})).toString("base64url");
		const token = `header.${payload}.signature`;
		assert.equal(extractAccountId(token), "acc_123");
	});

	it("returns undefined for non-3-part token", () => {
		assert.equal(extractAccountId("invalid.token"), undefined);
	});

	it("returns undefined for malformed payload", () => {
		const token = "header.invalid-base64!.signature";
		assert.equal(extractAccountId(token), undefined);
	});

	it("returns undefined for missing account ID", () => {
		const payload = Buffer.from(JSON.stringify({})).toString("base64url");
		const token = `header.${payload}.signature`;
		assert.equal(extractAccountId(token), undefined);
	});
});

// ───────── readResponseText ─────────

describe("readResponseText", () => {
	it("returns empty string for null body", async () => {
		const response = new Response(null);
		assert.equal(await readResponseText(response), "");
	});

	it("reads text body correctly", async () => {
		const response = new Response("hello world");
		assert.equal(await readResponseText(response), "hello world");
	});

	it("reads empty body", async () => {
		const response = new Response("");
		assert.equal(await readResponseText(response), "");
	});

	it("reads multi-chunk body", async () => {
		const encoder = new TextEncoder();
		const stream = new ReadableStream({
			start(controller) {
				controller.enqueue(encoder.encode("chunk1"));
				controller.enqueue(encoder.encode("chunk2"));
				controller.close();
			},
		});
		const response = new Response(stream);
		assert.equal(await readResponseText(response), "chunk1chunk2");
	});

	it("handles large body close to size limit", async () => {
		const data = "x".repeat(512_000);
		const response = new Response(data);
		const text = await readResponseText(response);
		assert.equal(text.length, 512_000);
	});

	it("rejects when body exceeds size limit", async () => {
		const data = "x".repeat(512_001);
		const response = new Response(data);
		await assert.rejects(
			readResponseText(response),
			/Response body exceeded/,
		);
	});

	it("reads JSON body", async () => {
		const response = new Response(JSON.stringify({ key: "value" }));
		assert.equal(await readResponseText(response), '{"key":"value"}');
	});
});

// ───────── cancelResponseBody ─────────

describe("cancelResponseBody", () => {
	it("handles null body gracefully", async () => {
		const response = new Response(null);
		await cancelResponseBody(response);
	});

	it("cancels body stream", async () => {
		const response = new Response("test");
		await cancelResponseBody(response);
	});
});

// ───────── renderCodexWindows ─────────

describe("codexWindowLabel", () => {
	it("uses semantic labels for standard Codex windows", () => {
		assert.equal(codexWindowLabel(300, "5hr"), "5hr");
		assert.equal(codexWindowLabel(10080, "5hr"), "week");
	});

	it("formats nonstandard windows and falls back for invalid durations", () => {
		assert.equal(codexWindowLabel(1440, "5hr"), "1d");
		assert.equal(codexWindowLabel(90, "5hr"), "1.5h");
		assert.equal(codexWindowLabel(0, "week"), "week");
	});
});

describe("renderCodexWindows", () => {
	it("renders code review and credits when present", () => {
		const result = renderCodexWindows(
			makeCodexUsage({
				planType: "plus",
				primaryUsedPercent: 42,
				secondaryUsedPercent: 60,
				codeReviewUsedPercent: 10,
				codeReviewWindowMinutes: 1440,
				codeReviewResetAfterSeconds: 86400,
				primaryOverSecondaryLimitPercent: 10,
				creditsHasCredits: true,
				creditsBalance: "$5.00",
			}),
			identity,
			false,
		);
		const joined = result.join("\n");
		assert.match(joined, /Codex/);
		assert.match(joined, /plus/);
		assert.match(joined, /review/);
		assert.match(joined, /credits/);
		assert.match(joined, /\$5\.00/);
		assert.match(joined, /10%/);
		assert.match(joined, /42%/);
		assert.match(joined, /60%/);
	});

	it("shows plan type when non-unknown", () => {
		const result = renderCodexWindows(
			makeCodexUsage({ planType: "enterprise", primaryUsedPercent: 10, secondaryUsedPercent: 20 }),
			identity,
			false,
		);
		assert.match(result.join("\n"), /enterprise/);
	});

	it("renders error state", () => {
		const result = renderCodexWindows(
			makeCodexUsage({ source: "usage_api", error: "API connection failed" }),
			identity,
			false,
		);
		assert.match(result.join("\n"), /✗ Codex/);
		assert.match(result.join("\n"), /API connection failed/);
	});

	it("shows the active tier and rate_limited label", () => {
		const result = renderCodexWindows(
			makeCodexUsage({
				activeLimit: "premium",
				rateLimited: true,
				primaryUsedPercent: 100,
				secondaryUsedPercent: 50,
				primaryResetAt: Math.floor(Date.now() / 1000) + 300,
				source: "usage_api",
				error: "Rate limited (429)",
			}),
			identity,
			false,
		);
		const joined = result.join("\n");
		assert.match(joined, /premium/);
		assert.match(joined, /rate_limited/);
	});

	it("renders a retry countdown when rate limited without quota percentages", () => {
		const result = renderCodexWindows(
			makeCodexUsage({
				rateLimited: true,
				primaryUsedPercent: undefined,
				secondaryUsedPercent: undefined,
				primaryResetAfterSeconds: 30,
			}),
			identity,
			false,
		).join("\n");
		assert.match(result, /retry: 30s/);
	});

	it("renders a primary retry countdown alongside a cached secondary quota", () => {
		const result = renderCodexWindows(
			makeCodexUsage({
				rateLimited: true,
				primaryUsedPercent: undefined,
				secondaryUsedPercent: 55,
				primaryResetAfterSeconds: 30,
			}),
			identity,
			false,
		).join("\n");
		assert.match(result, /week.*55%/);
		assert.match(result, /retry: 30s/);
	});
});

// ───────── updateFooterStatus ─────────

describe("updateFooterStatus", () => {
	function captureFooter(snapshot: UsageSnapshot, provider?: string, overrideProvider?: string): string | undefined {
		let status: string | undefined;
		const ctx = {
			hasUI: true,
			model: provider ? { provider, id: "test-model", api: "openai-completions", baseUrl: "https://example.com" } : undefined,
			ui: {
				theme: { fg: (_color: string, text: string) => text },
				setStatus: (_id: string, value: string | undefined) => { status = value; },
			},
		} as any;
		updateFooterStatus(ctx, snapshot, overrideProvider);
		return status;
	}

	function anthropicUsage(overrides: Partial<AnthropicUsage> = {}): AnthropicUsage {
		return { available: true, status: "available", ...overrides };
	}

	function copilotUsage(overrides: Partial<CopilotUsage> = {}): CopilotUsage {
		return { available: true, status: "available", ...overrides };
	}

	function subscriptionUsage(overrides: Partial<SubscriptionUsage> & Pick<SubscriptionUsage, "provider">): SubscriptionUsage {
		return {
			label: overrides.provider,
			shortLabel: overrides.provider,
			available: true,
			status: "available",
			...overrides,
		};
	}

	it("shows only the selected provider balance and hides accounting detail", () => {
		const snapshot: UsageSnapshot = {
			openrouter: { dailySpend: 3.42, budget: { limit: 25, used: 6.3 }, creditRemaining: 42.1 },
			deepseek: { amount: 40.41, currency: "CNY", granted: 10, toppedUp: 30.41, available: true },
			moonshots: [
				{ provider: "moonshotai", label: "Moonshot AI", shortLabel: "Moonshot", currency: "USD", availableBalance: 49.59, available: true },
				{ provider: "moonshotai-cn", label: "Moonshot AI CN", shortLabel: "Moonshot CN", currency: "CNY", availableBalance: 12.3, available: true },
			],
			minimax: [
				{ kind: "account-balance", provider: "minimax", label: "MiniMax", shortLabel: "MiniMax", currency: "USD", availableBalance: 8.5, available: true },
				{ kind: "account-balance", provider: "minimax-cn", label: "MiniMax CN", shortLabel: "MiniMax CN", currency: "CNY", availableBalance: 99, available: true },
			],
			xiaomi: { availableBalance: 480.5, currency: "CNY", available: true },
			subscriptions: [],
		};

		assert.equal(captureFooter(snapshot, "openrouter"), "openrouter:$42.10");
		assert.equal(captureFooter(snapshot, "deepseek"), "deepseek:¥40.41");
		assert.equal(captureFooter(snapshot, "moonshotai"), "moonshotai:$49.59");
		assert.equal(captureFooter(snapshot, "moonshotai-cn"), "moonshotai-cn:¥12.30");
		assert.equal(captureFooter(snapshot, "minimax"), "minimax:$8.50");
		assert.equal(captureFooter(snapshot, "minimax-cn"), "minimax-cn:¥99.00");
		assert.equal(captureFooter(snapshot, "xiaomi"), "xiaomi:¥480.50");
		assert.equal(captureFooter(snapshot, "deepseek", "moonshotai"), "moonshotai:$49.59");
		assert.equal(captureFooter({ ...snapshot, openrouter: { creditRemaining: 0.001 } }, "openrouter"), "openrouter:$0.00");
		assert.equal(captureFooter({ ...snapshot, openrouter: { creditRemaining: -1 } }, "openrouter"), "openrouter:-$1.00");
	});

	it("hides missing balances and falls back to error only when no balance exists", () => {
		const moonshotError = {
			provider: "moonshotai",
			label: "Moonshot AI",
			shortLabel: "Moonshot",
			currency: "USD",
			error: "HTTP 500",
		};
		const minimaxError = {
			kind: "account-balance" as const,
			provider: "minimax",
			label: "MiniMax",
			shortLabel: "MiniMax",
			currency: "USD",
			error: "HTTP 500",
		};
		assert.equal(
			captureFooter({ openrouter: { dailySpend: 3.42, budget: { limit: 25, used: 6.3 } }, subscriptions: [] }, "openrouter"),
			undefined,
		);
		assert.equal(
			captureFooter({ openrouter: { error: "Key accounting unavailable" }, subscriptions: [] }, "openrouter"),
			"openrouter:error",
		);
		assert.equal(
			captureFooter({ openrouter: { creditRemaining: 42, error: "Key accounting unavailable" }, subscriptions: [] }, "openrouter"),
			"openrouter:$42.00",
		);
		assert.equal(captureFooter({ deepseek: { error: "HTTP 500" }, subscriptions: [] }, "deepseek"), "deepseek:error");
		assert.equal(captureFooter({ moonshots: [moonshotError], subscriptions: [] }, "moonshotai"), "moonshotai:error");
		assert.equal(captureFooter({ minimax: [minimaxError], subscriptions: [] }, "minimax"), "minimax:error");
		assert.equal(captureFooter({ xiaomi: { error: "HTTP 500" }, subscriptions: [] }, "xiaomi"), "xiaomi:error");
		assert.equal(
			captureFooter({ deepseek: { amount: 0.5, currency: "CNY", available: false }, subscriptions: [] }, "deepseek"),
			"deepseek:¥0.50",
		);
		assert.equal(
			captureFooter({ openrouter: { creditRemaining: Number.NaN }, subscriptions: [] }, "openrouter"),
			undefined,
		);
		assert.equal(
			captureFooter({ deepseek: { amount: 40.41, currency: "CNY", available: true }, subscriptions: [] }, undefined),
			undefined,
		);
		assert.equal(
			captureFooter({ deepseek: { amount: 40.41, currency: "CNY", available: true }, subscriptions: [] }, "anthropic"),
			undefined,
		);
	});

	it("shows only the shortest Codex window and places limited after the colon", () => {
		const bothWindows = makeCodexUsage({
			primaryUsedPercent: 42,
			primaryWindowMinutes: 300,
			primaryResetAfterSeconds: 7200,
			secondaryUsedPercent: 55,
			secondaryWindowMinutes: 10080,
			secondaryResetAfterSeconds: 86400,
		});
		assert.equal(captureFooter({ codex: bothWindows, subscriptions: [] }, "openai-codex"), "openai-codex:42%/2h");
		assert.equal(captureFooter({ openai: { source: "codex_cli", usage: bothWindows }, subscriptions: [] }, "openai"), "openai:42%/2h");
		assert.equal(captureFooter({ openai: { source: "web", url: "https://chatgpt.com/settings/usage" }, subscriptions: [] }, "openai"), undefined);

		const swappedDurations = makeCodexUsage({
			primaryUsedPercent: 55,
			primaryWindowMinutes: 10080,
			primaryResetAfterSeconds: 0,
			secondaryUsedPercent: 42,
			secondaryWindowMinutes: 300,
			secondaryResetAfterSeconds: 0,
		});
		assert.equal(captureFooter({ codex: swappedDurations, subscriptions: [] }, "openai-codex"), "openai-codex:42%");

		const secondaryOnly = makeCodexUsage({
			primaryUsedPercent: undefined,
			secondaryUsedPercent: 55,
			primaryResetAfterSeconds: 0,
			secondaryResetAfterSeconds: 0,
		});
		assert.equal(captureFooter({ codex: secondaryOnly, subscriptions: [] }, "openai-codex"), "openai-codex:55%");

		const expired = makeCodexUsage({ primaryUsedPercent: 42, primaryResetAt: 1 });
		assert.equal(captureFooter({ codex: expired, subscriptions: [] }, "openai-codex"), "openai-codex:--");

		const limitedWithWindow = makeCodexUsage({
			rateLimited: true,
			primaryUsedPercent: 42,
			primaryResetAfterSeconds: 7200,
		});
		assert.equal(
			captureFooter({ codex: limitedWithWindow, subscriptions: [] }, "openai-codex"),
			"openai-codex:ran out, 42%/2h",
		);

		const limitedRetryWithSecondary = makeCodexUsage({
			rateLimited: true,
			primaryUsedPercent: undefined,
			secondaryUsedPercent: 55,
			primaryResetAfterSeconds: 30,
			secondaryResetAfterSeconds: 0,
		});
		assert.equal(
			captureFooter({ codex: limitedRetryWithSecondary, subscriptions: [] }, "openai-codex"),
			"openai-codex:ran out, ⏳/30s,55%",
		);

		const limitedWithoutWindows = makeCodexUsage({
			rateLimited: true,
			primaryUsedPercent: undefined,
			secondaryUsedPercent: undefined,
			primaryResetAfterSeconds: 0,
			secondaryResetAfterSeconds: 0,
		});
		assert.equal(
			captureFooter({ codex: limitedWithoutWindows, subscriptions: [] }, "openai-codex"),
			"openai-codex:ran out, ⏳",
		);

		const availableWithoutWindows = makeCodexUsage({
			primaryUsedPercent: undefined,
			secondaryUsedPercent: undefined,
		});
		assert.equal(
			captureFooter({ codex: availableWithoutWindows, subscriptions: [] }, "openai-codex"),
			"openai-codex:✓",
		);
		assert.equal(
			captureFooter({ codex: makeCodexUsage({ error: "HTTP 500", rateLimited: false }), subscriptions: [] }, "openai-codex"),
			undefined,
		);
	});

	it("renders Anthropic and Copilot shortest windows with original status icons", () => {
		const anthropicBoth = anthropicUsage({
			fiveHour: { utilizationPercent: 36, resetAfterSeconds: 7200 },
			weekly: { utilizationPercent: 3, resetAfterSeconds: 86400 },
		});
		assert.equal(captureFooter({ anthropic: anthropicBoth, subscriptions: [] }, "anthropic"), "anthropic:36%/2h");
		assert.equal(
			captureFooter({ anthropic: anthropicUsage({ weekly: { utilizationPercent: 3, resetAfterSeconds: 86400 } }), subscriptions: [] }, "anthropic"),
			"anthropic:3%/1d",
		);
		assert.equal(
			captureFooter({
				anthropic: anthropicUsage({ fiveHour: { utilizationPercent: 36, resetAt: 1 }, weekly: { utilizationPercent: 3, resetAfterSeconds: 86400 } }),
				subscriptions: [],
			}, "anthropic"),
			"anthropic:--",
		);
		assert.equal(
			captureFooter({
				anthropic: anthropicUsage({ status: "rate_limited", fiveHour: { utilizationPercent: 36, resetAfterSeconds: 7200 } }),
				subscriptions: [],
			}, "anthropic"),
			"anthropic:ran out, 36%/2h",
		);
		assert.equal(
			captureFooter({ anthropic: anthropicUsage({ status: "rate_limited", retryAfterSeconds: 30 }), subscriptions: [] }, "anthropic"),
			"anthropic:ran out, ⏳/30s",
		);
		assert.equal(
			captureFooter({ anthropic: anthropicUsage({ status: "rate_limited" }), subscriptions: [] }, "anthropic"),
			"anthropic:ran out, ⏳",
		);
		assert.equal(
			captureFooter({ anthropic: anthropicUsage({ status: "credits_error" }), subscriptions: [] }, "anthropic"),
			"anthropic:ran out, ✗",
		);
		assert.equal(captureFooter({ anthropic: anthropicUsage(), subscriptions: [] }, "anthropic"), "anthropic:✓");
		assert.equal(captureFooter({ anthropic: anthropicUsage({ status: "error" }), subscriptions: [] }, "anthropic"), "anthropic:⚠");

		const copilotBoth = copilotUsage({
			premiumRequests: { usedPercent: 10, resetAfterSeconds: 3600 },
			requests: { usedPercent: 20, resetAfterSeconds: 7200 },
		});
		assert.equal(captureFooter({ copilot: copilotBoth, subscriptions: [] }, "github-copilot"), "github-copilot:10%p/1h");
		const copilotExact = copilotUsage({
			premiumRequests: { usedPercent: 15, used: 45, limit: 300, resetAfterSeconds: 3600 },
		});
		assert.equal(captureFooter({ copilot: copilotExact, subscriptions: [] }, "github-copilot"), "github-copilot:15%p(45/300)/1h");
		assert.equal(
			captureFooter({
				copilot: copilotUsage({ status: "rate_limited", premiumRequests: { usedPercent: 15, used: 45, limit: 300, resetAfterSeconds: 3600 } }),
				subscriptions: [],
			}, "github-copilot"),
			"github-copilot:ran out, 15%p(45/300)/1h",
		);
		assert.equal(
			captureFooter({ copilot: copilotUsage({ premiumRequests: { usedPercent: 0, unlimited: true, remainingPercent: 100 } }), subscriptions: [] }, "github-copilot"),
			"github-copilot:unlimited",
		);
		assert.equal(
			captureFooter({ copilot: copilotUsage({ requests: { usedPercent: 20, resetAfterSeconds: 7200 } }), subscriptions: [] }, "github-copilot"),
			"github-copilot:20%r/2h",
		);
		assert.equal(
			captureFooter({ copilot: copilotUsage({ premiumRequests: { usedPercent: 10, resetAt: 1 } }), subscriptions: [] }, "github-copilot"),
			"github-copilot:--p",
		);
		assert.equal(
			captureFooter({
				copilot: copilotUsage({ status: "rate_limited", premiumRequests: { usedPercent: 10, resetAfterSeconds: 3600 } }),
				subscriptions: [],
			}, "github-copilot"),
			"github-copilot:ran out, 10%p/1h",
		);
		assert.equal(
			captureFooter({ copilot: copilotUsage({ status: "rate_limited", retryAfterSeconds: 30 }), subscriptions: [] }, "github-copilot"),
			"github-copilot:ran out, ⏳/30s",
		);
		assert.equal(captureFooter({ copilot: copilotUsage(), subscriptions: [] }, "github-copilot"), "github-copilot:✓");
		assert.equal(
			captureFooter({ copilot: copilotUsage({ status: "credits_error" }), subscriptions: [] }, "github-copilot"),
			"github-copilot:ran out, ✗",
		);
	});

	it("renders OpenCode Go and compatible subscription shortest windows", () => {
		const go = makeGoUsage({
			rolling: { usedPercent: 20, resetAfterSeconds: 11520 },
			weekly: { usedPercent: 40, resetAfterSeconds: 86400 },
			monthly: { usedPercent: 60, resetAfterSeconds: 172800 },
		});
		assert.equal(captureFooter({ go, subscriptions: [] }, "opencode-go"), "opencode-go:20%r/3.2h");
		assert.equal(
			captureFooter({ go: makeGoUsage({ weekly: { usedPercent: 40, resetAfterSeconds: 86400 } }), subscriptions: [] }, "opencode-go"),
			"opencode-go:40%w/1d",
		);
		assert.equal(
			captureFooter({ go: makeGoUsage({ rolling: { usedPercent: 20, resetAt: 1 } }), subscriptions: [] }, "opencode-go"),
			"opencode-go:--r",
		);
		assert.equal(
			captureFooter({ go: makeGoUsage({ status: "rate_limited", rolling: { usedPercent: 20, resetAfterSeconds: 11520 } }), subscriptions: [] }, "opencode-go"),
			"opencode-go:ran out, 20%r/3.2h",
		);
		assert.equal(
			captureFooter({ go: makeGoUsage({ status: "rate_limited", retryAfterSeconds: 30 }), subscriptions: [] }, "opencode-go"),
			"opencode-go:ran out, ⏳/30s",
		);
		assert.equal(captureFooter({ go: makeGoUsage(), subscriptions: [] }, "opencode-go"), "opencode-go:✓");

		const kimi = subscriptionUsage({
			provider: "kimi-coding",
			rolling: { usedPercent: 43, resetAfterSeconds: 7200 },
			weekly: { usedPercent: 12, resetAfterSeconds: 86400 },
		});
		assert.equal(captureFooter({ subscriptions: [kimi] }, "kimi-coding"), "kimi-coding:43%r/2h");
		assert.equal(
			captureFooter({ subscriptions: [{ ...kimi, status: "rate_limited" }] }, "kimi-coding"),
			"kimi-coding:ran out, 43%r/2h",
		);
		assert.equal(captureFooter({ subscriptions: [subscriptionUsage({ provider: "opencode" })] }, "opencode"), "opencode:✓");
		assert.equal(
			captureFooter({ subscriptions: [subscriptionUsage({ provider: "zai", status: "rate_limited", retryAfterSeconds: 30 })] }, "zai"),
			"zai:ran out, ⏳/30s",
		);
		assert.equal(
			captureFooter({ subscriptions: [subscriptionUsage({ provider: "zai-coding-cn", status: "credits_error" })] }, "zai-coding-cn"),
			"zai-coding-cn:ran out, ✗",
		);
		assert.equal(
			captureFooter({ subscriptions: [subscriptionUsage({ provider: "opencode", status: "no_key" })] }, "opencode"),
			undefined,
		);
	});

	it("renders MiniMax token plan quota and account balance modes", () => {
		const tokenPlan = {
			kind: "token-plan" as const,
			provider: "minimax",
			label: "MiniMax",
			shortLabel: "MiniMax",
			available: true,
			status: "available" as const,
			rolling: { usedPercent: 43, resetAfterSeconds: 7200 },
			weekly: { usedPercent: 12, resetAfterSeconds: 86400 },
		};
		assert.equal(captureFooter({ minimax: [tokenPlan], subscriptions: [] }, "minimax"), "minimax:43%r/2h");
		assert.equal(
			captureFooter({ minimax: [{ ...tokenPlan, status: "rate_limited" as const }], subscriptions: [] }, "minimax"),
			"minimax:ran out, 43%r/2h",
		);
		const account = {
			kind: "account-balance" as const,
			provider: "minimax",
			label: "MiniMax",
			shortLabel: "MiniMax",
			currency: "USD",
			availableBalance: 8.5,
			available: true,
		};
		assert.equal(captureFooter({ minimax: [account], subscriptions: [] }, "minimax"), "minimax:$8.50");
	});
});

// ───────── renderAnthropicWindows ─────────

describe("renderAnthropicWindows", () => {
	it("renders 5hr/week utilization windows", () => {
		const anthropic: AnthropicUsage = {
			available: true,
			status: "available",
			authType: "oauth",
			source: "usage_api",
			fiveHour: { utilizationPercent: 36, resetAfterSeconds: 7200 },
			weekly: { utilizationPercent: 3, resetAfterSeconds: 520000 },
		};
		const result = renderAnthropicWindows(anthropic, identity, false);
		const joined = result.join("\n");
		assert.match(joined, /Anthropic/);
		assert.match(joined, /Claude Pro\/Max/);
		assert.match(joined, /5hr/);
		assert.match(joined, /week/);
		assert.match(joined, /36%/);
		assert.match(joined, /3%/);
		assert.match(joined, /resets in/);
	});

	it("renders retry-only rate limit", () => {
		const anthropic: AnthropicUsage = {
			available: false,
			status: "rate_limited",
			authType: "oauth",
			rateLimitedModel: "claude-sonnet-4-5",
			retryAfterSeconds: 30,
			errorMessage: "Rate limited",
		};
		const result = renderAnthropicWindows(anthropic, identity, false).join("\n");
		assert.match(result, /rate limited/);
		assert.match(result, /retry: 30s/);
		assert.match(result, /claude-sonnet-4-5/);
	});

	it("counts retry delays down from their absolute reset time", () => {
		const anthropic: AnthropicUsage = {
			available: false,
			status: "rate_limited",
			retryAfterSeconds: 30,
			retryResetAt: Math.floor(Date.now() / 1000) - 1,
		};
		const result = renderAnthropicWindows(anthropic, identity, false).join("\n");
		assert.match(result, /retry: now/);
		assert.doesNotMatch(result, /retry: 30s/);
	});

	it("renders with color when useColor=true", () => {
		const anthropic: AnthropicUsage = {
			available: true,
			status: "available",
			fiveHour: { utilizationPercent: 50 },
		};
		const colorFmt = (color: string, text: string) => `[${color}:${text}]`;
		const result = renderAnthropicWindows(anthropic, colorFmt, true).join("\n");
		assert.match(result, /\[success/);
	});
});

// ───────── renderCopilotWindows ─────────

describe("renderCopilotWindows", () => {
	it("renders Copilot quota windows", () => {
		const copilot: CopilotUsage = {
			available: true,
			status: "available",
			workingModel: "gpt-5-mini",
			premiumRequests: { usedPercent: 40, remainingPercent: 60, resetAfterSeconds: 120 },
			requests: { usedPercent: 10, remainingPercent: 90, resetAfterSeconds: 60 },
		};
		const result = renderCopilotWindows(copilot, identity, false).join("\n");
		assert.match(result, /GitHub Copilot/);
		assert.match(result, /premium/);
		assert.match(result, /requests/);
		assert.match(result, /40%/);
		assert.match(result, /gpt-5-mini/);
	});

	it("renders exact request counters when the window reports them", () => {
		const copilot: CopilotUsage = {
			available: true,
			status: "available",
			premiumRequests: { usedPercent: 15, used: 45, limit: 300, remainingPercent: 85, resetAfterSeconds: 3600 },
			requests: { usedPercent: 10, limit: 1000, remaining: 900, resetAfterSeconds: 3600 },
		};
		const result = renderCopilotWindows(copilot, identity, false).join("\n");
		assert.match(result, /premium\s+.*\s+15% \(45\/300\)\s+resets in 1h/);
		assert.match(result, /requests\s+.*\s+10% \(100\/1000\)\s+resets in 1h/);
		assert.doesNotMatch(result, /left/);
		assert.doesNotMatch(result, /used/);
	});

	it("renders unlimited windows and omits detail when only percentages exist", () => {
		const copilot: CopilotUsage = {
			available: true,
			status: "available",
			premiumRequests: { usedPercent: 0, unlimited: true, remainingPercent: 100 },
			requests: { usedPercent: 10, remainingPercent: 90 },
		};
		const result = renderCopilotWindows(copilot, identity, false).join("\n");
		assert.match(result, /premium\s+unlimited/);
		assert.match(result, /requests\s+.*\s+10%\s*$/m);
	});

	it("renders retry-only rate limit", () => {
		const copilot: CopilotUsage = {
			available: false,
			status: "rate_limited",
			rateLimitedModel: "gpt-5-mini",
			retryAfterSeconds: 45,
			errorMessage: "Rate limited",
		};
		const result = renderCopilotWindows(copilot, identity, false).join("\n");
		assert.match(result, /rate limited/);
		assert.match(result, /retry: 45s/);
		assert.match(result, /gpt-5-mini/);
	});

	it("renders with color when useColor=true", () => {
		const copilot: CopilotUsage = {
			available: true,
			status: "available",
			requests: { usedPercent: 50, remainingPercent: 50 },
		};
		const colorFmt = (color: string, text: string) => `[${color}:${text}]`;
		const result = renderCopilotWindows(copilot, colorFmt, true).join("\n");
		assert.match(result, /\[success/);
	});
});

// ───────── renderGoWindows ─────────

describe("renderGoWindows", () => {
	it("renders quota data windows", () => {
		const go = makeGoUsage({
			rolling: { usedPercent: 20, remainingPercent: 80, resetAfterSeconds: 11520 },
			weekly: { usedPercent: 40, remainingPercent: 60, resetAt: Math.floor(Date.now() / 1000) + 604800 },
			monthly: { usedPercent: 60, remainingPercent: 40, resetAt: Math.floor(Date.now() / 1000) + 2592000 },
			quotaSource: "/path/to/config",
		});
		const result = renderGoWindows(go, identity, false);
		const joined = result.join("\n");
		assert.match(joined, /OpenCode Go/);
		assert.match(joined, /20%/);
		assert.match(joined, /40%/);
		assert.match(joined, /60%/);
		assert.match(joined, /rolling/);
		assert.match(joined, /week/);
		assert.match(joined, /month/);
	});

	it("renders no_key status", () => {
		const result = renderGoWindows(makeGoUsage({ available: false, status: "no_key" }), identity, false);
		assert.match(result.join("\n"), /no key/);
	});

	it("renders rate_limited with error message", () => {
		const go = makeGoUsage({
			available: false,
			status: "rate_limited",
			rateLimitedModel: "qwen3.5-plus",
			errorMessage: "Rate limit exceeded",
		});
		const result = renderGoWindows(go, identity, false);
		const joined = result.join("\n");
		assert.match(joined, /rate limited/);
		assert.match(joined, /qwen3\.5-plus/);
		assert.match(joined, /Rate limit exceeded/);
	});

	it("renders with color when useColor=true", () => {
		const go = makeGoUsage({ rolling: { usedPercent: 50, remainingPercent: 50, resetAfterSeconds: 3600 } });
		const colorFmt = (color: string, text: string) => `[${color}:${text}]`;
		const result = renderGoWindows(go, colorFmt, true);
		assert.match(result.join("\n"), /\[success/);
	});
});

// ───────── renderSubscriptionWindows ─────────

describe("renderSubscriptionWindows", () => {
	it("renders generic subscription quota windows", () => {
		const subscription: SubscriptionUsage = {
			provider: "opencode",
			label: "OpenCode Zen",
			shortLabel: "Zen",
			available: true,
			status: "available",
			workingModel: "big-pickle",
			rolling: { usedPercent: 35, remainingPercent: 65, resetAfterSeconds: 3600 },
		};
		const result = renderSubscriptionWindows(subscription, identity, false).join("\n");
		assert.match(result, /OpenCode Zen/);
		assert.match(result, /rolling/);
		assert.match(result, /35%/);
		assert.match(result, /big-pickle/);
	});

	it("renders retry-only generic subscription rate limit", () => {
		const subscription: SubscriptionUsage = {
			provider: "opencode",
			label: "OpenCode Zen",
			shortLabel: "Zen",
			available: false,
			status: "rate_limited",
			rateLimitedModel: "big-pickle",
			retryAfterSeconds: 30,
		};
		const result = renderSubscriptionWindows(subscription, identity, false).join("\n");
		assert.match(result, /rate limited/);
		assert.match(result, /retry: 30s/);
		assert.match(result, /big-pickle/);
	});

	it("renders expired windows as stale instead of the stale percentage", () => {
		const subscription: SubscriptionUsage = {
			provider: "kimi-coding",
			label: "Kimi Coding",
			shortLabel: "Kimi",
			available: true,
			status: "available",
			rolling: { usedPercent: 100, remainingPercent: 0, resetAt: Math.round(Date.now() / 1000) - 30 },
			weekly: { usedPercent: 61, remainingPercent: 39, resetAt: Math.round(Date.now() / 1000) + 86400 },
		};
		const result = renderSubscriptionWindows(subscription, identity, false).join("\n");
		assert.match(result, /rolling/);
		assert.match(result, /--\s+stale/);
		assert.doesNotMatch(result, /refreshing/);
		assert.doesNotMatch(result, /100%/);
		assert.match(result, /61%/);
	});
});

// ───────── buildUsageWidget ─────────

describe("buildUsageWidget", () => {
	const mockTheme = {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	} as any;

	const widgetText = (widget: string[]): string => widget.join("\n");

	it("renders loading state", () => {
		const result = buildUsageWidget({ subscriptions: [] }, mockTheme, true);
		assert.match(widgetText(result), /Checking usage limits/);
	});

	it("keeps completed providers visible while remaining checks load", () => {
		const subscription: SubscriptionUsage = {
			provider: "zai",
			label: "Z.AI",
			shortLabel: "Z.AI",
			available: true,
			status: "available",
		};
		const result = widgetText(buildUsageWidget({ subscriptions: [subscription] }, mockTheme, true));
		assert.match(result, /Z\.AI/);
		assert.match(result, /Checking usage limits/);
	});

	it("renders with both services configured", () => {
		const codex = makeCodexUsage({ planType: "plus", primaryUsedPercent: 30, secondaryUsedPercent: 40 });
		const result = widgetText(buildUsageWidget({ codex, go: makeGoUsage(), subscriptions: [] }, mockTheme, false));
		assert.match(result, /Usage Limits/);
		assert.match(result, /Codex/);
		assert.match(result, /OpenCode Go/);
	});

	it("omits unconfigured services instead of showing 'not configured'", () => {
		const result = widgetText(buildUsageWidget({ subscriptions: [] }, mockTheme, false));
		assert.doesNotMatch(result, /not configured/);
		assert.doesNotMatch(result, /Codex/);
		assert.doesNotMatch(result, /OpenCode Go/);
		assert.match(result, /Usage Limits/);
	});

	it("renders generic subscription providers", () => {
		const subscription: SubscriptionUsage = {
			provider: "opencode",
			label: "OpenCode Zen",
			shortLabel: "Zen",
			available: true,
			status: "available",
			workingModel: "big-pickle",
		};
		const result = widgetText(buildUsageWidget({ subscriptions: [subscription] }, mockTheme, false));
		assert.match(result, /OpenCode Zen/);
		assert.match(result, /big-pickle/);
	});

	it("shows partial services", () => {
		const codex = makeCodexUsage({ primaryUsedPercent: 50, secondaryUsedPercent: 50 });
		const result = widgetText(buildUsageWidget({ codex, subscriptions: [] }, mockTheme, false));
		assert.match(result, /Codex/);
		assert.doesNotMatch(result, /not configured/);
		assert.doesNotMatch(result, /OpenCode Go/);
	});

	it("renders OpenAI Codex CLI data or web guidance fallback", () => {
		const usage = makeCodexUsage({ planType: "plus", primaryUsedPercent: 42, secondaryUsedPercent: 55 });
		const cli = widgetText(buildUsageWidget({ openai: { source: "codex_cli", usage }, subscriptions: [] }, mockTheme, false));
		assert.match(cli, /OpenAI \(data from codex cli\)/);
		assert.match(cli, /42%/);

		const web = widgetText(buildUsageWidget({
			openai: { source: "web", url: "https://chatgpt.com/settings/usage" },
			subscriptions: [],
		}, mockTheme, false));
		assert.match(web, /OpenAI/);
		assert.match(web, /Manage usage: https:\/\/chatgpt\.com\/settings\/usage/);
		assert.doesNotMatch(web, /data from codex cli/);
		assert.doesNotMatch(web, /42%/);
	});
});

// ───────── buildStartupUsageMessage ─────────

describe("buildStartupUsageMessage", () => {
	it("does not append widget enable help", () => {
		const result = buildStartupUsageMessage({ subscriptions: [] });
		assert.doesNotMatch(result, /showWidget/);
	});

	it("aligns window columns across provider sections and labels used percent once", () => {
		const codex = makeCodexUsage({ planType: "plus", primaryUsedPercent: 49, secondaryUsedPercent: 62, primaryResetAfterSeconds: 300, secondaryResetAfterSeconds: 328320 });
		const copilot: CopilotUsage = {
			available: true,
			status: "available",
			premiumRequests: { usedPercent: 15, used: 45, limit: 300, resetAfterSeconds: 3600 },
		};
		const go = makeGoUsage({ rolling: { usedPercent: 20, resetAfterSeconds: 11520 } });
		const result = buildStartupUsageMessage({ codex, copilot, go, subscriptions: [] });
		assert.match(result, /Usage Limits \(used %\)/);
		assert.match(result, /15% \(45\/300\)/);
		assert.doesNotMatch(result, /% left/);
		assert.doesNotMatch(result, /% used/);
		const resetColumns = result
			.split("\n")
			.filter((line) => line.includes("resets in"))
			.map((line) => line.indexOf("resets in"));
		assert.ok(resetColumns.length >= 4);
		assert.equal(new Set(resetColumns).size, 1, `misaligned reset columns: ${resetColumns.join(",")}`);
	});

	it("renders both services", () => {
		const codex = makeCodexUsage({ planType: "plus", primaryUsedPercent: 30, secondaryUsedPercent: 40 });
		const result = buildStartupUsageMessage({ codex, go: makeGoUsage(), subscriptions: [] });
		assert.match(result, /Usage Limits/);
		assert.match(result, /Codex/);
		assert.match(result, /OpenCode Go/);
	});

	it("omits unconfigured services instead of showing 'not configured'", () => {
		const result = buildStartupUsageMessage({ subscriptions: [] });
		assert.doesNotMatch(result, /not configured/);
		assert.doesNotMatch(result, /Codex/);
		assert.doesNotMatch(result, /OpenCode Go/);
	});

	it("renders OpenAI Codex CLI data or web guidance fallback", () => {
		const usage = makeCodexUsage({ planType: "plus", primaryUsedPercent: 42, secondaryUsedPercent: 55 });
		const cli = buildStartupUsageMessage({ openai: { source: "codex_cli", usage }, subscriptions: [] });
		assert.match(cli, /OpenAI \(data from codex cli\)/);
		assert.match(cli, /42%/);

		const web = buildStartupUsageMessage({
			openai: { source: "web", url: "https://chatgpt.com/settings/usage" },
			subscriptions: [],
		});
		assert.match(web, /OpenAI/);
		assert.match(web, /Manage usage: https:\/\/chatgpt\.com\/settings\/usage/);
		assert.doesNotMatch(web, /data from codex cli/);
		assert.doesNotMatch(web, /42%/);
	});

	it("renders generic subscription providers", () => {
		const subscription: SubscriptionUsage = {
			provider: "opencode",
			label: "OpenCode Zen",
			shortLabel: "Zen",
			available: true,
			status: "available",
			workingModel: "big-pickle",
		};
		const result = buildStartupUsageMessage({ subscriptions: [subscription] });
		assert.match(result, /OpenCode Zen/);
		assert.match(result, /big-pickle/);
	});
});

// ───────── readJsonObject ─────────

describe("readJsonObject", () => {
	it("returns undefined for non-existent file", () => {
		assert.equal(readJsonObject("/nonexistent/file.json"), undefined);
	});

	it("returns undefined for invalid JSON", () => {
		const tmpFile = `/tmp/pi-usage-test-${Date.now()}.json`;
		fs.writeFileSync(tmpFile, "not json");
		assert.equal(readJsonObject(tmpFile), undefined);
		fs.unlinkSync(tmpFile);
	});

	it("returns undefined for array JSON", () => {
		const tmpFile = `/tmp/pi-usage-test-${Date.now()}.json`;
		fs.writeFileSync(tmpFile, JSON.stringify([1, 2, 3]));
		assert.equal(readJsonObject(tmpFile), undefined);
		fs.unlinkSync(tmpFile);
	});

	it("parses valid JSON object", () => {
		const tmpFile = `/tmp/pi-usage-test-${Date.now()}.json`;
		fs.writeFileSync(tmpFile, JSON.stringify({ key: "value" }));
		const result = readJsonObject(tmpFile);
		assert.deepEqual(result, { key: "value" });
		fs.unlinkSync(tmpFile);
	});
});

// ───────── widgetSettingFromConfig ─────────

describe("widgetSettingFromConfig", () => {
	it("returns undefined for undefined config", () => {
		assert.equal(widgetSettingFromConfig(undefined), undefined);
	});

	it("reads showWidget boolean", () => {
		assert.equal(widgetSettingFromConfig({ showWidget: true }), true);
		assert.equal(widgetSettingFromConfig({ showWidget: false }), false);
	});

	it("reads showWidget string", () => {
		assert.equal(widgetSettingFromConfig({ showWidget: "true" }), true);
		assert.equal(widgetSettingFromConfig({ showWidget: "false" }), false);
	});

	it("falls back to widget field", () => {
		assert.equal(widgetSettingFromConfig({ widget: true }), true);
	});

	it("prefers showWidget over widget", () => {
		assert.equal(widgetSettingFromConfig({ showWidget: true, widget: false }), true);
		assert.equal(widgetSettingFromConfig({ showWidget: false, widget: true }), false);
	});
});

// ───────── parseOpenCodeGoUsagePayload ─────────

describe("parseOpenCodeGoUsagePayload", () => {
	const samplePayload = {
		usage: {
			rolling: { status: "ok", percent: 30, resetsAt: "2026-11-21T15:00:00.000Z" },
			weekly: { status: "rate-limited", percent: 100, resetsAt: "2026-11-23T00:00:00.000Z" },
			monthly: { status: "ok", percent: 50, resetsAt: "2026-12-01T00:00:00.000Z" },
		},
	};

	it("parses all three windows from usage API response", () => {
		const result = parseOpenCodeGoUsagePayload(samplePayload);
		assert.ok(result);
		assert.equal(result.rolling?.usedPercent, 30);
		assert.equal(result.rolling?.remainingPercent, 70);
		assert.equal(result.rolling?.resetAt, Math.round(Date.parse("2026-11-21T15:00:00.000Z") / 1000));
		assert.equal(result.weekly?.usedPercent, 100);
		assert.equal(result.weekly?.remainingPercent, 0);
		assert.equal(result.monthly?.usedPercent, 50);
		assert.equal(result.monthly?.remainingPercent, 50);
		assert.equal(isOpenCodeGoUsageRateLimited(samplePayload), true);
	});

	it("parses partial data and clamps percent", () => {
		const payload = {
			usage: {
				weekly: { status: "ok", percent: 150 },
				monthly: { status: "ok", percent: 60 },
			},
		};
		const result = parseOpenCodeGoUsagePayload(payload);
		assert.ok(result);
		assert.equal(result.rolling, undefined);
		assert.equal(result.weekly?.usedPercent, 100);
		assert.equal(result.weekly?.remainingPercent, 0);
		assert.equal(result.weekly?.resetAt, undefined);
		assert.equal(result.monthly?.usedPercent, 60);
		assert.equal(isOpenCodeGoUsageRateLimited(payload), false);
	});

	it("returns undefined for missing or unusable usage object", () => {
		assert.equal(parseOpenCodeGoUsagePayload(null), undefined);
		assert.equal(parseOpenCodeGoUsagePayload({}), undefined);
		assert.equal(parseOpenCodeGoUsagePayload({ usage: {} }), undefined);
		assert.equal(parseOpenCodeGoUsagePayload({ usage: { rolling: { status: "ok" } } }), undefined);
		assert.equal(parseOpenCodeGoUsagePayload({ usage: { rolling: { status: "ok", percent: "bad" } } }), undefined);
	});
});

// ───────── checkOpenCodeGoUsage ─────────

describe("checkOpenCodeGoUsage", () => {
	const realFetch = globalThis.fetch;

	afterEach(() => {
		globalThis.fetch = realFetch;
	});

	it("returns no_key when auth is missing", async () => {
		const usage = await checkOpenCodeGoUsage(undefined);
		assert.equal(usage.status, "no_key");
		assert.equal(usage.available, false);
	});

	it("uses the official usage API without making a model probe", async () => {
		const seen: Array<{ url: string; auth: string | null }> = [];
		globalThis.fetch = async (url, init) => {
			const headers = new Headers(init?.headers);
			seen.push({ url: String(url), auth: headers.get("authorization") });
			return Response.json({
				usage: {
					rolling: { status: "ok", percent: 30, resetsAt: "2026-11-21T15:00:00.000Z" },
					weekly: { status: "ok", percent: 20, resetsAt: "2026-11-23T00:00:00.000Z" },
					monthly: { status: "ok", percent: 50, resetsAt: "2026-12-01T00:00:00.000Z" },
				},
			});
		};

		const usage = await checkOpenCodeGoUsage({ apiKey: "oc_sk_test", baseUrl: "https://opencode.ai/zen/go/v1" });
		assert.deepEqual(seen, [{ url: OPENCODE_GO_USAGE_URL, auth: "Bearer oc_sk_test" }]);
		assert.equal(usage.status, "available");
		assert.equal(usage.available, true);
		assert.equal(usage.source, "usage_api");
		assert.equal(usage.quotaSource, "usage api");
		assert.equal(usage.rolling?.usedPercent, 30);
		assert.equal(usage.weekly?.usedPercent, 20);
		assert.equal(usage.monthly?.usedPercent, 50);
	});

	it("marks rate_limited when API reports status rate-limited even below 100%", async () => {
		globalThis.fetch = async () => Response.json({
			usage: {
				rolling: { status: "rate-limited", percent: 99, resetsAt: "2026-11-21T15:00:00.000Z" },
			},
		});

		const usage = await checkOpenCodeGoUsage({ apiKey: "oc_sk_test", baseUrl: "https://opencode.ai/zen/go/v1" });
		assert.equal(usage.status, "rate_limited");
		assert.equal(usage.available, false);
		assert.equal(usage.rolling?.usedPercent, 99);
	});

	it("reports API errors directly without falling back to a model probe", async () => {
		for (const status of [401, 403, 500]) {
			const urls: string[] = [];
			globalThis.fetch = async (url) => {
				urls.push(String(url));
				return Response.json(
					{ type: "error", error: { type: "EntitlementError", message: "OpenCode Go subscription required." } },
					{ status },
				);
			};

			const usage = await checkOpenCodeGoUsage({ apiKey: "oc_sk_test", baseUrl: "https://opencode.ai/zen/go/v1" });
			assert.deepEqual(urls, [OPENCODE_GO_USAGE_URL]);
			assert.equal(usage.status, "error");
			assert.equal(usage.source, "usage_api");
			assert.match(usage.error ?? "", new RegExp(`${status}|subscription required`, "i"));
		}
	});

	it("refuses to send a custom-origin key to the official usage API", async () => {
		const urls: string[] = [];
		globalThis.fetch = async (url) => {
			urls.push(String(url));
			return Response.json({ usage: { rolling: { status: "ok", percent: 1 } } });
		};

		const usage = await checkOpenCodeGoUsage({ apiKey: "custom-key", baseUrl: "https://proxy.example.com/v1" });
		assert.equal(urls.includes(OPENCODE_GO_USAGE_URL), false);
		assert.equal(usage.status, "error");
		assert.match(usage.error ?? "", /origin|proxy\.example\.com/i);
	});
});

// ───────── parseKimiUsagePayload ─────────

describe("parseKimiUsagePayload", () => {
	const basePayload = {
		usage: { limit: "100", used: "32", remaining: "68", resetTime: "2026-07-25T15:50:46.822466Z" },
		limits: [
			{
				window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
				detail: { limit: "100", used: "8", remaining: "92", resetTime: "2026-07-23T20:50:46.822466Z" },
			},
		],
	};

	it("maps top-level usage to weekly and 300-minute window to rolling", () => {
		const result = parseKimiUsagePayload(basePayload);
		assert.ok(result);
		assert.equal(result.weekly?.usedPercent, 32);
		assert.equal(result.weekly?.remainingPercent, 68);
		assert.equal(result.rolling?.usedPercent, 8);
		assert.equal(result.rolling?.remainingPercent, 92);
	});

	it("parses ISO reset times into unix seconds", () => {
		const result = parseKimiUsagePayload(basePayload);
		assert.ok(result);
		assert.equal(result.weekly?.resetAt, Math.round(Date.parse("2026-07-25T15:50:46.822466Z") / 1000));
		assert.equal(result.rolling?.resetAt, Math.round(Date.parse("2026-07-23T20:50:46.822466Z") / 1000));
	});

	it("accepts numeric values as well as strings", () => {
		const result = parseKimiUsagePayload({
			usage: { limit: 200, used: 50, remaining: 150, resetTime: "2026-07-25T00:00:00Z" },
		});
		assert.equal(result?.weekly?.usedPercent, 25);
	});

	it("classifies sub-windows by duration", () => {
		const result = parseKimiUsagePayload({
			limits: [
				{ window: { duration: 5, timeUnit: "TIME_UNIT_HOUR" }, detail: { limit: "10", used: "1", remaining: "9", resetTime: "2026-07-23T20:00:00Z" } },
				{ window: { duration: 7, timeUnit: "TIME_UNIT_DAY" }, detail: { limit: "10", used: "5", remaining: "5", resetTime: "2026-07-30T00:00:00Z" } },
				{ window: { duration: 1, timeUnit: "TIME_UNIT_MONTH" }, detail: { limit: "10", used: "9", remaining: "1", resetTime: "2026-08-22T00:00:00Z" } },
			],
		});
		assert.equal(result?.rolling?.usedPercent, 10);
		assert.equal(result?.weekly?.usedPercent, 50);
		assert.equal(result?.monthly?.usedPercent, 90);
	});

	it("derives remainingPercent from usedPercent when remaining is missing", () => {
		const result = parseKimiUsagePayload({
			usage: { limit: "100", used: "40", resetTime: "2026-07-25T00:00:00Z" },
		});
		assert.equal(result?.weekly?.remainingPercent, 60);
	});

	it("returns undefined for unusable payloads", () => {
		assert.equal(parseKimiUsagePayload(undefined), undefined);
		assert.equal(parseKimiUsagePayload(null), undefined);
		assert.equal(parseKimiUsagePayload({}), undefined);
		assert.equal(parseKimiUsagePayload({ usage: { limit: "abc", used: "def" } }), undefined);
	});
});

import type {
	BoundProviderAuth,
	GoCheckModel,
	OpenCodeGoUsage,
	PassiveUsageUpdate,
	SelectedModel,
	SubscriptionQuotaWindow,
	UsageApiWindows,
	UsageContext,
} from "./types.ts";
import { OPENCODE_GO_PROVIDER, OPENCODE_GO_USAGE_URL } from "./config.ts";
import { clampPercent } from "./format.ts";
import { parseResetAtSeconds, resetAfterFromAt } from "./headers.ts";
import { jsonNumber, jsonObject } from "./json.ts";
import {
	checkSubscriptionProviderUsage,
	checkSubscriptionUsageApi,
	getSubscriptionAuth,
	parseQuotaWindow,
	parseSubscriptionUsageHeaders,
	QUOTA_WINDOW_KINDS,
	type QuotaWindowKind,
	type SubscriptionProviderConfig,
} from "./subscription-probe.ts";

// ───────── Constants ─────────

const PREFERRED_GO_PROBE_MODEL = "qwen3.5-plus";

const DOCUMENTED_GO_MODELS: GoCheckModel[] = [
	{ id: PREFERRED_GO_PROBE_MODEL, api: "openai-completions", endpoint: "https://opencode.ai/zen/go/v1/chat/completions", costRank: 1 },
	{ id: "minimax-m2.5", api: "anthropic-messages", endpoint: "https://opencode.ai/zen/go/v1/messages", costRank: 2 },
	{ id: "minimax-m2.7", api: "anthropic-messages", endpoint: "https://opencode.ai/zen/go/v1/messages", costRank: 3 },
	{ id: "qwen3.6-plus", api: "openai-completions", endpoint: "https://opencode.ai/zen/go/v1/chat/completions", costRank: 4 },
	{ id: "mimo-v2-omni", api: "openai-completions", endpoint: "https://opencode.ai/zen/go/v1/chat/completions", costRank: 5 },
	{ id: "kimi-k2.5", api: "openai-completions", endpoint: "https://opencode.ai/zen/go/v1/chat/completions", costRank: 6 },
	{ id: "glm-5", api: "openai-completions", endpoint: "https://opencode.ai/zen/go/v1/chat/completions", costRank: 7 },
	{ id: "kimi-k2.6", api: "openai-completions", endpoint: "https://opencode.ai/zen/go/v1/chat/completions", costRank: 8 },
	{ id: "mimo-v2-pro", api: "openai-completions", endpoint: "https://opencode.ai/zen/go/v1/chat/completions", costRank: 9 },
	{ id: "glm-5.1", api: "openai-completions", endpoint: "https://opencode.ai/zen/go/v1/chat/completions", costRank: 10 },
];

// ───────── Usage API Parsing ─────────

function parseOpenCodeGoUsageApiWindow(value: unknown): SubscriptionQuotaWindow | undefined {
	const entry = jsonObject(value);
	if (!entry) return undefined;

	const percent = jsonNumber(entry.percent);
	if (percent === undefined) return undefined;

	const usedPercent = clampPercent(percent);
	const resetAt = parseResetAtSeconds(typeof entry.resetsAt === "string" ? entry.resetsAt : undefined);
	return {
		usedPercent,
		remainingPercent: clampPercent(100 - usedPercent),
		resetAt: resetAt > 0 ? resetAt : undefined,
		resetAfterSeconds: resetAfterFromAt(resetAt),
	};
}

/** True when any window in OpenCode Go's usage payload reports `status: "rate-limited"`. */
export function isOpenCodeGoUsageRateLimited(payload: unknown): boolean {
	const usage = jsonObject(jsonObject(payload)?.usage);
	if (!usage) return false;
	return QUOTA_WINDOW_KINDS.some((kind) => jsonObject(usage[kind])?.status === "rate-limited");
}

/**
 * Parse OpenCode Go's `GET /inference/go/v1/usage` payload into generic quota windows.
 *
 * Shape:
 *   usage.rolling | usage.weekly | usage.monthly:
 *     { status: "ok" | "rate-limited", percent: number, resetsAt?: string }
 */
export function parseOpenCodeGoUsagePayload(payload: unknown): UsageApiWindows | undefined {
	const usage = jsonObject(jsonObject(payload)?.usage);
	if (!usage) return undefined;

	const out: UsageApiWindows = {};
	for (const kind of QUOTA_WINDOW_KINDS) {
		const window = parseOpenCodeGoUsageApiWindow(usage[kind]);
		if (window) out[kind] = window;
	}

	return out.rolling || out.weekly || out.monthly ? out : undefined;
}

const OPENCODE_GO_PROVIDER_CONFIG: SubscriptionProviderConfig = {
	provider: OPENCODE_GO_PROVIDER,
	label: "OpenCode Go",
	shortLabel: "Go",
	authProviderIds: [OPENCODE_GO_PROVIDER, "opencode"],
	envKeys: ["OPENCODE_API_KEY"],
	supportedApis: ["openai-completions", "anthropic-messages"],
	preferredModelIds: [PREFERRED_GO_PROBE_MODEL],
	documentedModels: DOCUMENTED_GO_MODELS,
	quotaHeaderPrefixes: ["opencode-go", "opencode"],
	usageApi: {
		url: OPENCODE_GO_USAGE_URL,
		parse: parseOpenCodeGoUsagePayload,
		rateLimited: isOpenCodeGoUsageRateLimited,
	},
};

const GO_QUOTA_HEADER_PREFIXES = OPENCODE_GO_PROVIDER_CONFIG.quotaHeaderPrefixes!;

// ───────── Auth Helpers ─────────

export function getOpenCodeAuth(ctx: Pick<UsageContext, "modelRegistry">): Promise<BoundProviderAuth | undefined> {
	return getSubscriptionAuth(ctx, OPENCODE_GO_PROVIDER_CONFIG);
}

/** @deprecated Use getOpenCodeAuth() so the key remains bound to its origin. */
export async function getOpenCodeApiKey(ctx: Pick<UsageContext, "modelRegistry">): Promise<string | undefined> {
	return (await getOpenCodeAuth(ctx))?.apiKey;
}

// ───────── Passive Header Parsing ─────────

/** True when every quota window has a displayable usage percentage. */
export function hasCompleteGoQuotaData(
	usage: Pick<OpenCodeGoUsage, QuotaWindowKind> | undefined,
): boolean {
	return QUOTA_WINDOW_KINDS.every((window) => usage?.[window]?.usedPercent !== undefined);
}

export function getOpenCodeGoQuotaHeaderWindows(headers: Record<string, string>): QuotaWindowKind[] {
	return QUOTA_WINDOW_KINDS.filter((window) =>
		parseQuotaWindow(headers, GO_QUOTA_HEADER_PREFIXES, window).hasHeaders,
	);
}

export function hasOpenCodeGoQuotaHeaders(headers: Record<string, string>): boolean {
	return getOpenCodeGoQuotaHeaderWindows(headers).length > 0;
}

/** Keep an exhausted refresh limited when its quota survives a concurrent merge. */
export function reconcileOpenCodeGoRefresh(
	result: OpenCodeGoUsage,
	merged: OpenCodeGoUsage,
): OpenCodeGoUsage {
	const quotaExhausted = result.status === "rate_limited"
		&& [merged.rolling, merged.weekly, merged.monthly]
			.some((window) => window?.usedPercent !== undefined && window.usedPercent >= 100);
	return merged.status === "available" && quotaExhausted
		? { ...merged, available: false, status: "rate_limited" }
		: merged;
}

export function parseOpenCodeGoUsageHeaders(
	headers: Record<string, string>,
	status: number,
	modelId?: string,
	previous?: OpenCodeGoUsage,
): PassiveUsageUpdate<OpenCodeGoUsage> | undefined {
	return parseSubscriptionUsageHeaders(OPENCODE_GO_PROVIDER_CONFIG, headers, status, modelId, previous);
}

// ───────── Public API ─────────

/** Provider identity fields for usages built outside the shared subscription checks. */
function goIdentity(): Pick<OpenCodeGoUsage, "provider" | "label" | "shortLabel"> {
	const { provider, label, shortLabel } = OPENCODE_GO_PROVIDER_CONFIG;
	return { provider, label, shortLabel };
}

export async function checkOpenCodeGoUsage(
	ctx: Pick<UsageContext, "modelRegistry">,
	auth: BoundProviderAuth | undefined,
	signal?: AbortSignal,
	preferredModel?: SelectedModel,
): Promise<OpenCodeGoUsage> {
	if (!auth) {
		return { ...goIdentity(), available: false, status: "no_key" };
	}

	const apiResult = await checkSubscriptionUsageApi(OPENCODE_GO_PROVIDER_CONFIG, auth, signal);
	if (apiResult.success) return apiResult.usage;

	// Never fall back to a model probe after cancellation or explicit auth/entitlement rejection.
	if (signal?.aborted || apiResult.status === 401 || apiResult.status === 403) {
		return {
			...goIdentity(),
			available: false,
			status: "error",
			source: "usage_api",
			error: apiResult.error,
			errorMessage: apiResult.error,
		};
	}

	const fallback = await checkSubscriptionProviderUsage(
		ctx,
		{ ...OPENCODE_GO_PROVIDER_CONFIG, usageApi: undefined },
		auth,
		signal,
		preferredModel,
	);
	if (fallback.status === "error") {
		const mergedError = `${apiResult.error}; fallback probe: ${fallback.errorMessage ?? fallback.error ?? "failed"}`;
		fallback.errorMessage = mergedError;
		fallback.error = mergedError;
	}
	return fallback;
}

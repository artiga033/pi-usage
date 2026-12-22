import type { ProviderHeaders } from "@earendil-works/pi-ai";
import type {
	AnthropicAuth,
	AnthropicUsage,
	AnthropicUsageWindow,
	GoModelStatus,
	PassiveUsageUpdate,
	UsageContext,
} from "./types.ts";
import {
	ANTHROPIC_PROVIDER,
	ANTHROPIC_USAGE_URL,
} from "./config.ts";
import { resolveBoundProviderAuth } from "./auth.ts";
import { clampPercent, errorText } from "./format.ts";
import { jsonNumber, jsonObject } from "./json.ts";
import {
	bearerToken,
	mergeRequestHeaders,
	hasHeaderPrefix,
	headerValue,
	parseOptionalNumber,
	parseResetAtSeconds,
	parseRetryAfterSeconds,
	resetAfterFromAt,
	retryResetFields,
} from "./headers.ts";
import {
	fetchSameOriginWithTimeout,
	readErrorDetail,
	readResponseJson,
} from "./http.ts";

// ───────── Constants ─────────

const CLAUDE_CODE_VERSION = "2.1.75";
const ANTHROPIC_BASE_URL = "https://api.anthropic.com";
const ANTHROPIC_BETA = "claude-code-20250219,oauth-2025-04-20";

export type AnthropicUsageApiResult =
	| { success: true; usage: AnthropicUsage }
	| { success: false; error: string };

// ───────── Auth Helpers ─────────

function inferAnthropicAuthType(token: string | undefined): AnthropicAuth["type"] {
	return token?.startsWith("sk-ant-oat") ? "oauth" : "api_key";
}

export async function getAnthropicAuth(ctx: Pick<UsageContext, "modelRegistry">): Promise<AnthropicAuth | undefined> {
	const resolved = await resolveBoundProviderAuth(ctx, ANTHROPIC_PROVIDER);
	if (!resolved) return undefined;
	const token = bearerToken(resolved.headers) ?? resolved.apiKey;
	return {
		token,
		headers: resolved.headers,
		type: inferAnthropicAuthType(token),
		source: resolved.source ?? "pi auth",
		baseUrl: resolved.baseUrl,
	};
}

// ───────── Header Parsing ─────────

function parseUnifiedWindow(headers: Record<string, string>, key: "5h" | "7d"): AnthropicUsageWindow | undefined {
	const utilization = parseOptionalNumber(headers, `anthropic-ratelimit-unified-${key}-utilization`);
	if (utilization === undefined) return undefined; // no percent → nothing to display
	const resetAt = parseResetAtSeconds(headerValue(headers, `anthropic-ratelimit-unified-${key}-reset`));
	return {
		// Header utilization is a 0..1 fraction; scale to a percentage.
		utilizationPercent: clampPercent(utilization * 100),
		resetAt: resetAt > 0 ? resetAt : undefined,
		resetAfterSeconds: resetAfterFromAt(resetAt),
		status: headerValue(headers, `anthropic-ratelimit-unified-${key}-status`),
	};
}

export function parseAnthropicUsageHeaders(
	headers: Record<string, string>,
	status: number,
	modelId?: string,
	previous?: AnthropicUsage,
): PassiveUsageUpdate<AnthropicUsage> | undefined {
	const retryAfterSeconds = parseRetryAfterSeconds(headerValue(headers, "retry-after"));
	// Bare 2xx responses still parse for status/model recovery, but carry no
	// quota data and must not count as freshness for deferring refreshes.
	const hasSignal = hasHeaderPrefix(headers, "anthropic-ratelimit-unified-") || status === 429 || status === 402;
	if (!hasSignal && !(status >= 200 && status < 300 && !!modelId)) return undefined;

	const parsedFiveHour = parseUnifiedWindow(headers, "5h");
	const parsedWeekly = parseUnifiedWindow(headers, "7d");
	const fiveHour = parsedFiveHour ?? previous?.fiveHour;
	const weekly = parsedWeekly ?? previous?.weekly;
	const overall = headerValue(headers, "anthropic-ratelimit-unified-status");
	const rejected = status === 429 || overall === "rejected"
		|| parsedFiveHour?.status === "rejected"
		|| parsedWeekly?.status === "rejected";

	const inferredStatus: GoModelStatus = rejected ? "rate_limited" : status >= 400 ? "error" : "available";
	const available = inferredStatus === "available";
	const rateLimited = inferredStatus === "rate_limited";

	const usage: AnthropicUsage = {
		available,
		status: inferredStatus,
		authType: previous?.authType,
		source: "headers",
		fiveHour,
		weekly,
		workingModel: available ? modelId ?? previous?.workingModel : previous?.workingModel,
		rateLimitedModel: rateLimited ? modelId ?? previous?.rateLimitedModel : previous?.rateLimitedModel,
		...retryResetFields(rateLimited, retryAfterSeconds, previous),
		errorMessage: rateLimited
			? retryAfterSeconds > 0 ? `Rate limited; retry after ${retryAfterSeconds}s` : "Rate limited"
			: inferredStatus === "error"
				? `HTTP ${status}`
				: undefined,
	};
	return { usage, hasSignal };
}

// ───────── Usage Endpoint (Claude Pro/Max OAuth) ─────────

function windowFromApi(value: unknown): AnthropicUsageWindow | undefined {
	const window = jsonObject(value);
	if (!window) return undefined;
	const utilization = jsonNumber(window.utilization);
	if (utilization === undefined) return undefined;
	const resetAt = parseResetAtSeconds(typeof window.resets_at === "string" ? window.resets_at : undefined);
	return {
		utilizationPercent: clampPercent(utilization),
		resetAt: resetAt > 0 ? resetAt : undefined,
		resetAfterSeconds: resetAfterFromAt(resetAt),
	};
}

function anthropicOAuthHeaders(token: string): Record<string, string> {
	return {
		"Authorization": `Bearer ${token}`,
		"anthropic-beta": ANTHROPIC_BETA,
		"user-agent": `claude-cli/${CLAUDE_CODE_VERSION}`,
		"x-app": "cli",
	};
}

export async function checkAnthropicUsageFromUsageApi(
	token: string,
	signal?: AbortSignal,
	credentialBaseUrl = ANTHROPIC_BASE_URL,
	providerHeaders?: ProviderHeaders,
): Promise<AnthropicUsageApiResult> {
	try {
		const response = await fetchSameOriginWithTimeout(ANTHROPIC_USAGE_URL, credentialBaseUrl, {
			headers: mergeRequestHeaders({
				...anthropicOAuthHeaders(token),
				"anthropic-version": "2023-06-01",
				"anthropic-dangerous-direct-browser-access": "true",
				"Accept": "application/json",
			}, providerHeaders),
		}, signal);

		if (!response.ok) {
			return { success: false, error: `Anthropic usage API: ${await readErrorDetail(response, signal)}` };
		}

		const data = jsonObject(await readResponseJson(response, signal));
		const fiveHour = windowFromApi(data?.five_hour);
		const weekly = windowFromApi(data?.seven_day);
		if (!fiveHour && !weekly) {
			return { success: false, error: "Anthropic usage API: no usage windows" };
		}

		const rateLimited = (fiveHour?.utilizationPercent ?? 0) >= 100 || (weekly?.utilizationPercent ?? 0) >= 100;
		return {
			success: true,
			usage: {
				available: !rateLimited,
				status: rateLimited ? "rate_limited" : "available",
				authType: "oauth",
				source: "usage_api",
				fiveHour,
				weekly,
			},
		};
	} catch (e: unknown) {
		return { success: false, error: errorText(e) };
	}
}

// ───────── Public API ─────────

export async function checkAnthropicUsage(
	auth: AnthropicAuth | undefined,
	signal?: AbortSignal,
): Promise<AnthropicUsage | undefined | null> {
	if (!auth) return undefined;
	// Plain API keys have no subscription usage endpoint; passive rate-limit
	// response headers are the only source for them.
	if (auth.type !== "oauth" || !auth.token) return null;

	const usageApiResult = await checkAnthropicUsageFromUsageApi(auth.token, signal, auth.baseUrl, auth.headers);
	if (usageApiResult.success) return usageApiResult.usage;
	return {
		available: false,
		status: "error",
		authType: "oauth",
		source: "usage_api",
		error: usageApiResult.error,
		errorMessage: usageApiResult.error,
	};
}

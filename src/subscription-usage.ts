import type {
	BoundProviderAuth,
	GoModelStatus,
	PassiveUsageUpdate,
	SubscriptionUsage,
	SubscriptionQuotaWindow,
	UsageContext,
	UsageApiWindows,
} from "./types.ts";
import { resolveBoundProviderAuth } from "./auth.ts";
import { clampPercent, errorText } from "./format.ts";
import { fetchSameOriginWithTimeout, piUsageUserAgent, readErrorDetail, readResponseJson } from "./http.ts";
import {
	mergeRequestHeaders,
	hasHeaderPrefix,
	headerValue,
	parseOptionalNumber,
	parseResetAtSeconds,
	parseRetryAfterSeconds,
	retryResetFields,
} from "./headers.ts";

export function isGoModelStatus(value: string | undefined): value is GoModelStatus {
	return value === "available" || value === "rate_limited" || value === "credits_error" || value === "error" || value === "no_key";
}

// ───────── Types ─────────

export interface SubscriptionUsageApiConfig {
	/** Dedicated read-only quota endpoint (GET); no model request is ever made. */
	url: string;
	/** Maps the endpoint's payload to generic quota windows; undefined = unusable payload. */
	parse: (payload: unknown) => UsageApiWindows | undefined;
	/** Optional plan/tier label extracted from the same payload. */
	plan?: (payload: unknown) => string | undefined;
	/** Optional explicit rate-limited flag extracted from the same payload. */
	rateLimited?: (payload: unknown) => boolean;
	/** Authorization format for this endpoint; defaults to Bearer. */
	authHeader?: "bearer" | "raw";
}

export interface SubscriptionProviderConfig {
	provider: string;
	label: string;
	shortLabel: string;
	authProviderIds?: string[];
	envKeys?: string[];
	quotaHeaderPrefixes?: string[];
	usageApi?: SubscriptionUsageApiConfig;
}

// ───────── Auth Helpers ─────────

export async function getSubscriptionAuth(
	ctx: Pick<UsageContext, "modelRegistry">,
	config: SubscriptionProviderConfig,
): Promise<BoundProviderAuth | undefined> {
	for (const provider of config.authProviderIds ?? [config.provider]) {
		const resolved = await resolveBoundProviderAuth(ctx, provider);
		if (resolved) return provider === config.provider ? resolved : { ...resolved, fallbackProvider: provider };
	}
	return undefined;
}

/** @deprecated Use getSubscriptionAuth() so the key remains bound to its origin. */
export async function getSubscriptionApiKey(
	ctx: Pick<UsageContext, "modelRegistry">,
	config: SubscriptionProviderConfig,
): Promise<string | undefined> {
	return (await getSubscriptionAuth(ctx, config))?.apiKey;
}

// ───────── Header Parsing ─────────

export const QUOTA_WINDOW_KINDS = ["rolling", "weekly", "monthly"] as const;
export type QuotaWindowKind = (typeof QUOTA_WINDOW_KINDS)[number];

/**
 * Parse one passive quota window from x-<prefix>[-quota]-<window>-<metric>
 * response headers.
 */
export function parseQuotaWindow(
	headers: Record<string, string>,
	prefixes: string[],
	window: QuotaWindowKind,
): { window?: SubscriptionQuotaWindow; hasHeaders: boolean } {
	const names = (metric: string) => prefixes.flatMap((prefix) => [
		`x-${prefix}-${window}-${metric}`,
		`x-${prefix}-quota-${window}-${metric}`,
	]);
	const used = parseOptionalNumber(headers, ...names("used-percent"));
	const remaining = parseOptionalNumber(headers, ...names("remaining-percent"));
	const resetAfter = parseOptionalNumber(headers, ...names("reset-after-seconds"), ...names("reset-after"));
	const resetAtValue = names("reset-at").map((name) => headerValue(headers, name)).find((value) => value !== undefined);
	const resetAt = parseResetAtSeconds(resetAtValue);
	const hasHeaders = used !== undefined || remaining !== undefined || resetAfter !== undefined || resetAt > 0;
	if (!hasHeaders) return { hasHeaders: false };

	return {
		hasHeaders: true,
		window: {
			usedPercent: used !== undefined ? clampPercent(used) : undefined,
			remainingPercent: remaining !== undefined
				? clampPercent(remaining)
				: used !== undefined
					? clampPercent(100 - used)
					: undefined,
			resetAfterSeconds: resetAfter !== undefined ? Math.max(0, Math.round(resetAfter)) : undefined,
			resetAt: resetAt > 0 ? resetAt : undefined,
		},
	};
}

function firstPrefixedHeader(headers: Record<string, string>, prefixes: string[], suffix: string): string | undefined {
	for (const prefix of prefixes) {
		const value = headerValue(headers, `x-${prefix}-${suffix}`);
		if (value !== undefined) return value;
	}
	return undefined;
}

export function parseSubscriptionUsageHeaders(
	config: SubscriptionProviderConfig,
	headers: Record<string, string>,
	status: number,
	modelId?: string,
	previous?: SubscriptionUsage,
): PassiveUsageUpdate<SubscriptionUsage> | undefined {
	const prefixes = config.quotaHeaderPrefixes ?? [config.provider];
	const hasProviderHeaders = prefixes.some((prefix) => hasHeaderPrefix(headers, `x-${prefix}-`));
	const statusHeader = firstPrefixedHeader(headers, prefixes, "status");
	const headerStatus = isGoModelStatus(statusHeader) ? statusHeader : undefined;
	const responseModel = firstPrefixedHeader(headers, prefixes, "model") ?? modelId;
	const retryAfterSeconds = parseRetryAfterSeconds(headerValue(headers, "retry-after"));
	const rolling = parseQuotaWindow(headers, prefixes, "rolling");
	const weekly = parseQuotaWindow(headers, prefixes, "weekly");
	const monthly = parseQuotaWindow(headers, prefixes, "monthly");
	const hasQuotaHeaders = rolling.hasHeaders || weekly.hasHeaders || monthly.hasHeaders;
	// Bare 2xx responses allow status/model recovery, but only provider/quota
	// signals and limit errors count as freshness for deferring auto refreshes.
	const hasSignal = hasProviderHeaders || hasQuotaHeaders || status === 429 || status === 402;
	if (!hasSignal && !(status >= 200 && status < 300 && !!responseModel)) return undefined;

	const inferredStatus: GoModelStatus = headerStatus
		?? (status === 429
			? "rate_limited"
			: status === 402
				? "credits_error"
				: status >= 400
					? "error"
					: "available");
	const available = inferredStatus === "available";
	const limited = inferredStatus === "rate_limited" || inferredStatus === "credits_error";

	return {
		hasSignal,
		usage: {
			provider: config.provider,
			label: config.label,
			shortLabel: config.shortLabel,
			available,
			status: inferredStatus,
			workingModel: available ? responseModel ?? previous?.workingModel : previous?.workingModel,
			rateLimitedModel: limited ? responseModel ?? previous?.rateLimitedModel : previous?.rateLimitedModel,
			quotaSource: hasQuotaHeaders ? "response headers" : previous?.quotaSource,
			plan: previous?.plan,
			rolling: rolling.window ?? previous?.rolling,
			weekly: weekly.window ?? previous?.weekly,
			monthly: monthly.window ?? previous?.monthly,
			...retryResetFields(limited, retryAfterSeconds, previous),
			source: "headers",
			errorMessage: limited
				? retryAfterSeconds > 0
					? `Rate limited; retry after ${retryAfterSeconds}s`
					: inferredStatus === "credits_error" ? "Quota exhausted" : "Rate limited"
				: inferredStatus === "error"
					? `HTTP ${status}`
					: undefined,
		},
	};
}

// ───────── Usage Endpoint ─────────

export type SubscriptionUsageApiResult =
	| { success: true; usage: SubscriptionUsage }
	| { success: false; error: string; status?: number };

/**
 * Read a provider's dedicated quota endpoint (no model request, no usage billing).
 * Returns quota windows mapped by the provider-specific parser.
 */
export async function checkSubscriptionUsageApi(
	config: SubscriptionProviderConfig,
	auth: BoundProviderAuth,
	signal?: AbortSignal,
): Promise<SubscriptionUsageApiResult> {
	if (!config.usageApi) return { success: false, error: "no usage endpoint configured" };
	try {
		const response = await fetchSameOriginWithTimeout(config.usageApi.url, auth.baseUrl, {
			headers: mergeRequestHeaders({
				...(auth.apiKey && {
					Authorization: config.usageApi.authHeader === "raw" ? auth.apiKey : `Bearer ${auth.apiKey}`,
				}),
				"Accept": "application/json",
				"User-Agent": piUsageUserAgent(),
			}, auth.headers),
		}, signal);

		if (!response.ok) {
			return { success: false, status: response.status, error: `${config.label} usage API: ${await readErrorDetail(response, signal)}` };
		}
		if (!response.body) {
			return { success: false, error: `${config.label} usage API: empty response` };
		}

		const payload = await readResponseJson(response, signal);
		const windows = config.usageApi.parse(payload);
		if (!windows) {
			return { success: false, error: `${config.label} usage API: no usage windows` };
		}

		const exhausted = Boolean(config.usageApi.rateLimited?.(payload))
			|| [windows.rolling, windows.weekly, windows.monthly]
				.some((window) => (window?.usedPercent ?? 0) >= 100 || (window?.remainingPercent ?? 100) <= 0);
		const plan = config.usageApi.plan?.(payload);
		return {
			success: true,
			usage: {
				provider: config.provider,
				label: config.label,
				shortLabel: config.shortLabel,
				available: !exhausted,
				status: exhausted ? "rate_limited" : "available",
				quotaSource: "usage api",
				...(plan !== undefined && { plan }),
				rolling: windows.rolling,
				weekly: windows.weekly,
				monthly: windows.monthly,
				source: "usage_api",
			},
		};
	} catch (e: unknown) {
		return { success: false, error: errorText(e) };
	}
}

export async function checkSubscriptionProviderUsage(
	config: SubscriptionProviderConfig,
	auth: BoundProviderAuth | undefined,
	signal?: AbortSignal,
): Promise<SubscriptionUsage | undefined | null> {
	if (!auth) return undefined;
	// Without a read-only usage endpoint, passive response headers are the only source.
	if (!config.usageApi) return null;

	const apiResult = await checkSubscriptionUsageApi(config, auth, signal);
	if (apiResult.success) return apiResult.usage;
	return {
		provider: config.provider,
		label: config.label,
		shortLabel: config.shortLabel,
		available: false,
		status: "error",
		source: "usage_api",
		error: apiResult.error,
		errorMessage: apiResult.error,
	};
}

import type {
	CopilotAuth,
	CopilotOAuthCredential,
	CopilotRateLimitWindow,
	CopilotUsage,
	CopilotUsageWindowKey,
	GoModelStatus,
	PassiveUsageUpdate,
	UsageContext,
} from "./types.ts";
import { COPILOT_USAGE_URL, GITHUB_COPILOT_PROVIDER } from "./config.ts";
import { readStoredCredential, resolveProviderAuth, resolveProviderBaseUrl } from "./auth.ts";
import { clampPercent, errorText } from "./format.ts";
import { jsonNumber, jsonObject } from "./json.ts";
import {
	fetchSameOriginWithTimeout,
	piUsageUserAgent,
	readErrorDetail,
	readResponseJson,
} from "./http.ts";
import {
	bearerToken,
	hasHeaderPrefix,
	headerValue,
	parseOptionalNumber,
	parseResetAtSeconds,
	parseRetryAfterSeconds,
	resetAfterFromAt,
	retryResetFields,
} from "./headers.ts";

// ───────── Constants ─────────

const COPILOT_API_BASE_URL = "https://api.individual.githubcopilot.com";

// ───────── Auth Helpers ─────────

export function normalizeCopilotDomain(input: string | undefined): string | undefined {
	const trimmed = input?.trim();
	if (!trimmed) return undefined;
	try {
		const url = trimmed.includes("://") ? new URL(trimmed) : new URL(`https://${trimmed}`);
		return url.hostname || undefined;
	} catch {
		return undefined;
	}
}

function baseUrlFromToken(token: string | undefined): string | undefined {
	const match = token?.match(/proxy-ep=([^;]+)/);
	if (!match) return undefined;
	const apiHost = match[1].replace(/^proxy\./, "api.");
	return `https://${apiHost}`;
}

export function getCopilotBaseUrl(token: string, enterpriseDomain?: string): string {
	return baseUrlFromToken(token)
		?? (enterpriseDomain ? `https://copilot-api.${enterpriseDomain}` : COPILOT_API_BASE_URL);
}

export async function getCopilotAuth(ctx: Pick<UsageContext, "modelRegistry">): Promise<CopilotAuth | undefined> {
	const [credential, resolved] = await Promise.all([
		readStoredCredential(GITHUB_COPILOT_PROVIDER),
		resolveProviderAuth(ctx, GITHUB_COPILOT_PROVIDER),
	]);
	if (!resolved) return undefined;
	const oauth = credential as CopilotOAuthCredential | undefined;
	const enterpriseDomain = normalizeCopilotDomain(oauth?.enterpriseUrl);
	const token = bearerToken(resolved.headers) ?? resolved.apiKey;
	const tokenBaseUrl = baseUrlFromToken(token)
		?? (enterpriseDomain ? `https://copilot-api.${enterpriseDomain}` : undefined);
	const baseUrl = resolveProviderBaseUrl(
		ctx,
		GITHUB_COPILOT_PROVIDER,
		resolved.baseUrl ?? tokenBaseUrl,
	);
	if (!baseUrl) return undefined;
	const oauthToken = oauth?.type === "oauth" && typeof oauth.refresh === "string"
		? oauth.refresh.trim() || undefined
		: undefined;
	return {
		token,
		oauthToken,
		headers: resolved.headers,
		source: resolved.source ?? "pi auth",
		baseUrl,
		enterpriseDomain,
	};
}

// ───────── Header Parsing ─────────

function parseCopilotWindowFromPrefix(
	headers: Record<string, string>,
	prefix: string,
	resource?: string,
): CopilotRateLimitWindow | undefined {
	const limit = parseOptionalNumber(headers, `${prefix}-limit`);
	const remaining = parseOptionalNumber(headers, `${prefix}-remaining`);
	const used = parseOptionalNumber(headers, `${prefix}-used`);
	const usedPercentHeader = parseOptionalNumber(headers, `${prefix}-used-percent`, `${prefix}-usage-percent`);
	const remainingPercentHeader = parseOptionalNumber(headers, `${prefix}-remaining-percent`);
	const resetAfterSeconds = parseOptionalNumber(headers, `${prefix}-reset-after-seconds`, `${prefix}-reset-after`);
	const resetAt = parseResetAtSeconds(headerValue(headers, `${prefix}-reset-at`) ?? headerValue(headers, `${prefix}-reset`));

	if (
		limit === undefined && remaining === undefined && used === undefined &&
		usedPercentHeader === undefined && remainingPercentHeader === undefined &&
		resetAfterSeconds === undefined && resetAt <= 0
	) return undefined;

	const derivedUsed = used ?? (limit !== undefined && remaining !== undefined ? limit - remaining : undefined);
	const usedPercent = usedPercentHeader !== undefined
		? clampPercent(usedPercentHeader)
		: limit !== undefined && limit > 0 && derivedUsed !== undefined
			? clampPercent((derivedUsed / limit) * 100)
			: undefined;
	const remainingPercent = remainingPercentHeader !== undefined
		? clampPercent(remainingPercentHeader)
		: limit !== undefined && limit > 0 && remaining !== undefined
			? clampPercent((remaining / limit) * 100)
			: usedPercent !== undefined
				? clampPercent(100 - usedPercent)
				: undefined;

	return {
		limit,
		remaining,
		used: derivedUsed,
		usedPercent,
		remainingPercent,
		resetAfterSeconds: resetAfterSeconds !== undefined ? Math.max(0, Math.round(resetAfterSeconds)) : resetAfterFromAt(resetAt),
		resetAt: resetAt > 0 ? resetAt : undefined,
		resource,
	};
}

function applyWindow(
	usage: CopilotUsage,
	key: CopilotUsageWindowKey,
	window: CopilotRateLimitWindow | undefined,
	previous?: CopilotUsage,
): void {
	const value = window ?? previous?.[key];
	if (!value) return;
	usage[key] = value;
}

export function parseCopilotUsageHeaders(
	headers: Record<string, string>,
	status: number,
	modelId?: string,
	previous?: CopilotUsage,
): PassiveUsageUpdate<CopilotUsage> | undefined {
	const retryAfterSeconds = parseRetryAfterSeconds(headerValue(headers, "retry-after"));
	// Bare 2xx responses still parse for status/model recovery, but carry no
	// quota data and must not count as freshness for deferring refreshes.
	const hasSignal = hasHeaderPrefix(headers, "x-ratelimit-") || hasHeaderPrefix(headers, "x-copilot-")
		|| status === 429 || status === 402;
	if (!hasSignal && !(status >= 200 && status < 300 && !!modelId)) return undefined;

	const inferredStatus: GoModelStatus = status === 429
		? "rate_limited"
		: status === 402
			? "credits_error"
			: status >= 400
				? "error"
				: "available";
	const available = inferredStatus === "available";
	const rateLimited = inferredStatus === "rate_limited" || inferredStatus === "credits_error";

	const usage: CopilotUsage = {
		available,
		status: inferredStatus,
		workingModel: available ? modelId ?? previous?.workingModel : previous?.workingModel,
		rateLimitedModel: rateLimited ? modelId ?? previous?.rateLimitedModel : previous?.rateLimitedModel,
		source: "headers",
		...retryResetFields(rateLimited, retryAfterSeconds, previous),
		errorMessage: rateLimited
			? retryAfterSeconds > 0
				? `Rate limited; retry after ${retryAfterSeconds}s`
				: inferredStatus === "credits_error" ? "Quota exhausted" : "Rate limited"
			: inferredStatus === "error"
				? `HTTP ${status}`
				: undefined,
	};

	const resource = headerValue(headers, "x-ratelimit-resource");
	applyWindow(usage, "requests", parseCopilotWindowFromPrefix(headers, "x-ratelimit", resource), previous);
	applyWindow(usage, "premiumRequests", parseCopilotWindowFromPrefix(headers, "x-copilot-premium-requests", "premium"), previous);

	return { usage, hasSignal };
}

// ───────── Usage Endpoint ─────────

export function getCopilotUsageUrl(enterpriseDomain?: string): string {
	const domain = normalizeCopilotDomain(enterpriseDomain);
	return !domain || domain === "github.com"
		? COPILOT_USAGE_URL
		: `https://api.${domain}/copilot_internal/user`;
}

function parseCopilotQuotaSnapshot(value: unknown, resetAt: number): CopilotRateLimitWindow | undefined {
	const snapshot = jsonObject(value);
	if (!snapshot || snapshot.has_quota === false) return undefined;

	const limit = jsonNumber(snapshot.entitlement);
	const remaining = jsonNumber(snapshot.remaining) ?? jsonNumber(snapshot.quota_remaining);
	const usedRaw = jsonNumber(snapshot.credits_used);
	const used = usedRaw ?? (limit !== undefined && remaining !== undefined ? Math.max(0, limit - remaining) : undefined);
	const remainingPercentRaw = jsonNumber(snapshot.percent_remaining);

	let remainingPercent: number | undefined;
	let usedPercent: number | undefined;
	if (remainingPercentRaw !== undefined) {
		remainingPercent = clampPercent(remainingPercentRaw);
		usedPercent = clampPercent(100 - remainingPercent);
	} else if (limit !== undefined && limit > 0 && remaining !== undefined) {
		remainingPercent = clampPercent((remaining / limit) * 100);
		usedPercent = clampPercent(100 - remainingPercent);
	} else if (limit !== undefined && limit > 0 && used !== undefined) {
		usedPercent = clampPercent((used / limit) * 100);
		remainingPercent = clampPercent(100 - usedPercent);
	} else if (snapshot.unlimited === true) {
		usedPercent = 0;
		remainingPercent = 100;
	}
	if (usedPercent === undefined) return undefined;

	return {
		...(limit !== undefined && limit >= 0 ? { limit } : {}),
		...(remaining !== undefined ? { remaining } : {}),
		...(used !== undefined ? { used } : {}),
		usedPercent,
		remainingPercent,
		...(snapshot.unlimited === true ? { unlimited: true } : {}),
		...(resetAt > 0 ? { resetAt, resetAfterSeconds: resetAfterFromAt(resetAt) } : {}),
		resource: "premium",
	};
}

export function parseCopilotUsagePayload(payload: unknown): CopilotUsage | undefined {
	const data = jsonObject(payload);
	const snapshots = jsonObject(data?.quota_snapshots);
	const premiumSnapshot = jsonObject(snapshots?.premium_interactions);
	if (!premiumSnapshot) return undefined;

	const snapshotReset = jsonNumber(premiumSnapshot.quota_reset_at);
	const resetAt = (snapshotReset !== undefined && snapshotReset > 0
		? parseResetAtSeconds(String(snapshotReset))
		: 0)
		|| parseResetAtSeconds(
			typeof data?.quota_reset_date_utc === "string" ? data.quota_reset_date_utc
				: typeof data?.quota_reset_date === "string" ? data.quota_reset_date
					: undefined,
		);
	const premiumRequests = parseCopilotQuotaSnapshot(premiumSnapshot, resetAt);
	if (!premiumRequests) return undefined;

	const exhausted = (premiumRequests.usedPercent ?? 0) >= 100;
	return {
		available: !exhausted,
		status: exhausted ? "credits_error" : "available",
		source: "usage_api",
		premiumRequests,
		...(exhausted ? { errorMessage: "Quota exhausted" } : {}),
	};
}

export type CopilotUsageApiResult =
	| { success: true; usage: CopilotUsage }
	| { success: false; error: string };

export async function checkCopilotUsageFromUsageApi(
	oauthToken: string,
	signal?: AbortSignal,
	enterpriseDomain?: string,
): Promise<CopilotUsageApiResult> {
	const url = getCopilotUsageUrl(enterpriseDomain);
	try {
		const response = await fetchSameOriginWithTimeout(url, url, {
			headers: {
				"Authorization": `Bearer ${oauthToken}`,
				"Accept": "application/json",
				"User-Agent": piUsageUserAgent(),
			},
		}, signal);

		if (!response.ok) {
			return { success: false, error: `GitHub Copilot usage API: ${await readErrorDetail(response, signal)}` };
		}

		const usage = parseCopilotUsagePayload(await readResponseJson(response, signal));
		if (!usage) {
			return { success: false, error: "GitHub Copilot usage API: no quota windows" };
		}
		return { success: true, usage };
	} catch (e: unknown) {
		return { success: false, error: errorText(e) };
	}
}

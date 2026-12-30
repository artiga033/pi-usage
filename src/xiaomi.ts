import { resolveBoundProviderAuth } from "./auth.ts";
import { runIsolatedTask } from "./concurrent.ts";
import { CHECK_TIMEOUT_MS } from "./config.ts";
import { fetchSameOriginWithTimeout, piUsageUserAgent, readErrorDetail, readResponseJson } from "./http.ts";
import { mergeRequestHeaders } from "./headers.ts";
import { clampPercent, errorText, sanitizeDisplayText } from "./format.ts";
import { jsonNumber, jsonObject } from "./json.ts";
import type { BoundProviderAuth, SubscriptionQuotaWindow, UsageApiWindows, UsageContext, XiaomiBalance, XiaomiUsage } from "./types.ts";

export const XIAOMI_PROVIDER = "xiaomi";
export const XIAOMI_BALANCE_URL = "https://api.xiaomimimo.com/v1/platform/balance";
export const XIAOMI_TOKEN_PLAN_CREDITS_PATH = "/v1/platform/token_plan";

/** Token Plan regions each publish their own base URL and API key. */
export const XIAOMI_TOKEN_PLAN_CREDITS_URLS = {
	ams: `https://token-plan-ams.xiaomimimo.com${XIAOMI_TOKEN_PLAN_CREDITS_PATH}`,
	cn: `https://token-plan-cn.xiaomimimo.com${XIAOMI_TOKEN_PLAN_CREDITS_PATH}`,
	sgp: `https://token-plan-sgp.xiaomimimo.com${XIAOMI_TOKEN_PLAN_CREDITS_PATH}`,
} as const;

export function getXiaomiAuth(ctx: UsageContext): Promise<BoundProviderAuth | undefined> {
	return resolveBoundProviderAuth(ctx, XIAOMI_PROVIDER);
}

function currencyCode(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.trim().toUpperCase();
	return /^[A-Z]{3}$/.test(normalized) ? normalized : undefined;
}

/** Quota counters must be non-negative to keep malformed data from reading as spare quota. */
function quotaCount(value: unknown): number | undefined {
	const parsed = jsonNumber(value);
	return parsed !== undefined && parsed >= 0 ? parsed : undefined;
}

/**
 * Parse Xiaomi MiMo's `GET /v1/platform/balance` payload.
 *
 * `balance_infos` documents exactly one entry and amounts are 2-decimal strings.
 * `total_available` is the headline balance: cash + gift + available credit,
 * with frozen funds already added back.
 */
export function parseXiaomiBalance(payload: unknown): XiaomiBalance | undefined {
	const root = jsonObject(payload);
	if (!root) return undefined;
	for (const value of Array.isArray(root.balance_infos) ? root.balance_infos : []) {
		const info = jsonObject(value);
		const availableBalance = jsonNumber(info?.total_available);
		if (!info || availableBalance === undefined) continue;
		return {
			availableBalance,
			currency: currencyCode(info.currency) ?? "CNY",
			cashBalance: jsonNumber(info.cash_balance),
			giftBalance: jsonNumber(info.gift_balance),
			frozenBalance: jsonNumber(info.frozen_balance),
			creditAvailable: jsonNumber(info.credit_available),
			available: root.is_available === true,
		};
	}
	return undefined;
}

/**
 * Parse the documented `YYYY-MM-DD HH:mm:ss` UTC timestamp into unix seconds.
 *
 * The format carries no offset, so it must not fall through to the local-time
 * parsing of `Date.parse`. Round-tripping rejects rolled-over dates.
 */
export function parseXiaomiUtcTimestamp(value: unknown): number | undefined {
	if (typeof value !== "string") return undefined;
	const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})Z?$/.exec(value.trim());
	if (!match) return undefined;
	const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
	const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
	if (date.getUTCFullYear() !== year
		|| date.getUTCMonth() !== month - 1
		|| date.getUTCDate() !== day
		|| date.getUTCHours() !== hour
		|| date.getUTCMinutes() !== minute
		|| date.getUTCSeconds() !== second) {
		return undefined;
	}
	return Math.round(date.getTime() / 1000);
}

/**
 * Parse Xiaomi MiMo's Token Plan `GET /v1/platform/token_plan` payload.
 *
 * `quota` covers exactly one billing period, so it maps to the generic window
 * matching the period length (the kimi.ts convention: <=1d rolling, <=8d
 * weekly, otherwise monthly). `used_credits` is the documented source of the
 * derived `remaining_credits`, and only a remaining count that fits the total
 * can fill in for it.
 */
export function parseXiaomiCreditsPayload(payload: unknown): UsageApiWindows | undefined {
	const root = jsonObject(payload);
	if (!root) return undefined;
	const quota = jsonObject(root.quota);
	if (!quota) return undefined;
	const total = quotaCount(quota.total_credits);
	const used = quotaCount(quota.used_credits);
	const remaining = quotaCount(quota.remaining_credits);
	if (total === undefined || total <= 0) return undefined;
	const usedCredits = used ?? (remaining !== undefined && remaining <= total ? total - remaining : undefined);
	if (usedCredits === undefined) return undefined;

	const period = jsonObject(root.period);
	const startAt = parseXiaomiUtcTimestamp(period?.start_at);
	const endAt = parseXiaomiUtcTimestamp(period?.end_at);
	const usedPercent = clampPercent(usedCredits / total * 100);
	const window: SubscriptionQuotaWindow = {
		usedPercent,
		remainingPercent: clampPercent(100 - usedPercent),
		limit: total,
		used: usedCredits,
		...(remaining !== undefined ? { remaining: Math.max(0, remaining) } : {}),
		...(endAt !== undefined && { resetAt: endAt }),
	};

	const periodMinutes = startAt !== undefined && endAt !== undefined && endAt > startAt
		? (endAt - startAt) / 60
		: undefined;
	const windows: UsageApiWindows = {};
	if (periodMinutes !== undefined && periodMinutes <= 1440) windows.rolling = window;
	else if (periodMinutes !== undefined && periodMinutes <= 11520) windows.weekly = window;
	else windows.monthly = window;
	return windows;
}

/** Extract the plan identifier from a Token Plan payload. */
export function parseXiaomiPlan(payload: unknown): string | undefined {
	const planCode = jsonObject(payload)?.plan_code;
	if (typeof planCode !== "string") return undefined;
	return sanitizeDisplayText(planCode, 32) || undefined;
}

/** Read Xiaomi MiMo account balance without making a paid model request. */
export async function checkXiaomiUsage(auth: BoundProviderAuth, signal?: AbortSignal): Promise<XiaomiUsage> {
	try {
		// Detach request/body cleanup even if a fetch implementation ignores its abort signal.
		const result = await runIsolatedTask(async (requestSignal) => {
			const response = await fetchSameOriginWithTimeout(XIAOMI_BALANCE_URL, auth.baseUrl, {
				headers: mergeRequestHeaders({
					...(auth.apiKey && { Authorization: `Bearer ${auth.apiKey}` }),
					"Accept": "application/json",
					"User-Agent": piUsageUserAgent(),
				}, auth.headers),
			}, requestSignal);
			if (!response.ok) {
				const detail = await readErrorDetail(response, requestSignal);
				throw new Error(detail === `HTTP ${response.status}` ? detail : `HTTP ${response.status}: ${detail}`);
			}
			return readResponseJson(response, requestSignal);
		}, CHECK_TIMEOUT_MS, signal);
		if (result.status === "rejected") throw result.reason;
		if (result.status !== "fulfilled") {
			throw new Error(result.status === "timed_out" ? "Request timed out" : "Request aborted");
		}
		const balance = parseXiaomiBalance(result.value);
		if (!balance) throw new Error("Invalid balance response");
		return balance;
	} catch (e: unknown) {
		return { error: `Balance unavailable: ${errorText(e)}` };
	}
}

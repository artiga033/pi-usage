import type {
	BoundProviderAuth,
	GoModelStatus,
	MinimaxAccountUsage,
	MinimaxBalance,
	MinimaxTokenPlanUsage,
	MinimaxUsage,
	SelectedModel,
	SubscriptionQuotaWindow,
	UsageApiWindows,
	UsageContext,
} from "./types.ts";
import { resolveBoundProviderAuth } from "./auth.ts";
import { runIsolatedTask } from "./concurrent.ts";
import { CHECK_TIMEOUT_MS } from "./config.ts";
import { clampPercent, errorText, sanitizeDisplayText } from "./format.ts";
import { mergeRequestHeaders } from "./headers.ts";
import {
	fetchSameOriginWithTimeout,
	httpOrigin,
	piUsageUserAgent,
	readErrorDetail,
	readResponseJson,
} from "./http.ts";
import { jsonNumber, jsonObject } from "./json.ts";

export type MinimaxKeyKind = "token-plan" | "account-balance";

export interface MinimaxProviderConfig {
	provider: string;
	label: string;
	shortLabel: string;
	currency: string;
	envKeys: string[];
	usageRoots: string[];
	preferredModelIds: string[];
}

const PREFERRED_MODELS = [
	"MiniMax-M3.1-Flash",
	"MiniMax-M3",
	"MiniMax-M2.7",
	"MiniMax-M2.7-highspeed",
];

export const MINIMAX_PROVIDERS: MinimaxProviderConfig[] = [
	{
		provider: "minimax",
		label: "MiniMax",
		shortLabel: "MiniMax",
		currency: "USD",
		envKeys: ["MINIMAX_API_KEY"],
		usageRoots: ["https://api.minimax.io"],
		preferredModelIds: PREFERRED_MODELS,
	},
	{
		provider: "minimax-cn",
		label: "MiniMax CN",
		shortLabel: "MiniMax CN",
		currency: "CNY",
		envKeys: ["MINIMAX_CN_API_KEY"],
		usageRoots: ["https://api.minimaxi.com", "https://api.minimax.cn"],
		preferredModelIds: PREFERRED_MODELS,
	},
];

const MINIMAX_PROVIDER_MAP = new Map(MINIMAX_PROVIDERS.map((config) => [config.provider, config]));

export const MINIMAX_TOKEN_PLAN_PATH = "/v1/token_plan/remains";
export const MINIMAX_TOKEN_PLAN_PERCENT_PATH = "/backend/account/token_plan/remains_percent";
export const MINIMAX_ACCOUNT_BALANCE_PATH = "/account/query_balance";

export function getMinimaxProviderConfig(provider: string | undefined): MinimaxProviderConfig | undefined {
	return provider ? MINIMAX_PROVIDER_MAP.get(provider) : undefined;
}

export function getMinimaxAuth(
	ctx: UsageContext,
	providerOrConfig: string | MinimaxProviderConfig = "minimax",
): Promise<BoundProviderAuth | undefined> {
	const provider = typeof providerOrConfig === "string" ? providerOrConfig : providerOrConfig.provider;
	return resolveBoundProviderAuth(ctx, provider);
}

/** MiniMax pay-as-you-go keys use the `sk-api-` prefix; other keys are plan keys. */
export function minimaxKeyKind(apiKey: string | undefined): MinimaxKeyKind {
	return apiKey?.trim().startsWith("sk-api-") ? "account-balance" : "token-plan";
}

function minimaxUsageRoot(config: MinimaxProviderConfig, auth: BoundProviderAuth): string {
	const authOrigin = httpOrigin(auth.baseUrl);
	return config.usageRoots.find((root) => httpOrigin(root) === authOrigin) ?? config.usageRoots[0];
}

interface MinimaxResponseError {
	message: string;
	code?: number;
}

function responseError(payload: unknown): MinimaxResponseError | undefined {
	const root = jsonObject(payload);
	if (!root) return { message: "Invalid response" };
	const base = jsonObject(root.base_resp);
	if (base) {
		const code = jsonNumber(base.status_code);
		if (code === undefined) return { message: "Invalid response" };
		if (code !== 0) {
			const message = typeof base.status_msg === "string" ? sanitizeDisplayText(base.status_msg, 120) : "";
			return { message: message || `status ${code}`, code };
		}
		return undefined;
	}
	if (root.code !== undefined) {
		const code = jsonNumber(root.code);
		if (code === undefined) return { message: "Invalid response" };
		if (code !== 0) {
			const message = typeof root.msg === "string" ? sanitizeDisplayText(root.msg, 120) : "";
			return { message: message || `status ${code}`, code };
		}
	}
	return undefined;
}

function parsePercent(value: unknown): number | undefined {
	if (typeof value === "number") return Number.isFinite(value) ? clampPercent(value) : undefined;
	if (typeof value !== "string") return undefined;
	const match = /^\s*(-?\d+(?:\.\d+)?)\s*%?\s*$/.exec(value);
	if (!match) return undefined;
	const parsed = Number(match[1]);
	return Number.isFinite(parsed) ? clampPercent(parsed) : undefined;
}

function parseDecimalAmount(value: unknown): number | undefined {
	if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) return undefined;
	const parsed = Number(trimmed);
	return Number.isFinite(parsed) ? parsed : undefined;
}

function resetAtFromTimestamp(value: unknown): number | undefined {
	const parsed = jsonNumber(value);
	if (parsed === undefined || parsed <= 0) return undefined;
	return Math.round(parsed > 100_000_000_000 ? parsed / 1000 : parsed);
}

function resetAfterFromMillis(value: unknown): number | undefined {
	const parsed = jsonNumber(value);
	return parsed !== undefined && parsed >= 0 ? Math.round(parsed / 1000) : undefined;
}

function selectQuotaRow(rows: Record<string, unknown>[], preferredModelId?: string): Record<string, unknown> | undefined {
	if (preferredModelId) {
		const exact = rows.find((row) => row.model_name === preferredModelId);
		if (exact) return exact;
	}
	const general = rows.find((row) => typeof row.model_name === "string" && row.model_name.trim().toLowerCase() === "general");
	if (general) return general;
	const minimax = rows.find((row) => typeof row.model_name === "string" && /^minimax/i.test(row.model_name.trim()));
	if (minimax) return minimax;
	const nonMedia = rows.find((row) => {
		const name = typeof row.model_name === "string" ? row.model_name.trim() : "";
		return !/^(video|image|speech|music)/i.test(name);
	});
	return nonMedia ?? rows[0];
}

interface WindowFields {
	total: string;
	count: string;
	usedPercent: string;
	remainingPercent: string;
	status: string;
	endTime: string;
	remainsTime: string;
}

const ROLLING_FIELDS: WindowFields = {
	total: "current_interval_total_count",
	count: "current_interval_usage_count",
	usedPercent: "current_interval_used_percent",
	remainingPercent: "current_interval_remaining_percent",
	status: "current_interval_status",
	endTime: "end_time",
	remainsTime: "remains_time",
};

const WEEKLY_FIELDS: WindowFields = {
	total: "current_weekly_total_count",
	count: "current_weekly_usage_count",
	usedPercent: "current_weekly_used_percent",
	remainingPercent: "current_weekly_remaining_percent",
	status: "current_weekly_status",
	endTime: "weekly_end_time",
	remainsTime: "weekly_remains_time",
};

function quotaWindow(row: Record<string, unknown>, fields: WindowFields): { window?: SubscriptionQuotaWindow; unlimited: boolean } {
	const status = jsonNumber(row[fields.status]);
	if (status === 3) {
		return {
			unlimited: true,
			window: { usedPercent: 0, remainingPercent: 100, unlimited: true },
		};
	}

	const resetAt = resetAtFromTimestamp(row[fields.endTime]);
	const resetAfterSeconds = resetAfterFromMillis(row[fields.remainsTime]);
	let usedPercent = parsePercent(row[fields.usedPercent]);
	let remainingPercent = parsePercent(row[fields.remainingPercent]);
	const total = jsonNumber(row[fields.total]);
	const reported = jsonNumber(row[fields.count]);
	const hasCounts = total !== undefined && total > 0 && reported !== undefined && reported >= 0 && reported <= total;

	if (usedPercent !== undefined) {
		remainingPercent ??= clampPercent(100 - usedPercent);
	} else if (remainingPercent !== undefined) {
		usedPercent = clampPercent(100 - remainingPercent);
	} else if (hasCounts) {
		// Without an authoritative percent, preserve the legacy meaning of
		// *_usage_count as remaining quota (matching MiniMax's own CLI).
		remainingPercent = clampPercent((reported / total) * 100);
		usedPercent = clampPercent(100 - remainingPercent);
	}

	if (status === 2) {
		usedPercent = 100;
		remainingPercent = 0;
	}
	if (usedPercent === undefined) return { unlimited: false };

	return {
		unlimited: false,
		window: {
			usedPercent: clampPercent(usedPercent),
			remainingPercent: clampPercent(remainingPercent ?? 100 - usedPercent),
			...(hasCounts ? { limit: total, remaining: reported, used: Math.max(0, total - reported) } : {}),
			...(resetAt !== undefined
				? { resetAt }
				: resetAfterSeconds !== undefined ? { resetAfterSeconds } : {}),
		},
	};
}

export interface MinimaxTokenPlanQuota {
	windows?: UsageApiWindows;
	unlimited?: boolean;
	error?: string;
}

/**
 * Parse MiniMax M Plan / Token Plan quota payloads.
 *
 * Supports both `/v1/token_plan/remains` count/percent payloads and the
 * documented `/backend/account/token_plan/remains_percent` string-percent
 * shape. One response can contain multiple quota pools; text/coding uses the
 * `general` row, with MiniMax/selected-model rows as fallbacks.
 */
export function parseMinimaxTokenPlan(payload: unknown, preferredModelId?: string): MinimaxTokenPlanQuota {
	const error = responseError(payload);
	if (error) return { error: error.message };
	const root = jsonObject(payload);
	const rows = (Array.isArray(root?.model_remains) ? root.model_remains : [])
		.map((value) => jsonObject(value))
		.filter((row): row is Record<string, unknown> => row !== undefined);
	if (rows.length === 0) return { error: "no quota rows" };
	const row = selectQuotaRow(rows, preferredModelId);
	if (!row) return { error: "no quota rows" };

	const rolling = quotaWindow(row, ROLLING_FIELDS);
	const weekly = quotaWindow(row, WEEKLY_FIELDS);
	const windows: UsageApiWindows = {};
	if (rolling.window) windows.rolling = rolling.window;
	if (weekly.window) windows.weekly = weekly.window;
	const unlimited = rolling.unlimited || weekly.unlimited;
	if (!windows.rolling && !windows.weekly && !unlimited) return { error: "no usage windows" };
	return { windows, ...(unlimited ? { unlimited: true } : {}) };
}

/** Convenience parser returning only usable quota windows. */
export function parseMinimaxTokenPlanWindows(payload: unknown, preferredModelId?: string): UsageApiWindows | undefined {
	const parsed = parseMinimaxTokenPlan(payload, preferredModelId);
	return parsed.windows && (parsed.windows.rolling || parsed.windows.weekly || parsed.windows.monthly)
		? parsed.windows
		: undefined;
}

/** Parse MiniMax `GET /account/query_balance` (pay-as-you-go wallet). */
export function parseMinimaxBalance(payload: unknown): MinimaxBalance | undefined {
	if (responseError(payload)) return undefined;
	const root = jsonObject(payload);
	if (!root) return undefined;
	const availableBalance = parseDecimalAmount(root.available_amount);
	if (availableBalance === undefined) return undefined;
	return {
		availableBalance,
		cashBalance: parseDecimalAmount(root.cash_balance),
		voucherBalance: parseDecimalAmount(root.voucher_balance),
		creditBalance: parseDecimalAmount(root.credit_balance),
		owedAmount: parseDecimalAmount(root.owed_amount),
		available: availableBalance > 0,
	};
}

interface MinimaxFetchResult {
	payload?: unknown;
	error?: string;
	status?: number;
}

async function fetchMinimaxJson(
	url: string,
	auth: BoundProviderAuth,
	signal?: AbortSignal,
): Promise<MinimaxFetchResult> {
	try {
		const result = await runIsolatedTask(async (requestSignal): Promise<MinimaxFetchResult> => {
			const response = await fetchSameOriginWithTimeout(url, auth.baseUrl, {
				headers: mergeRequestHeaders({
					...(auth.apiKey && { Authorization: `Bearer ${auth.apiKey}` }),
					"Accept": "application/json",
					"User-Agent": piUsageUserAgent(),
				}, auth.headers),
			}, requestSignal);
			if (!response.ok) {
				const detail = await readErrorDetail(response, requestSignal);
				return {
					status: response.status,
					error: detail === `HTTP ${response.status}` ? detail : `HTTP ${response.status}: ${detail}`,
				};
			}
			return { status: response.status, payload: await readResponseJson(response, requestSignal) };
		}, CHECK_TIMEOUT_MS, signal);
		if (result.status === "fulfilled") return result.value;
		if (result.status === "rejected") return { error: errorText(result.reason) };
		return { error: result.status === "timed_out" ? "Request timed out" : "Request aborted" };
	} catch (e: unknown) {
		return { error: errorText(e) };
	}
}

export interface MinimaxCheckOptions {
	preferredModel?: SelectedModel;
}

async function checkMinimaxAccountBalance(
	config: MinimaxProviderConfig,
	auth: BoundProviderAuth,
	signal?: AbortSignal,
): Promise<MinimaxAccountUsage> {
	const identity = {
		kind: "account-balance" as const,
		provider: config.provider,
		label: config.label,
		shortLabel: config.shortLabel,
		currency: config.currency,
	};
	const root = minimaxUsageRoot(config, auth);
	const fetched = await fetchMinimaxJson(`${root}${MINIMAX_ACCOUNT_BALANCE_PATH}`, auth, signal);
	if (fetched.error) return { ...identity, error: `Balance unavailable: ${fetched.error}` };
	const responseFailure = responseError(fetched.payload);
	if (responseFailure) return { ...identity, error: `Balance unavailable: ${responseFailure.message}` };
	const balance = parseMinimaxBalance(fetched.payload);
	if (!balance) return { ...identity, error: "Balance unavailable: Invalid balance response" };
	return { ...identity, ...balance };
}

function exhaustedWindows(windows: UsageApiWindows): boolean {
	return [windows.rolling, windows.weekly, windows.monthly].some(
		(window) => (window?.usedPercent ?? 0) >= 100 || (window?.remainingPercent ?? 100) <= 0,
	);
}

async function checkMinimaxTokenPlan(
	config: MinimaxProviderConfig,
	auth: BoundProviderAuth,
	signal?: AbortSignal,
	options: MinimaxCheckOptions = {},
): Promise<MinimaxTokenPlanUsage> {
	const identity = {
		kind: "token-plan" as const,
		provider: config.provider,
		label: config.label,
		shortLabel: config.shortLabel,
	};
	const root = minimaxUsageRoot(config, auth);
	const fetched = await fetchMinimaxJson(`${root}${MINIMAX_TOKEN_PLAN_PATH}`, auth, signal);
	let usageApiError: string | undefined;
	if (fetched.error) {
		usageApiError = `${config.label} usage API: ${fetched.error}`;
	} else {
		const responseFailure = responseError(fetched.payload);
		if (responseFailure) {
			usageApiError = `${config.label} usage API: ${responseFailure.message}`;
		} else {
			const parsed = parseMinimaxTokenPlan(fetched.payload, options.preferredModel?.id);
			if (parsed.error) {
				usageApiError = `${config.label} usage API: ${parsed.error}`;
			} else if (!parsed.windows || (!parsed.windows.rolling && !parsed.windows.weekly && !parsed.windows.monthly && !parsed.unlimited)) {
				usageApiError = `${config.label} usage API: no usage windows`;
			} else {
				const windows = parsed.windows;
				const exhausted = exhaustedWindows(windows);
				const status: GoModelStatus = exhausted ? "rate_limited" : "available";
				return {
					...identity,
					available: !exhausted,
					status,
					quotaSource: "usage api",
					source: "usage_api",
					...windows,
				};
			}
		}
	}

	// The read-only quota endpoint is the only source for token plans; there is
	// no fallback model request.
	return {
		...identity,
		available: false,
		status: "error",
		source: "usage_api",
		...(usageApiError && { errorMessage: usageApiError, error: usageApiError }),
	};
}

/** Check MiniMax usage, routing plan keys to quota and `sk-api-` keys to balance. */
export async function checkMinimaxUsage(
	config: MinimaxProviderConfig,
	auth: BoundProviderAuth,
	signal?: AbortSignal,
	options: MinimaxCheckOptions = {},
): Promise<MinimaxUsage> {
	return minimaxKeyKind(auth.apiKey) === "account-balance"
		? checkMinimaxAccountBalance(config, auth, signal)
		: checkMinimaxTokenPlan(config, auth, signal, options);
}

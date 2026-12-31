/**
 * pi-usage — Usage limit checker for pi coding agent
 *
 * Checks Codex, Anthropic, GitHub Copilot, OpenCode Go/Zen,
 * compatible subscription usage limits, OpenRouter spending, and balance accounting at startup.
 * Updates the footer status line automatically and provides an inline `/usage` panel.
 *
 * Setup:
 *   Codex:        Uses OAuth token from pi's auth.json (same as openai-codex provider)
 *   Anthropic:    Uses OAuth token/API key from pi's auth.json or env
 *   Copilot:      Uses OAuth token from pi's auth.json for the read-only user usage API
 *   OpenCode Go:  Uses resolved pi auth / OPENCODE_API_KEY for the official usage API
 *   OpenCode Zen / compatible providers: Uses API keys from auth.json/env
 *   OpenRouter:   Uses resolved pi auth for daily spend, key budgets, and account credits
 *   DeepSeek:     Uses resolved pi auth for read-only account balance accounting
 *   Moonshot:     Uses resolved pi auth for read-only Moonshot/Kimi balance accounting
 *   MiniMax:      Uses resolved pi auth for M Plan/Token Plan quota or PAYG balance
 *   Xiaomi:       Uses resolved pi auth for MiMo Token Plan credits and PAYG balance
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AnthropicUsage, CodexUsage, CopilotUsage, DeepSeekUsage, MinimaxUsage, MoonshotUsage, OpenAIUsage, OpenCodeGoUsage, OpenRouterUsage, RefreshTrigger, SubscriptionUsage, UsageContext, UsageSnapshot, XiaomiUsage } from "./src/types.ts";
import {
	ANTHROPIC_PROVIDER,
	AUTO_REFRESH_MINUTES,
	CHECK_TIMEOUT_MS,
	CODEX_RESPONSE_REFRESH_ENABLED,
	CODEX_RESPONSE_REFRESH_SECONDS,
	EXPIRED_REFRESH_DEBOUNCE_MS,
	GITHUB_COPILOT_PROVIDER,
	OPENAI_CODEX_PROVIDER,
	OPENAI_PROVIDER,
	OPENAI_USAGE_SETTINGS_URL,
	OPENCODE_GO_PROVIDER,
	PROACTIVE_REFRESH_ENABLED,
	UI_REFRESH_SECONDS,
	codexCliFallbackEnabled,
} from "./src/config.ts";
import { checkOpenRouterUsage, getOpenRouterAuth, OPENROUTER_PROVIDER } from "./src/openrouter.ts";
import { checkDeepSeekUsage, getDeepSeekAuth, DEEPSEEK_PROVIDER } from "./src/deepseek.ts";
import { checkMoonshotUsage, getMoonshotAuth, MOONSHOT_PROVIDERS } from "./src/moonshot.ts";
import { checkMinimaxUsage, getMinimaxAuth, MINIMAX_PROVIDERS } from "./src/minimax.ts";
import { checkXiaomiUsage, getXiaomiAuth, XIAOMI_PROVIDER } from "./src/xiaomi.ts";
import { hasHeaderPrefix } from "./src/headers.ts";
import { quotaWindowIsExpired } from "./src/format.ts";
import { unrefTimer } from "./src/http.ts";
import { mergeConcurrentFields, runIsolatedTask } from "./src/concurrent.ts";
import { getCodexToken, checkCodexUsage, checkCodexUsageFromUsageApi, parseCodexUsageHeaders } from "./src/codex.ts";
import { checkCodexCliUsage, isOpenAIChatGPTPlanActive } from "./src/codex-cli.ts";
import { getAnthropicAuth, checkAnthropicUsage, parseAnthropicUsageHeaders } from "./src/anthropic.ts";
import { checkCopilotUsageFromUsageApi, getCopilotAuth, parseCopilotUsageHeaders } from "./src/copilot.ts";
import {
	checkOpenCodeGoUsage,
	getOpenCodeAuth,
	getOpenCodeGoQuotaHeaderWindows,
	hasCompleteGoQuotaData,
	parseOpenCodeGoUsageHeaders,
	reconcileOpenCodeGoRefresh,
} from "./src/opencode-go.ts";
import {
	checkSubscriptionProviderUsage,
	getSubscriptionAuth,
	parseSubscriptionUsageHeaders,
	QUOTA_WINDOW_KINDS,
	type QuotaWindowKind,
} from "./src/subscription-usage.ts";
import { getSubscriptionProviderConfig, SUBSCRIPTION_PROVIDERS } from "./src/subscriptions.ts";
import {
	buildUsagePanelLines,
	updateFooterStatus,
} from "./src/render.ts";

// ───────── Reset-Time Normalization ─────────

function nowSeconds(): number {
	return Math.round(Date.now() / 1000);
}

function subscriptionHasExpiredWindows(usage?: SubscriptionUsage): boolean {
	return usage !== undefined
		&& [usage.rolling, usage.weekly, usage.monthly].some(quotaWindowIsExpired);
}

function resetAtFromAfter(resetAt: number | undefined, resetAfterSeconds: number | undefined, nowSec: number): number | undefined {
	if (resetAt !== undefined && resetAt > 0) return resetAt;
	return resetAfterSeconds !== undefined && resetAfterSeconds > 0
		? nowSec + Math.round(resetAfterSeconds)
		: resetAt;
}

function normalizeWindowResets(windows: Array<{ resetAt?: number; resetAfterSeconds?: number } | undefined>, nowSec: number): void {
	for (const window of windows) {
		if (window) window.resetAt = resetAtFromAfter(window.resetAt, window.resetAfterSeconds, nowSec);
	}
}

function normalizeCodexResetTimes(usage: CodexUsage): CodexUsage {
	const nowSec = nowSeconds();
	usage.primaryResetAt = resetAtFromAfter(usage.primaryResetAt, usage.primaryResetAfterSeconds, nowSec) ?? 0;
	usage.secondaryResetAt = resetAtFromAfter(usage.secondaryResetAt, usage.secondaryResetAfterSeconds, nowSec) ?? 0;
	usage.codeReviewResetAt = resetAtFromAfter(usage.codeReviewResetAt, usage.codeReviewResetAfterSeconds, nowSec);
	return usage;
}

function normalizeAnthropicResetTimes(usage: AnthropicUsage): AnthropicUsage {
	const nowSec = nowSeconds();
	normalizeWindowResets([usage.fiveHour, usage.weekly], nowSec);
	usage.retryResetAt = resetAtFromAfter(usage.retryResetAt, usage.retryAfterSeconds, nowSec);
	return usage;
}

function normalizeCopilotResetTimes(usage: CopilotUsage): CopilotUsage {
	const nowSec = nowSeconds();
	normalizeWindowResets([usage.requests, usage.premiumRequests], nowSec);
	usage.retryResetAt = resetAtFromAfter(usage.retryResetAt, usage.retryAfterSeconds, nowSec);
	return usage;
}

/** Shared by OpenCode Go and the generic subscription providers. */
function normalizeSubscriptionResetTimes<T extends SubscriptionUsage>(usage: T): T {
	const nowSec = nowSeconds();
	normalizeWindowResets([usage.rolling, usage.weekly, usage.monthly], nowSec);
	usage.retryResetAt = resetAtFromAfter(usage.retryResetAt, usage.retryAfterSeconds, nowSec);
	return usage;
}

// ───────── Message Helpers ─────────

interface AssistantMessageLike {
	role?: string;
	provider?: string;
	usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number };
}

function isCodexResponseWithUsageData(message: unknown): boolean {
	const { role, provider, usage } = (message ?? {}) as AssistantMessageLike;
	if (role !== "assistant" || provider !== OPENAI_CODEX_PROVIDER || !usage) return false;
	return [usage.totalTokens, usage.input, usage.output, usage.cacheRead, usage.cacheWrite]
		.some((value) => typeof value === "number" && value > 0);
}

// ───────── Timers ─────────

type TimerHandle = ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>;

/** Stop a timeout or interval (interchangeable in Node) and clear its slot. */
function stopTimer(timer: TimerHandle | undefined): undefined {
	if (timer !== undefined) clearInterval(timer);
	return undefined;
}

function goQuotaPassiveKey(window: QuotaWindowKind): string {
	return `${OPENCODE_GO_PROVIDER}:quota:${window}`;
}

// ───────── Concurrent Refresh Merging ─────────

const CODEX_REFRESH_FIELDS = [
	"planType", "activeLimit",
	"primaryUsedPercent", "secondaryUsedPercent", "codeReviewUsedPercent",
	"primaryWindowMinutes", "secondaryWindowMinutes", "codeReviewWindowMinutes",
	"primaryResetAfterSeconds", "secondaryResetAfterSeconds", "codeReviewResetAfterSeconds",
	"primaryResetAt", "secondaryResetAt", "codeReviewResetAt",
	"primaryOverSecondaryLimitPercent",
	"creditsHasCredits", "creditsBalance", "creditsUnlimited",
] as const satisfies readonly (keyof CodexUsage)[];

const OPENAI_REFRESH_FIELDS = ["source", "usage", "url"] as const satisfies readonly (keyof OpenAIUsage)[];

const ANTHROPIC_REFRESH_FIELDS = [
	"authType", "fiveHour", "weekly",
] as const satisfies readonly (keyof AnthropicUsage)[];

const COPILOT_REFRESH_FIELDS = [
	"requests", "premiumRequests",
] as const satisfies readonly (keyof CopilotUsage)[];

const SUBSCRIPTION_REFRESH_FIELDS = [
	"plan", "rolling", "weekly", "monthly", "quotaSource",
] as const satisfies readonly (keyof SubscriptionUsage)[];

function codexRefreshIsAuthoritative(result: CodexUsage): boolean {
	return result.error === undefined || result.rateLimited;
}

function openaiRefreshIsAuthoritative(result: OpenAIUsage): boolean {
	return result.source === "web" || (result.usage !== undefined && codexRefreshIsAuthoritative(result.usage));
}

function refreshIsAuthoritative(result: { status: string }): boolean {
	return result.status !== "error";
}

// ───────── Extension ─────────

interface ActivePanel {
	requestRender: () => void;
	close: () => void;
}

export default function (pi: ExtensionAPI) {
	// Cached usage per provider.
	let codexUsage: CodexUsage | undefined;
	let openaiUsage: OpenAIUsage | undefined;
	let anthropicUsage: AnthropicUsage | undefined;
	let copilotUsage: CopilotUsage | undefined;
	let goUsage: OpenCodeGoUsage | undefined;
	let openrouterUsage: OpenRouterUsage | undefined;
	let deepseekUsage: DeepSeekUsage | undefined;
	let xiaomiUsage: XiaomiUsage | undefined;
	const moonshotUsages = new Map<string, MoonshotUsage>();
	const minimaxUsages = new Map<string, MinimaxUsage>();
	const subscriptionUsages = new Map<string, SubscriptionUsage>();

	// Refresh bookkeeping.
	let isLoading = false;
	let refreshCompleted = 0;
	let refreshTotal = 0;
	let refreshTimedOut = false;
	let activePanel: ActivePanel | undefined;
	let refreshTimer: TimerHandle | undefined;
	let displayTimer: TimerHandle | undefined;
	let startupDelayTimer: TimerHandle | undefined;
	let codexResponseRefreshTimer: TimerHandle | undefined;
	let refreshController: AbortController | undefined;
	let codexResponseRefreshController: AbortController | undefined;
	let codexResponseDataTransferred = false;
	let codexResponseCleanTicks = 0;
	let codexUsageRequestAt = 0;
	let sessionGeneration = 0;
	const expiredRefreshAt = new Map<string, number>();

	// Quota freshness defers auto checks; every parsed state update advances the
	// revision so in-flight checks cannot overwrite newer availability changes.
	const passiveHeadersAt = new Map<string, number>();
	const passiveHeaderRevisions = new Map<string, number>();

	function passiveHeaderRevision(key: string): number {
		return passiveHeaderRevisions.get(key) ?? 0;
	}

	function markPassiveUpdate(key: string, hasSignal = true): void {
		if (hasSignal) passiveHeadersAt.set(key, Date.now());
		passiveHeaderRevisions.set(key, passiveHeaderRevision(key) + 1);
	}

	function passiveUpdateIsFresh(key: string): boolean {
		const at = passiveHeadersAt.get(key) ?? 0;
		return at > 0 && Date.now() - at < AUTO_REFRESH_MINUTES * 60 * 1000;
	}

	function goQuotaUpdateIsFresh(): boolean {
		return hasCompleteGoQuotaData(goUsage)
			&& QUOTA_WINDOW_KINDS.every((window) => passiveUpdateIsFresh(goQuotaPassiveKey(window)));
	}

	/** Return only providers whose expired windows are due for another check. */
	function expiredProvidersNeedingRefresh(now: number): Set<string> {
		const providers = new Set<string>();
		if (subscriptionHasExpiredWindows(goUsage)) providers.add(OPENCODE_GO_PROVIDER);
		if ([openrouterUsage?.budget, { resetAt: openrouterUsage?.dailyResetAt }].some(quotaWindowIsExpired)) {
			providers.add(OPENROUTER_PROVIDER);
		}
		if ([anthropicUsage?.fiveHour, anthropicUsage?.weekly].some(quotaWindowIsExpired)) providers.add(ANTHROPIC_PROVIDER);
		if ([copilotUsage?.requests, copilotUsage?.premiumRequests].some(quotaWindowIsExpired)) providers.add(GITHUB_COPILOT_PROVIDER);
		for (const usage of subscriptionUsageList()) {
			if (subscriptionHasExpiredWindows(usage)) providers.add(usage.provider);
		}
		for (const usage of minimaxUsageList()) {
			if (usage.kind === "token-plan" && subscriptionHasExpiredWindows(usage)) providers.add(usage.provider);
		}
		for (const provider of providers) {
			const at = expiredRefreshAt.get(provider);
			if (at !== undefined && now - at < EXPIRED_REFRESH_DEBOUNCE_MS) providers.delete(provider);
		}
		return providers;
	}

	function subscriptionUsageList(): SubscriptionUsage[] {
		return SUBSCRIPTION_PROVIDERS
			.map((config) => subscriptionUsages.get(config.provider))
			.filter((usage): usage is SubscriptionUsage => usage !== undefined);
	}

	function moonshotUsageList(): MoonshotUsage[] {
		return MOONSHOT_PROVIDERS
			.map((config) => moonshotUsages.get(config.provider))
			.filter((usage): usage is MoonshotUsage => usage !== undefined);
	}

	function minimaxUsageList(): MinimaxUsage[] {
		return MINIMAX_PROVIDERS
			.map((config) => minimaxUsages.get(config.provider))
			.filter((usage): usage is MinimaxUsage => usage !== undefined);
	}

	function currentSnapshot(): UsageSnapshot {
		return {
			codex: codexUsage,
			openai: openaiUsage,
			openrouter: openrouterUsage,
			deepseek: deepseekUsage,
			moonshots: moonshotUsageList(),
			minimax: minimaxUsageList(),
			xiaomi: xiaomiUsage,
			anthropic: anthropicUsage,
			copilot: copilotUsage,
			go: goUsage,
			subscriptions: subscriptionUsageList(),
		};
	}

	function renderCachedUsage(ctx: UsageContext, selectedProvider?: string): void {
		if (!ctx.hasUI) return;
		const snapshot = currentSnapshot();
		updateFooterStatus(ctx, snapshot, selectedProvider ?? ctx.model?.provider);
		activePanel?.requestRender();
	}

	function clearCodexUsage(): void {
		codexUsage = undefined;
		// A previously authenticated scheduled request must not restore data after logout.
		codexResponseRefreshController?.abort();
		codexResponseRefreshController = undefined;
	}

	function recentCodexUsageRequest(maxAgeSeconds = CODEX_RESPONSE_REFRESH_SECONDS): boolean {
		return codexUsageRequestAt > 0 && Date.now() - codexUsageRequestAt < maxAgeSeconds * 1000;
	}

	function codexResponseIdleRefreshTicks(): number {
		return Math.max(1, Math.ceil((AUTO_REFRESH_MINUTES * 60) / CODEX_RESPONSE_REFRESH_SECONDS));
	}

	function refreshCodexUsageFromSchedule(ctx: UsageContext, generation: number = sessionGeneration): void {
		if (!ctx.hasUI || !CODEX_RESPONSE_REFRESH_ENABLED) return;
		if (generation !== sessionGeneration || recentCodexUsageRequest()) return;

		const passiveRevision = passiveHeaderRevision(OPENAI_CODEX_PROVIDER);
		const before = codexUsage;
		codexResponseRefreshController?.abort();
		const controller = new AbortController();
		codexResponseRefreshController = controller;

		void (async () => {
			try {
				const codexAuth = await getCodexToken(ctx);
				if (controller.signal.aborted || generation !== sessionGeneration) return;
				if (!codexAuth) {
					if (passiveHeaderRevision(OPENAI_CODEX_PROVIDER) === passiveRevision) {
						clearCodexUsage();
						renderCachedUsage(ctx);
					}
					return;
				}

				codexUsageRequestAt = Date.now();
				codexResponseCleanTicks = 0;
				const result = await checkCodexUsageFromUsageApi(codexAuth.token, codexAuth.accountId, controller.signal, codexAuth.baseUrl, codexAuth.headers);
				if (result.success && !controller.signal.aborted && generation === sessionGeneration) {
					const usage = passiveHeaderRevision(OPENAI_CODEX_PROVIDER) === passiveRevision
						? result.usage
						: mergeConcurrentFields(result.usage, before, codexUsage, CODEX_REFRESH_FIELDS);
					codexUsage = normalizeCodexResetTimes(usage);
					renderCachedUsage(ctx);
				}
			} catch {
				// Best-effort scheduled refresh; keep cached values on failure.
			} finally {
				if (codexResponseRefreshController === controller) codexResponseRefreshController = undefined;
			}
		})();
	}

	async function refreshUsage(
		ctx: UsageContext,
		trigger: RefreshTrigger = "manual",
		providers?: ReadonlySet<string>,
	): Promise<void> {
		if (!ctx.hasUI) return;
		if (isLoading) return;
		isLoading = true;
		refreshCompleted = 0;
		refreshTotal = 0;
		refreshTimedOut = false;
		const generation = sessionGeneration;
		const controller = new AbortController();
		refreshController = controller;

		try {
			const checks: Promise<void>[] = [];
			const signal = controller.signal;

			// Resolve auth and check each provider behind an independent deadline. A
			// stalled auth resolver or request must not delay or cancel its peers.
			const runCheck = <T extends object>(
				provider: string,
				/** `null` = no active data source; leave cached data untouched. */
				check: (providerSignal: AbortSignal) => Promise<T | undefined | null>,
				current: () => T | undefined,
				refreshFields: readonly (keyof T)[],
				apply: (result: T) => void,
				resultIsAuthoritative: (result: T) => boolean,
				reconcileResult?: (result: T, merged: T) => T,
				onUnavailable?: () => void,
			): void => {
				if (providers && !providers.has(provider)) return;
				refreshTotal += 1;
				const passiveRevision = passiveHeaderRevision(provider);
				const before = current();
				checks.push(runIsolatedTask(check, CHECK_TIMEOUT_MS * 2, signal).then((outcome) => {
					if (signal.aborted || generation !== sessionGeneration) return;
					refreshCompleted += 1;
					if (outcome.status === "timed_out") {
						refreshTimedOut = true;
					} else if (outcome.status === "fulfilled") {
						const result = outcome.value;
						if (result === null) {
							// No active data source for this provider; cached data stands.
						} else if (result === undefined) {
							if (passiveHeaderRevision(provider) === passiveRevision) onUnavailable?.();
						} else {
							const merged = passiveHeaderRevision(provider) === passiveRevision
								? result
								: mergeConcurrentFields(
									result,
									before,
									current(),
									refreshFields,
									resultIsAuthoritative(result),
								);
							apply(reconcileResult ? reconcileResult(result, merged) : merged);
						}
					}
					// Expose completed providers immediately while slower checks are still running.
					renderCachedUsage(ctx);
				}));
			};

			// The selected model identifies per-model quota rows where a provider has them.
			const selected = ctx.model;
			const preferredFor = (provider: string) => selected?.provider === provider ? selected : undefined;

			// Check Codex; activity scheduler or recent passive headers defer auto refreshes.
			const skipCodexCheck = trigger === "auto"
				&& (CODEX_RESPONSE_REFRESH_ENABLED || passiveUpdateIsFresh(OPENAI_CODEX_PROVIDER) || recentCodexUsageRequest());
			if (!skipCodexCheck) {
				runCheck(
					OPENAI_CODEX_PROVIDER,
					async (providerSignal) => {
						const codexAuth = await getCodexToken(ctx);
						if (!codexAuth || providerSignal.aborted) return undefined;
						codexUsageRequestAt = Date.now();
						codexResponseCleanTicks = 0;
						return checkCodexUsage(codexAuth.token, codexAuth.accountId, providerSignal, codexAuth.baseUrl, codexAuth.headers);
					},
					() => codexUsage,
					CODEX_REFRESH_FIELDS,
					(result) => { codexUsage = normalizeCodexResetTimes(result); },
					codexRefreshIsAuthoritative,
					undefined,
					clearCodexUsage,
				);
			}

			// Fallback for the new openai Sign in with ChatGPT provider: query the
			// locally installed Codex CLI instead of sending the direct token to
			// ChatGPT's backend-api endpoints.
			if (codexCliFallbackEnabled() && !(trigger === "auto" && passiveUpdateIsFresh(OPENAI_PROVIDER))) {
				runCheck(
					OPENAI_PROVIDER,
					async (providerSignal) => {
						if (!(await isOpenAIChatGPTPlanActive(ctx))) return undefined;
						if (providerSignal.aborted) return undefined;
						const usage = await checkCodexCliUsage(providerSignal);
						if (providerSignal.aborted) return undefined;
						return usage
							? { source: "codex_cli" as const, usage }
							: { source: "web" as const, url: OPENAI_USAGE_SETTINGS_URL };
					},
					() => openaiUsage,
					OPENAI_REFRESH_FIELDS,
					(result) => { openaiUsage = result; },
					openaiRefreshIsAuthoritative,
					undefined,
					() => { openaiUsage = undefined; },
				);
			}

			// Check Anthropic Claude Pro/Max; recent passive headers defer auto refreshes.
			const skipAnthropicCheck = trigger === "auto"
				&& passiveUpdateIsFresh(ANTHROPIC_PROVIDER)
				&& ![anthropicUsage?.fiveHour, anthropicUsage?.weekly].some(quotaWindowIsExpired);
			if (!skipAnthropicCheck) {
				runCheck(
					ANTHROPIC_PROVIDER,
					async (providerSignal) => {
						const anthropicAuth = await getAnthropicAuth(ctx);
						if (!anthropicAuth || providerSignal.aborted) return undefined;
						const result = await checkAnthropicUsage(anthropicAuth, providerSignal);
						return result === null && anthropicUsage?.authType === "oauth" ? undefined : result;
					},
					() => anthropicUsage,
					ANTHROPIC_REFRESH_FIELDS,
					(result) => { anthropicUsage = normalizeAnthropicResetTimes(result); },
					refreshIsAuthoritative,
					undefined,
					() => { anthropicUsage = undefined; },
				);
			}

			// Check GitHub Copilot via its read-only user quota endpoint when OAuth
			// is available; passive response headers still update status between refreshes.
			const skipCopilotCheck = trigger === "auto"
				&& passiveUpdateIsFresh(GITHUB_COPILOT_PROVIDER)
				&& ![copilotUsage?.requests, copilotUsage?.premiumRequests].some(quotaWindowIsExpired);
			if (!skipCopilotCheck) {
				runCheck(
					GITHUB_COPILOT_PROVIDER,
					async (providerSignal) => {
						const copilotAuth = await getCopilotAuth(ctx);
						if (!copilotAuth || providerSignal.aborted) return undefined;
						if (!copilotAuth.oauthToken) return null;
						const result = await checkCopilotUsageFromUsageApi(copilotAuth.oauthToken, providerSignal, copilotAuth.enterpriseDomain);
						if (result.success) return result.usage;
						const errorUsage: CopilotUsage = {
							available: false,
							status: "error",
							source: "usage_api",
							error: result.error,
							errorMessage: result.error,
						};
						return errorUsage;
					},
					() => copilotUsage,
					COPILOT_REFRESH_FIELDS,
					(result) => { copilotUsage = normalizeCopilotResetTimes(result); },
					refreshIsAuthoritative,
					undefined,
					() => { copilotUsage = undefined; },
				);
			}

			// Check OpenCode Go; passive quota headers can defer auto checks when all windows are fresh.
			const skipGoCheck = trigger === "auto"
				&& passiveUpdateIsFresh(OPENCODE_GO_PROVIDER)
				&& !subscriptionHasExpiredWindows(goUsage)
				&& goQuotaUpdateIsFresh();
			if (!skipGoCheck) {
				runCheck(
					OPENCODE_GO_PROVIDER,
					async (providerSignal) => {
						const goAuth = await getOpenCodeAuth(ctx);
						return goAuth && !providerSignal.aborted
							? checkOpenCodeGoUsage(goAuth, providerSignal)
							: undefined;
					},
					() => goUsage,
					SUBSCRIPTION_REFRESH_FIELDS,
					(result) => { goUsage = normalizeSubscriptionResetTimes(result); },
					refreshIsAuthoritative,
					reconcileOpenCodeGoRefresh,
					() => { goUsage = undefined; },
				);
			}

			// Accounting only: normal model responses cannot establish accounting freshness.
			runCheck<OpenRouterUsage>(
				OPENROUTER_PROVIDER,
				async (providerSignal) => {
					const auth = await getOpenRouterAuth(ctx);
					return auth && !providerSignal.aborted ? checkOpenRouterUsage(auth, providerSignal) : undefined;
				},
				() => openrouterUsage,
				[],
				(result) => { openrouterUsage = result; },
				(result) => !result.error,
				undefined,
				() => { openrouterUsage = undefined; },
			);

			runCheck<DeepSeekUsage>(
				DEEPSEEK_PROVIDER,
				async (providerSignal) => {
					const auth = await getDeepSeekAuth(ctx);
					return auth && !providerSignal.aborted ? checkDeepSeekUsage(auth, providerSignal) : undefined;
				},
				() => deepseekUsage,
				[],
				(result) => { deepseekUsage = result; },
				(result) => !result.error,
				undefined,
				() => { deepseekUsage = undefined; },
			);

			// Check other OpenAI/Anthropic-compatible subscription providers.
			for (const providerConfig of SUBSCRIPTION_PROVIDERS) {
				if (trigger === "auto"
					&& passiveUpdateIsFresh(providerConfig.provider)
					&& !subscriptionHasExpiredWindows(subscriptionUsages.get(providerConfig.provider))) continue;
				runCheck(
					providerConfig.provider,
					async (providerSignal) => {
						const providerAuth = await getSubscriptionAuth(ctx, providerConfig);
						if (!providerAuth || providerSignal.aborted) return undefined;
						// Providers without a read-only usage endpoint rely on passive headers.
						if (!providerConfig.usageApi) return null;
						return checkSubscriptionProviderUsage(providerConfig, providerAuth, providerSignal);
					},
					() => subscriptionUsages.get(providerConfig.provider),
					SUBSCRIPTION_REFRESH_FIELDS,
					(result) => {
						if (result.status === "no_key") {
							subscriptionUsages.delete(providerConfig.provider);
						} else {
							subscriptionUsages.set(providerConfig.provider, normalizeSubscriptionResetTimes(result));
						}
					},
					refreshIsAuthoritative,
					undefined,
					() => { subscriptionUsages.delete(providerConfig.provider); },
				);
			}

			for (const moonshotConfig of MOONSHOT_PROVIDERS) {
				runCheck<MoonshotUsage>(
					moonshotConfig.provider,
					async (providerSignal) => {
						const auth = await getMoonshotAuth(ctx, moonshotConfig);
						return auth && !providerSignal.aborted ? checkMoonshotUsage(moonshotConfig, auth, providerSignal) : undefined;
					},
					() => moonshotUsages.get(moonshotConfig.provider),
					[],
					(result) => { moonshotUsages.set(moonshotConfig.provider, result); },
					(result) => !result.error,
					undefined,
					() => { moonshotUsages.delete(moonshotConfig.provider); },
				);
			}

			for (const minimaxConfig of MINIMAX_PROVIDERS) {
				runCheck<MinimaxUsage>(
					minimaxConfig.provider,
					async (providerSignal) => {
						const auth = await getMinimaxAuth(ctx, minimaxConfig);
						return auth && !providerSignal.aborted
							? checkMinimaxUsage(minimaxConfig, auth, providerSignal, {
								preferredModel: preferredFor(minimaxConfig.provider),
							})
							: undefined;
					},
					() => minimaxUsages.get(minimaxConfig.provider),
					[],
					(result) => {
						minimaxUsages.set(
							minimaxConfig.provider,
							result.kind === "token-plan" ? normalizeSubscriptionResetTimes(result) : result,
						);
					},
					(result) => result.kind === "token-plan" ? result.status !== "error" : !result.error,
					undefined,
					() => { minimaxUsages.delete(minimaxConfig.provider); },
				);
			}

			// Accounting only: the pay-as-you-go balance carries no quota windows.
			runCheck<XiaomiUsage>(
				XIAOMI_PROVIDER,
				async (providerSignal) => {
					const auth = await getXiaomiAuth(ctx);
					return auth && !providerSignal.aborted ? checkXiaomiUsage(auth, providerSignal) : undefined;
				},
				() => xiaomiUsage,
				[],
				(result) => { xiaomiUsage = result; },
				(result) => !result.error,
				undefined,
				() => { xiaomiUsage = undefined; },
			);

			// Show initial loading progress once all scheduled checks are counted.
			renderCachedUsage(ctx);

			await Promise.allSettled(checks);
		} finally {
			if (refreshController === controller) refreshController = undefined;
			isLoading = false;
			if (!controller.signal.aborted && generation === sessionGeneration) {
				renderCachedUsage(ctx);
			}
		}
	}

	async function showUsagePanel(ctx: UsageContext): Promise<void> {
		if (!ctx.hasUI) return;
		if (activePanel) {
			activePanel.requestRender();
			return;
		}
		let cancelledStartupDelay = false;
		if (startupDelayTimer !== undefined) {
			startupDelayTimer = stopTimer(startupDelayTimer);
			isLoading = false;
			cancelledStartupDelay = true;
		}
		const generation = sessionGeneration;
		await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
			let disposed = false;
			const panel: ActivePanel = {
				requestRender: () => {
					if (!disposed) tui.requestRender();
				},
				close: () => {
					if (activePanel === panel) activePanel = undefined;
					done(undefined);
				},
			};
			activePanel = panel;

			if (!isLoading) {
				const pending = refreshUsage(ctx, "manual");
				if (cancelledStartupDelay) {
					void pending.then(() => {
						if (generation === sessionGeneration) startTimers(ctx, generation);
					});
				}
			} else {
				panel.requestRender();
			}

			return {
				render(width: number): string[] {
					return buildUsagePanelLines(currentSnapshot(), theme, {
						loading: isLoading,
						completed: refreshCompleted,
						total: refreshTotal,
						timedOut: refreshTimedOut,
						width,
					});
				},
				handleInput(data: string): void {
					if (keybindings.matches(data, "tui.select.cancel") || data === "\x1b" || data === "\x03") {
						panel.close();
						return;
					}
					if ((data === "r" || data === "R") && !isLoading) {
						void refreshUsage(ctx, "manual");
					}
				},
				invalidate(): void {},
				dispose(): void {
					disposed = true;
					if (activePanel === panel) activePanel = undefined;
				},
			};
		});
	}

	function startTimers(ctx: UsageContext, generation: number = sessionGeneration): void {
		if (!ctx.hasUI) return;

		if (PROACTIVE_REFRESH_ENABLED) {
			refreshTimer = stopTimer(refreshTimer);
			refreshTimer = setInterval(() => {
				if (generation !== sessionGeneration) return;
				refreshUsage(ctx, "auto").catch(() => {});
			}, AUTO_REFRESH_MINUTES * 60 * 1000);
			unrefTimer(refreshTimer);
		}

		displayTimer = stopTimer(displayTimer);
		displayTimer = setInterval(() => {
			if (generation !== sessionGeneration) return;
			renderCachedUsage(ctx);

			// A window past its reset time shows stale data; refresh promptly
			// (debounced) instead of waiting for the next auto refresh tick.
			if (PROACTIVE_REFRESH_ENABLED && !isLoading) {
				const now = Date.now();
				const providers = expiredProvidersNeedingRefresh(now);
				if (providers.size > 0) {
					for (const provider of providers) expiredRefreshAt.set(provider, now);
					refreshUsage(ctx, "auto", providers).catch(() => {});
				}
			}
		}, UI_REFRESH_SECONDS * 1000);
		unrefTimer(displayTimer);

		if (CODEX_RESPONSE_REFRESH_ENABLED) {
			codexResponseRefreshTimer = stopTimer(codexResponseRefreshTimer);
			codexResponseRefreshTimer = setInterval(() => {
				if (generation !== sessionGeneration) return;

				if (codexResponseDataTransferred) {
					if (recentCodexUsageRequest()) return;
					codexResponseDataTransferred = false;
					codexResponseCleanTicks = 0;
					refreshCodexUsageFromSchedule(ctx, generation);
					return;
				}

				codexResponseCleanTicks += 1;
				if (codexResponseCleanTicks < codexResponseIdleRefreshTicks()) return;
				codexResponseCleanTicks = 0;
				if (passiveUpdateIsFresh(OPENAI_CODEX_PROVIDER) || recentCodexUsageRequest()) return;
				refreshCodexUsageFromSchedule(ctx, generation);
			}, CODEX_RESPONSE_REFRESH_SECONDS * 1000);
			unrefTimer(codexResponseRefreshTimer);
		}
	}

	// ── Passive provider response headers ──
	pi.on("after_provider_response", async (event, ctx) => {
		if (!ctx.hasUI) return;

		let updated = false;
		const provider = ctx.model?.provider;
		const modelId = ctx.model?.id;

		if (provider === OPENAI_PROVIDER && hasHeaderPrefix(event.headers, "x-codex-")) {
			const parsed = parseCodexUsageHeaders(event.headers, event.status, openaiUsage?.usage);
			if (parsed) {
				openaiUsage = { source: "codex_cli", usage: normalizeCodexResetTimes(parsed.usage) };
				markPassiveUpdate(OPENAI_PROVIDER, parsed.hasSignal);
				updated = true;
			}
		} else if (provider === OPENAI_CODEX_PROVIDER || hasHeaderPrefix(event.headers, "x-codex-")) {
			const parsed = parseCodexUsageHeaders(event.headers, event.status, codexUsage);
			if (parsed) {
				codexUsage = normalizeCodexResetTimes(parsed.usage);
				markPassiveUpdate(OPENAI_CODEX_PROVIDER, parsed.hasSignal);
				updated = true;
			}
		}

		if (provider === ANTHROPIC_PROVIDER) {
			const parsed = parseAnthropicUsageHeaders(event.headers, event.status, modelId, anthropicUsage);
			if (parsed) {
				anthropicUsage = normalizeAnthropicResetTimes(parsed.usage);
				// Bare successful responses carry no quota data; only real signal
				// counts as freshness for deferring proactive refreshes.
				markPassiveUpdate(ANTHROPIC_PROVIDER, parsed.hasSignal);
				updated = true;
			}
		}

		if (provider === GITHUB_COPILOT_PROVIDER) {
			const parsed = parseCopilotUsageHeaders(event.headers, event.status, modelId, copilotUsage);
			if (parsed) {
				copilotUsage = normalizeCopilotResetTimes(parsed.usage);
				markPassiveUpdate(GITHUB_COPILOT_PROVIDER, parsed.hasSignal);
				updated = true;
			}
		}

		if (provider === OPENCODE_GO_PROVIDER || hasHeaderPrefix(event.headers, "x-opencode-go-")) {
			const parsed = parseOpenCodeGoUsageHeaders(event.headers, event.status, modelId, goUsage);
			if (parsed) {
				goUsage = normalizeSubscriptionResetTimes(parsed.usage);
				markPassiveUpdate(OPENCODE_GO_PROVIDER, parsed.hasSignal);
				for (const window of getOpenCodeGoQuotaHeaderWindows(event.headers)) {
					markPassiveUpdate(goQuotaPassiveKey(window));
				}
				updated = true;
			}
		}

		const subscriptionConfig = getSubscriptionProviderConfig(provider);
		if (subscriptionConfig) {
			const previous = subscriptionUsages.get(subscriptionConfig.provider);
			const parsed = parseSubscriptionUsageHeaders(subscriptionConfig, event.headers, event.status, modelId, previous);
			if (parsed) {
				subscriptionUsages.set(subscriptionConfig.provider, normalizeSubscriptionResetTimes(parsed.usage));
				// Bare successful responses carry no quota data; only real signal
				// counts as freshness for deferring proactive refreshes.
				markPassiveUpdate(subscriptionConfig.provider, parsed.hasSignal);
				updated = true;
			}
		}

		if (updated) {
			renderCachedUsage(ctx);
		}
	});

	// ── Update footer immediately when selected model changes ──
	pi.on("model_select", (event, ctx) => {
		if (!ctx.hasUI) return;
		renderCachedUsage(ctx, event.model.provider);
	});

	// ── Mark Codex activity; refresh usage at most once per activity window ──
	pi.on("message_end", (event, ctx) => {
		if (!ctx.hasUI || !CODEX_RESPONSE_REFRESH_ENABLED) return;
		if (isCodexResponseWithUsageData(event.message)) codexResponseDataTransferred = true;
	});

	// ── Startup check + auto-refresh ──
	pi.on("session_start", async (event, ctx) => {
		const generation = ++sessionGeneration;
		expiredRefreshAt.clear();
		codexResponseDataTransferred = false;
		codexResponseCleanTicks = 0;
		if (!ctx.hasUI) return;

		if (PROACTIVE_REFRESH_ENABLED && (event.reason === "startup" || event.reason === "reload")) {
			// Block /usage during startup delay to avoid duplicate checks
			isLoading = true;
			startupDelayTimer = stopTimer(startupDelayTimer);
			// Small delay to let TUI settle, then refresh; start timers only after first check
			startupDelayTimer = setTimeout(() => {
				startupDelayTimer = undefined;
				if (generation !== sessionGeneration) return;
				isLoading = false;
				refreshUsage(ctx, "startup")
					.catch(() => {})
					.then(() => {
						if (generation === sessionGeneration) startTimers(ctx, generation);
					});
			}, 500);
			unrefTimer(startupDelayTimer);
		} else {
			startTimers(ctx, generation);
		}
	});

	pi.on("session_shutdown", async () => {
		sessionGeneration += 1;
		startupDelayTimer = stopTimer(startupDelayTimer);
		refreshTimer = stopTimer(refreshTimer);
		displayTimer = stopTimer(displayTimer);
		codexResponseRefreshTimer = stopTimer(codexResponseRefreshTimer);
		codexResponseDataTransferred = false;
		codexResponseCleanTicks = 0;
		refreshController?.abort();
		refreshController = undefined;
		codexResponseRefreshController?.abort();
		codexResponseRefreshController = undefined;
		activePanel?.close();
		refreshCompleted = 0;
		refreshTotal = 0;
		refreshTimedOut = false;
		isLoading = false;
	});

	// ── /usage command ──
	pi.registerCommand("usage", {
		description: "Open the inline usage panel and refresh read-only quota and balance endpoints",
		handler: async (_args, ctx) => {
			await showUsagePanel(ctx);
		},
	});
}

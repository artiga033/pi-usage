import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import type {
	AnthropicUsage,
	CodexUsage,
	CopilotUsage,
	DeepSeekUsage,
	GoModelStatus,
	MinimaxAccountUsage,
	MinimaxUsage,
	MoonshotUsage,
	OpenCodeGoUsage,
	OpenRouterUsage,
	SubscriptionUsage,
	UsageContext,
	UsageSnapshot,
	XiaomiUsage,
} from "./types.ts";
import {
	clampPercent,
	formatDuration,
	formatResetTime,
	progressBar,
	quotaWindowIsExpired,
	sanitizeDisplayText,
	statusIcon,
	usageColor,
} from "./format.ts";
import { OPENAI_USAGE_SETTINGS_URL } from "./config.ts";

type Fmt = (color: ThemeColor, text: string) => string;

const DIVIDER = "─".repeat(40);

// ───────── Status Labels ─────────

const STATUS_COLOR: Record<GoModelStatus, ThemeColor> = {
	available: "success",
	rate_limited: "warning",
	credits_error: "error",
	error: "warning",
	no_key: "dim",
};

const GO_STATUS_TEXT: Record<GoModelStatus, string> = {
	available: "available",
	rate_limited: "rate limited",
	credits_error: "credits exhausted",
	error: "error",
	no_key: "no key",
};

const ANTHROPIC_STATUS_TEXT: Record<GoModelStatus, string> = {
	...GO_STATUS_TEXT,
	no_key: "no auth",
};

const COPILOT_STATUS_TEXT: Record<GoModelStatus, string> = {
	...GO_STATUS_TEXT,
	credits_error: "quota exhausted",
	no_key: "no auth",
};

// ───────── Shared Line Builders ─────────

export function resetDuration(resetAt?: number, resetAfterSeconds?: number): string | undefined {
	if (resetAt !== undefined && resetAt > 0) return formatResetTime(resetAt);
	if (resetAfterSeconds !== undefined && resetAfterSeconds > 0) return formatDuration(resetAfterSeconds);
	return undefined;
}

/** Consistent " resets in <duration>" / " resets now" suffix from a reset timestamp or countdown. */
function resetPhrase(resetAt?: number, resetAfterSeconds?: number): string {
	const duration = resetDuration(resetAt, resetAfterSeconds);
	if (!duration) return "";
	return duration === "now" ? " resets now" : ` resets in ${duration}`;
}

const COLUMN_ALIGNMENT = 2;

interface UsageWindowLine {
	label: string;
	usedPercent?: number;
	used?: number;
	limit?: number;
	remaining?: number;
	unlimited?: boolean;
	resetAt?: number;
	resetAfterSeconds?: number;
}

/** Column widths measured from the rendered windows and rounded to the alignment grid. */
export interface WindowLayout {
	labelWidth: number;
	percentWidth: number;
	detailWidth: number;
}

/** Exact counter detail such as "45/300". */
function windowDetail(window: { used?: number; limit?: number; remaining?: number }): string {
	if (window.limit === undefined || !Number.isFinite(window.limit) || window.limit <= 0) return "";
	const used = window.used ?? (window.remaining !== undefined ? window.limit - window.remaining : undefined);
	if (used === undefined || !Number.isFinite(used)) return "";
	return `${Math.round(Math.max(0, used))}/${Math.round(window.limit)}`;
}

function alignWidth(length: number): number {
	return Math.ceil(length / COLUMN_ALIGNMENT) * COLUMN_ALIGNMENT;
}

/** Measure every rendered field so all sections share the same columns. */
function windowLayout(windows: UsageWindowLine[]): WindowLayout {
	let labelWidth = 0;
	let percentWidth = 0;
	let detailWidth = 0;
	for (const window of windows) {
		labelWidth = Math.max(labelWidth, window.label.length);
		if (window.unlimited || window.usedPercent === undefined) continue;
		percentWidth = Math.max(percentWidth, `${window.usedPercent.toFixed(0)}%`.length);
		const detail = windowDetail(window);
		if (detail) detailWidth = Math.max(detailWidth, detail.length + 2);
	}
	return {
		labelWidth: alignWidth(Math.max(labelWidth, 1)),
		percentWidth: alignWidth(Math.max(percentWidth, 2)),
		detailWidth: detailWidth > 0 ? alignWidth(detailWidth) : 0,
	};
}

/** One "  label ████░░ 42% (45/300) resets in 2h" line per window with data. */
function windowLines(
	windows: UsageWindowLine[],
	fmt: Fmt,
	useColor: boolean,
	layout: WindowLayout = windowLayout(windows),
): string[] {
	const lines: string[] = [];
	for (const window of windows) {
		const label = window.label.padEnd(layout.labelWidth);
		if (window.unlimited) {
			const text = useColor ? fmt("success", "unlimited") : "unlimited";
			lines.push(`  ${label} ${text}`.trimEnd());
			continue;
		}
		if (window.usedPercent === undefined) continue;
		const expired = quotaWindowIsExpired(window);
		const percent = (expired ? "--" : `${window.usedPercent.toFixed(0)}%`).padStart(layout.percentWidth);
		const detail = expired ? "" : windowDetail(window);
		const detailText = detail ? `(${detail})` : "";
		const detailField = layout.detailWidth > 0 ? ` ${detailText.padEnd(layout.detailWidth)}` : "";
		const reset = expired ? " stale" : resetPhrase(window.resetAt, window.resetAfterSeconds);
		const bar = progressBar(expired ? 0 : window.usedPercent);
		const color = expired ? "dim" : usageColor(window.usedPercent);
		const line = useColor
			? `  ${label} ${fmt(color, bar)} ${fmt(color, percent)}${fmt("dim", detailField + reset)}`
			: `  ${label} ${bar} ${percent}${detailField}${reset}`;
		lines.push(line.trimEnd());
	}
	return lines;
}

/** Section divider plus a "title subtitle" heading line. */
function sectionLines(fmt: Fmt, title: string, titleColor: ThemeColor, subtitle: string): string[] {
	return [fmt("dim", DIVIDER), `${fmt(titleColor, title)} ${fmt("dim", subtitle)}`];
}

interface UsageDetails {
	status: GoModelStatus;
	workingModel?: string;
	rateLimitedModel?: string;
	retryAfterSeconds?: number;
	retryResetAt?: number;
	errorMessage?: string;
	error?: string;
}

/** Trailing detail lines shared by the header-based providers. */
function detailLines(usage: UsageDetails, hasWindowData: boolean, fmt: Fmt): string[] {
	const lines: string[] = [];
	const limited = usage.status === "rate_limited" || usage.status === "credits_error";
	const retryDuration = resetDuration(usage.retryResetAt, usage.retryAfterSeconds);
	if (limited && retryDuration && !hasWindowData) {
		lines.push(`  ${fmt("warning", `retry: ${retryDuration}`)}`);
	}
	if (usage.workingModel) lines.push(`  ${fmt("dim", `working: ${sanitizeDisplayText(usage.workingModel, 80)}`)}`);
	if (usage.rateLimitedModel) lines.push(`  ${fmt("warning", `limited: ${sanitizeDisplayText(usage.rateLimitedModel, 80)}`)}`);
	const error = usage.errorMessage || usage.error;
	if (error) lines.push(`  ${fmt("dim", sanitizeDisplayText(error, 80))}`);
	return lines;
}

// ───────── Rendering: Codex Windows ─────────

/** Label Codex windows by duration because weekly-only plans can put the week in the primary slot. */
export function codexWindowLabel(windowMinutes: number, fallback: "5hr" | "week"): string {
	if (!Number.isFinite(windowMinutes) || windowMinutes <= 0) return fallback;
	if (windowMinutes === 5 * 60) return "5hr";
	if (windowMinutes === 7 * 24 * 60) return "week";
	if (windowMinutes >= 24 * 60 && windowMinutes % (24 * 60) === 0) return `${windowMinutes / (24 * 60)}d`;
	if (windowMinutes >= 60) return `${windowMinutes / 60}h`;
	return `${windowMinutes}m`;
}

function codexWindows(codex: CodexUsage): UsageWindowLine[] {
	if (codex.error && !codex.rateLimited) return [];
	const primaryLabel = codexWindowLabel(codex.primaryWindowMinutes, "5hr");
	const secondaryLabel = codexWindowLabel(codex.secondaryWindowMinutes, "week");
	const rows: UsageWindowLine[] = [
		{ label: primaryLabel, usedPercent: codex.primaryUsedPercent, resetAt: codex.primaryResetAt, resetAfterSeconds: codex.primaryResetAfterSeconds },
		{ label: secondaryLabel, usedPercent: codex.secondaryUsedPercent, resetAt: codex.secondaryResetAt, resetAfterSeconds: codex.secondaryResetAfterSeconds },
		{ label: "review", usedPercent: codex.codeReviewUsedPercent, resetAt: codex.codeReviewResetAt, resetAfterSeconds: codex.codeReviewResetAfterSeconds },
	];
	return rows.filter((row) => row.usedPercent !== undefined);
}

export function renderCodexWindows(codex: CodexUsage, fmt: Fmt, useColor: boolean, layout?: WindowLayout, title: string = "Codex"): string[] {
	if (codex.error && !codex.rateLimited) {
		return sectionLines(fmt, `✗ ${title}`, "error", `— ${sanitizeDisplayText(codex.error, 120)}`);
	}

	const planLabel = codex.planType !== "unknown" ? ` (${sanitizeDisplayText(codex.planType, 24)})` : "";
	const limitLabel = codex.activeLimit !== "unknown" && codex.activeLimit !== "normal"
		? ` [${sanitizeDisplayText(codex.activeLimit, 24)}]`
		: "";
	const rateLimitLabel = codex.rateLimited ? " [rate_limited]" : "";
	const primaryLabel = codexWindowLabel(codex.primaryWindowMinutes, "5hr");
	const secondaryLabel = codexWindowLabel(codex.secondaryWindowMinutes, "week");

	const lines = [
		fmt("dim", DIVIDER),
		`${fmt("accent", title)}${fmt("dim", planLabel + limitLabel + rateLimitLabel)}`,
		...windowLines(codexWindows(codex), fmt, useColor, layout),
	];

	const retryDuration = resetDuration(codex.primaryResetAt, codex.primaryResetAfterSeconds);
	if (codex.rateLimited && codex.primaryUsedPercent === undefined && retryDuration) {
		lines.push(`  ${fmt("warning", `retry: ${retryDuration}`)}`);
	}
	if (codex.creditsHasCredits && codex.creditsBalance) {
		lines.push(`  ${fmt("dim", `credits: ${sanitizeDisplayText(codex.creditsBalance, 32)}`)}`);
	}
	if (codex.primaryOverSecondaryLimitPercent > 0) {
		lines.push(`  ${fmt("warning", `⚠ ${primaryLabel} exceeds ${secondaryLabel} allocation: ${codex.primaryOverSecondaryLimitPercent}%`)}`);
	}

	return lines;
}

// ───────── Rendering: OpenAI web guidance ─────────

export function renderOpenAIWeb(url: string, fmt: Fmt): string[] {
	return [
		fmt("dim", DIVIDER),
		fmt("accent", "OpenAI"),
		`  ${fmt("dim", "Manage usage: ")}${fmt("accent", sanitizeDisplayText(url, 120))}`,
	];
}

// ───────── Rendering: Anthropic Windows ─────────

function anthropicWindows(anthropic: AnthropicUsage): UsageWindowLine[] {
	const rows: UsageWindowLine[] = [];
	if (anthropic.fiveHour) {
		rows.push({ label: "5hr", usedPercent: anthropic.fiveHour.utilizationPercent, resetAt: anthropic.fiveHour.resetAt, resetAfterSeconds: anthropic.fiveHour.resetAfterSeconds });
	}
	if (anthropic.weekly) {
		rows.push({ label: "week", usedPercent: anthropic.weekly.utilizationPercent, resetAt: anthropic.weekly.resetAt, resetAfterSeconds: anthropic.weekly.resetAfterSeconds });
	}
	return rows;
}

export function renderAnthropicWindows(anthropic: AnthropicUsage, fmt: Fmt, useColor: boolean, layout?: WindowLayout): string[] {
	const authLabel = anthropic.authType === "oauth"
		? "Claude Pro/Max"
		: anthropic.authType === "api_key"
			? "API"
			: "Claude";

	return [
		...sectionLines(
			fmt,
			`${statusIcon(anthropic.status)} Anthropic`,
			STATUS_COLOR[anthropic.status],
			`(${authLabel}) — ${ANTHROPIC_STATUS_TEXT[anthropic.status]}`,
		),
		...windowLines(anthropicWindows(anthropic), fmt, useColor, layout),
		...detailLines(anthropic, Boolean(anthropic.fiveHour || anthropic.weekly), fmt),
	];
}

// ───────── Rendering: GitHub Copilot Windows ─────────

function copilotWindows(copilot: CopilotUsage): UsageWindowLine[] {
	const rows: UsageWindowLine[] = [];
	if (copilot.premiumRequests) rows.push({ label: "premium", ...copilot.premiumRequests });
	if (copilot.requests) rows.push({ label: "requests", ...copilot.requests });
	return rows;
}

export function renderCopilotWindows(copilot: CopilotUsage, fmt: Fmt, useColor: boolean, layout?: WindowLayout): string[] {
	const windows = copilotWindows(copilot);

	return [
		...sectionLines(
			fmt,
			`${statusIcon(copilot.status)} GitHub Copilot`,
			STATUS_COLOR[copilot.status],
			`— ${COPILOT_STATUS_TEXT[copilot.status]}`,
		),
		...windowLines(windows, fmt, useColor, layout),
		...detailLines(copilot, windows.some((window) => window.usedPercent !== undefined), fmt),
	];
}

// ───────── Rendering: Generic Subscription Providers ─────────

function subscriptionWindows(subscription: SubscriptionUsage): UsageWindowLine[] {
	const rows: UsageWindowLine[] = [];
	if (subscription.rolling) rows.push({ label: "rolling", ...subscription.rolling });
	if (subscription.weekly) rows.push({ label: "week", ...subscription.weekly });
	if (subscription.monthly) rows.push({ label: "month", ...subscription.monthly });
	return rows;
}

export function renderSubscriptionWindows(subscription: SubscriptionUsage, fmt: Fmt, useColor: boolean, layout?: WindowLayout): string[] {
	const windows = subscriptionWindows(subscription);
	const plan = subscription.plan ? sanitizeDisplayText(subscription.plan, 32) : "";

	return [
		...sectionLines(
			fmt,
			`${statusIcon(subscription.status)} ${subscription.label}`,
			STATUS_COLOR[subscription.status],
			`— ${GO_STATUS_TEXT[subscription.status]}${plan ? ` · ${plan}` : ""}`,
		),
		...windowLines(windows, fmt, useColor, layout),
		...detailLines(subscription, windows.some((window) => window.usedPercent !== undefined), fmt),
	];
}

// ───────── Rendering: Go Windows ─────────

export function renderGoWindows(go: OpenCodeGoUsage, fmt: Fmt, useColor: boolean, layout?: WindowLayout): string[] {
	return renderSubscriptionWindows(go, fmt, useColor, layout);
}

// ───────── OpenRouter Accounting ─────────

export function formatMoney(value: number): string {
	if (value !== 0 && Math.abs(value) < 0.01) return value < 0 ? "-<$0.01" : "<$0.01";
	return value < 0 ? `-$${Math.abs(value).toFixed(2)}` : `$${value.toFixed(2)}`;
}

function budgetPercent(budget: NonNullable<OpenRouterUsage["budget"]>): number | undefined {
	if (budget.used === undefined) return undefined;
	return budget.limit === 0 ? 100 : clampPercent(budget.used / budget.limit * 100);
}

function budgetText(budget: NonNullable<OpenRouterUsage["budget"]>): string {
	const used = quotaWindowIsExpired(budget) || budget.used === undefined ? "--" : formatMoney(budget.used);
	return `${used}/${formatMoney(budget.limit).replace(/\.00$/, "")}`;
}

export function renderOpenRouter(usage: OpenRouterUsage, fmt: Fmt): string[] {
	const lines = sectionLines(fmt, "OpenRouter", "accent", "");
	if (usage.dailySpend !== undefined) {
		const daily = quotaWindowIsExpired({ resetAt: usage.dailyResetAt }) ? "--" : formatMoney(usage.dailySpend);
		lines.push(`  ${fmt("dim", `today: ${daily}`)}`);
	}
	if (usage.budget) {
		const budget = usage.budget;
		const expired = quotaWindowIsExpired(budget);
		const percent = budgetPercent(budget);
		const bar = percent !== undefined && !expired ? `${progressBar(percent)} ` : "";
		const reset = expired ? " stale" : resetPhrase(budget.resetAt);
		lines.push(`  key: ${fmt(expired || percent === undefined ? "dim" : usageColor(percent), bar + budgetText(budget))}${fmt("dim", reset)}`);
	}
	if (usage.creditRemaining !== undefined) lines.push(`  ${fmt(usage.creditRemaining <= 0 ? "error" : "dim", `credit: ${formatMoney(usage.creditRemaining)} left`)}`);
	if (usage.error) lines.push(`  ${fmt("warning", sanitizeDisplayText(usage.error, 120))}`);
	return lines;
}

export function openRouterFooter(usage: OpenRouterUsage, fmt: Fmt): string {
	const parts: string[] = [];
	if (usage.dailySpend !== undefined) {
		parts.push(fmt("dim", `${quotaWindowIsExpired({ resetAt: usage.dailyResetAt }) ? "--" : formatMoney(usage.dailySpend)}/d`));
	}
	if (usage.budget) {
		const expired = quotaWindowIsExpired(usage.budget);
		const percent = budgetPercent(usage.budget);
		const reset = expired ? undefined : resetDuration(usage.budget.resetAt);
		parts.push(fmt(expired || percent === undefined ? "dim" : footerUsageColor(percent), budgetText(usage.budget) + (reset ? `/${reset}` : "")));
	}
	if (usage.creditRemaining !== undefined) parts.push(fmt(usage.creditRemaining <= 0 ? "error" : "dim", `${formatMoney(usage.creditRemaining)} left`));
	if (usage.error) parts.push(fmt("warning", "error"));
	return parts.join(fmt("dim", ","));
}

// ───────── DeepSeek Accounting ─────────

function currencySymbol(currency: string): string {
	const code = typeof currency === "string" ? currency.trim().toUpperCase() : "";
	if (!/^[A-Z]{3}$/.test(code)) return "¥";
	return code === "USD" ? "$" : code === "CNY" ? "¥" : `${code} `;
}

function moneyAmount(amount: number, currency: string): string {
	const symbol = currencySymbol(currency);
	const formatted = Math.abs(amount).toFixed(2);
	return amount < 0 ? `-${symbol}${formatted}` : `${symbol}${formatted}`;
}

export function renderDeepSeek(usage: DeepSeekUsage, fmt: Fmt): string[] {
	const unavailable = usage.available === false;
	const lines = sectionLines(fmt, "DeepSeek", unavailable ? "warning" : "accent", unavailable ? "— balance too low" : "");
	if (usage.amount !== undefined) {
		const currency = usage.currency ?? "CNY";
		// A zero grant means topped-up equals total, so the breakdown adds no information.
		const showGrant = usage.granted !== undefined && usage.granted > 0;
		const detail = showGrant ? [
			`grant ${moneyAmount(usage.granted!, currency)}`,
			usage.toppedUp !== undefined ? `top-up ${moneyAmount(usage.toppedUp, currency)}` : undefined,
		].filter((part): part is string => part !== undefined) : [];
		lines.push(`  ${fmt("dim", "balance: ")}${fmt(unavailable ? "warning" : "accent", moneyAmount(usage.amount, currency))}${detail.length ? fmt("dim", ` · ${detail.join(" · ")}`) : ""}`);
	}
	if (usage.error) lines.push(`  ${fmt("warning", sanitizeDisplayText(usage.error, 120))}`);
	return lines;
}

/** Alias matching the renderer naming used for balance-style sections. */
export const renderDeepSeekBalance = renderDeepSeek;

export function deepSeekFooter(usage: DeepSeekUsage, fmt: Fmt): string {
	if (usage.amount !== undefined) {
		const amount = moneyAmount(usage.amount, usage.currency ?? "CNY");
		return fmt(usage.available === false ? "warning" : "dim", amount);
	}
	return usage.error ? fmt("warning", "error") : "";
}

export const deepseekFooter = deepSeekFooter;

// ───────── Moonshot Accounting ─────────

export function renderMoonshot(usage: MoonshotUsage, fmt: Fmt): string[] {
	const unavailable = usage.available === false;
	const lines = sectionLines(fmt, usage.label, unavailable ? "warning" : "accent", unavailable ? "— balance too low" : "");
	if (usage.availableBalance !== undefined) {
		const currency = usage.currency;
		// Voucher-only or overdrawn cash accounts benefit from the breakdown;
		// otherwise cash equals available and the detail is redundant.
		const showBreakdown = (usage.voucherBalance ?? 0) > 0 || (usage.cashBalance ?? 0) < 0;
		const detail = showBreakdown ? [
			usage.voucherBalance !== undefined ? `voucher ${moneyAmount(usage.voucherBalance, currency)}` : undefined,
			usage.cashBalance !== undefined ? `cash ${moneyAmount(usage.cashBalance, currency)}` : undefined,
		].filter((part): part is string => part !== undefined) : [];
		lines.push(`  ${fmt("dim", "balance: ")}${fmt(unavailable ? "warning" : "accent", moneyAmount(usage.availableBalance, currency))}${detail.length ? fmt("dim", ` · ${detail.join(" · ")}`) : ""}`);
	}
	if (usage.error) lines.push(`  ${fmt("warning", sanitizeDisplayText(usage.error, 120))}`);
	return lines;
}

export function moonshotFooter(usage: MoonshotUsage, fmt: Fmt): string {
	if (usage.availableBalance !== undefined) {
		return fmt(usage.available === false ? "warning" : "dim", moneyAmount(usage.availableBalance, usage.currency));
	}
	return usage.error ? fmt("warning", "error") : "";
}

// ───────── MiniMax Quota and Accounting ─────────

export function renderMinimax(usage: MinimaxUsage, fmt: Fmt, useColor: boolean, layout?: WindowLayout): string[] {
	if (usage.kind === "token-plan") return renderSubscriptionWindows(usage, fmt, useColor, layout);
	const unavailable = usage.available === false;
	const lines = sectionLines(fmt, usage.label, unavailable ? "warning" : "accent", unavailable ? "— balance too low" : "");
	if (usage.availableBalance !== undefined) {
		const currency = usage.currency;
		const hasBreakdown = (usage.voucherBalance ?? 0) > 0
			|| (usage.creditBalance ?? 0) > 0
			|| (usage.owedAmount ?? 0) > 0
			|| (usage.cashBalance ?? 0) < 0;
		const detail = hasBreakdown ? [
			usage.cashBalance !== undefined ? `cash ${moneyAmount(usage.cashBalance, currency)}` : undefined,
			usage.voucherBalance !== undefined && usage.voucherBalance > 0 ? `voucher ${moneyAmount(usage.voucherBalance, currency)}` : undefined,
			usage.creditBalance !== undefined && usage.creditBalance > 0 ? `credit ${moneyAmount(usage.creditBalance, currency)}` : undefined,
			usage.owedAmount !== undefined && usage.owedAmount > 0 ? `owed ${moneyAmount(usage.owedAmount, currency)}` : undefined,
		].filter((part): part is string => part !== undefined) : [];
		lines.push(`  ${fmt("dim", "balance: ")}${fmt(unavailable ? "warning" : "accent", moneyAmount(usage.availableBalance, currency))}${detail.length ? fmt("dim", ` · ${detail.join(" · ")}`) : ""}`);
	}
	if (usage.error) lines.push(`  ${fmt("warning", sanitizeDisplayText(usage.error, 120))}`);
	return lines;
}

export function minimaxFooter(usage: MinimaxAccountUsage, fmt: Fmt): string {
	if (usage.availableBalance !== undefined) {
		return fmt(usage.available === false ? "warning" : "dim", moneyAmount(usage.availableBalance, usage.currency));
	}
	return usage.error ? fmt("warning", "error") : "";
}

// ───────── Xiaomi Accounting ─────────

export function renderXiaomi(usage: XiaomiUsage, fmt: Fmt): string[] {
	const unavailable = usage.available === false;
	const lines = sectionLines(fmt, "Xiaomi", unavailable ? "warning" : "accent", unavailable ? "— balance too low" : "");
	if (usage.availableBalance !== undefined) {
		const currency = usage.currency ?? "CNY";
		// A plain cash wallet is fully described by its total; the split is shown only when it adds information.
		const hasBreakdown = (usage.giftBalance ?? 0) > 0
			|| (usage.creditAvailable ?? 0) > 0
			|| (usage.frozenBalance ?? 0) > 0
			|| (usage.cashBalance ?? 0) < 0;
		const detail = hasBreakdown ? [
			usage.cashBalance !== undefined ? `cash ${moneyAmount(usage.cashBalance, currency)}` : undefined,
			usage.giftBalance !== undefined && usage.giftBalance > 0 ? `gift ${moneyAmount(usage.giftBalance, currency)}` : undefined,
			usage.creditAvailable !== undefined && usage.creditAvailable > 0 ? `credit ${moneyAmount(usage.creditAvailable, currency)}` : undefined,
			usage.frozenBalance !== undefined && usage.frozenBalance > 0 ? `frozen ${moneyAmount(usage.frozenBalance, currency)}` : undefined,
		].filter((part): part is string => part !== undefined) : [];
		lines.push(`  ${fmt("dim", "balance: ")}${fmt(unavailable ? "warning" : "accent", moneyAmount(usage.availableBalance, currency))}${detail.length ? fmt("dim", ` · ${detail.join(" · ")}`) : ""}`);
	}
	if (usage.error) lines.push(`  ${fmt("warning", sanitizeDisplayText(usage.error, 120))}`);
	return lines;
}

export function xiaomiFooter(usage: XiaomiUsage, fmt: Fmt): string {
	if (usage.availableBalance !== undefined) {
		return fmt(usage.available === false ? "warning" : "dim", moneyAmount(usage.availableBalance, usage.currency ?? "CNY"));
	}
	return usage.error ? fmt("warning", "error") : "";
}

// ───────── Report Builder ─────────

interface UsageReportOptions {
	fmt: Fmt;
	bold: (text: string) => string;
	useColor: boolean;
}

/** Collect every rendered window row so one measured layout fits all sections. */
function reportWindowLayout(snapshot: UsageSnapshot): WindowLayout {
	const windows: UsageWindowLine[] = [];
	if (snapshot.codex) windows.push(...codexWindows(snapshot.codex));
	if (snapshot.openai?.source === "codex_cli" && snapshot.openai.usage) windows.push(...codexWindows(snapshot.openai.usage));
	if (snapshot.anthropic) windows.push(...anthropicWindows(snapshot.anthropic));
	if (snapshot.copilot) windows.push(...copilotWindows(snapshot.copilot));
	if (snapshot.go) windows.push(...subscriptionWindows(snapshot.go));
	for (const usage of snapshot.minimax ?? []) {
		if (usage.kind === "token-plan" && usageHasData(usage)) windows.push(...subscriptionWindows(usage));
	}
	for (const subscription of snapshot.subscriptions) {
		if (usageHasData(subscription)) windows.push(...subscriptionWindows(subscription));
	}
	return windowLayout(windows);
}

function buildUsageReportLines(snapshot: UsageSnapshot, opts: UsageReportOptions): string[] {
	const { fmt, bold, useColor } = opts;
	const lines: string[] = [];
	const layout = reportWindowLayout(snapshot);

	lines.push(bold(fmt("accent", "⚡ Usage Limits (used %)")));

	if (snapshot.codex) lines.push(...renderCodexWindows(snapshot.codex, fmt, useColor, layout));
	if (snapshot.openai?.source === "codex_cli" && snapshot.openai.usage) {
		lines.push(...renderCodexWindows(snapshot.openai.usage, fmt, useColor, layout, "OpenAI (data from codex cli)"));
	} else if (snapshot.openai?.source === "web") {
		lines.push(...renderOpenAIWeb(snapshot.openai.url ?? OPENAI_USAGE_SETTINGS_URL, fmt));
	}
	if (snapshot.anthropic) lines.push(...renderAnthropicWindows(snapshot.anthropic, fmt, useColor, layout));
	if (snapshot.copilot) lines.push(...renderCopilotWindows(snapshot.copilot, fmt, useColor, layout));
	if (snapshot.go) lines.push(...renderGoWindows(snapshot.go, fmt, useColor, layout));
	if (snapshot.openrouter) lines.push(...renderOpenRouter(snapshot.openrouter, fmt));
	if (snapshot.deepseek) lines.push(...renderDeepSeek(snapshot.deepseek, fmt));
	for (const usage of snapshot.moonshots ?? []) lines.push(...renderMoonshot(usage, fmt));
	for (const usage of snapshot.minimax ?? []) {
		if (usage.kind === "token-plan" && !usageHasData(usage)) continue;
		lines.push(...renderMinimax(usage, fmt, useColor, layout));
	}
	if (snapshot.xiaomi) lines.push(...renderXiaomi(snapshot.xiaomi, fmt));
	for (const subscription of snapshot.subscriptions) {
		if (usageHasData(subscription)) lines.push(...renderSubscriptionWindows(subscription, fmt, useColor, layout));
	}

	return lines;
}

// ───────── Inline Usage Panel ─────────

export interface UsagePanelState {
	loading: boolean;
	completed?: number;
	total?: number;
	timedOut?: boolean;
	width?: number;
}

export function buildUsagePanelLines(snapshot: UsageSnapshot, theme: Theme, state: UsagePanelState): string[] {
	const borderWidth = Math.max(1, state.width ?? 40);
	const border = theme.fg("accent", "─".repeat(borderWidth));
	const lines = [
		border,
		...buildUsageReportLines(snapshot, {
			fmt: (color, text) => theme.fg(color, text),
			bold: (text) => theme.bold(text),
			useColor: true,
		}),
	];

	if (state.loading) {
		const progress = state.total && state.total > 0
			? ` (${state.completed ?? 0}/${state.total})`
			: "";
		lines.push(theme.fg("dim", DIVIDER));
		lines.push(theme.fg("muted", `⚡ Checking usage limits...${progress}`));
	} else if (state.timedOut) {
		lines.push(theme.fg("dim", DIVIDER));
		lines.push(theme.fg("warning", "⚠ Some usage checks timed out"));
	}

	lines.push(theme.fg("dim", DIVIDER));
	lines.push(theme.fg("dim", state.loading ? "Esc close" : "Esc close · r refresh"));
	lines.push(border);
	return lines;
}

// ───────── Status Line ─────────

export function footerUsageColor(usedPercent: number): "dim" | "accent" | "warning" | "error" {
	const rounded = Math.round(clampPercent(usedPercent));
	if (rounded >= 100) return "error";
	if (rounded >= 81) return "warning";
	if (rounded >= 51) return "accent";
	return "dim";
}

interface FooterWindow {
	usedPercent?: number;
	used?: number;
	limit?: number;
	remaining?: number;
	unlimited?: boolean;
	resetAt?: number;
	resetAfterSeconds?: number;
	suffix?: string;
}

/** Compact "42%w/2h" or "15%p(45/300)/1h" summary for one usage window. */
function footerWindowSummary(window: FooterWindow & { usedPercent: number }, theme: Theme): string {
	if (window.unlimited) return theme.fg("success", "unlimited");
	if (quotaWindowIsExpired(window)) return theme.fg("dim", `--${window.suffix ?? ""}`);
	const reset = resetDuration(window.resetAt, window.resetAfterSeconds);
	const detail = windowDetail(window);
	const used = `${Math.round(clampPercent(window.usedPercent))}%${window.suffix ?? ""}${detail ? `(${detail})` : ""}`;
	return theme.fg(footerUsageColor(window.usedPercent), reset ? `${used}/${reset}` : used);
}

function firstFooterWindow(windows: FooterWindow[]): (FooterWindow & { usedPercent: number }) | undefined {
	return windows.find((window): window is FooterWindow & { usedPercent: number } => window.usedPercent !== undefined);
}

interface FooterSummary {
	limited: boolean;
	summary: string;
}

function quotaFooterSummary(
	theme: Theme,
	window: (FooterWindow & { usedPercent: number }) | undefined,
	status: GoModelStatus,
	retryAfterSeconds?: number,
	retryResetAt?: number,
): FooterSummary {
	const limited = status === "rate_limited" || status === "credits_error";
	if (!window) {
		const retryDuration = resetDuration(retryResetAt, retryAfterSeconds);
		if (limited && retryDuration) {
			return { limited, summary: theme.fg("warning", `⏳/${retryDuration}`) };
		}
		return { limited, summary: theme.fg("dim", statusIcon(status)) };
	}
	return { limited, summary: footerWindowSummary(window, theme) };
}

function codexFooterSummary(codex: CodexUsage, theme: Theme): FooterSummary {
	const limited = codex.rateLimited;
	const candidates: Array<{ window: FooterWindow & { usedPercent: number }; minutes: number; order: number }> = [];
	if (codex.primaryUsedPercent !== undefined) {
		candidates.push({
			window: {
				usedPercent: codex.primaryUsedPercent,
				resetAt: codex.primaryResetAt,
				resetAfterSeconds: codex.primaryResetAfterSeconds,
			},
			minutes: codex.primaryWindowMinutes,
			order: 0,
		});
	}
	if (codex.secondaryUsedPercent !== undefined) {
		candidates.push({
			window: {
				usedPercent: codex.secondaryUsedPercent,
				resetAt: codex.secondaryResetAt,
				resetAfterSeconds: codex.secondaryResetAfterSeconds,
			},
			minutes: codex.secondaryWindowMinutes,
			order: 1,
		});
	}
	// Prefer the shortest reported window; unknown durations retain primary-first order.
	candidates.sort((a, b) => {
		const aMinutes = Number.isFinite(a.minutes) && a.minutes > 0 ? a.minutes : Infinity;
		const bMinutes = Number.isFinite(b.minutes) && b.minutes > 0 ? b.minutes : Infinity;
		return aMinutes === bMinutes ? a.order - b.order : aMinutes - bMinutes;
	});
	const parts: string[] = [];
	const retryDuration = resetDuration(codex.primaryResetAt, codex.primaryResetAfterSeconds);
	if (limited && codex.primaryUsedPercent === undefined && retryDuration) {
		parts.push(theme.fg("warning", `⏳/${retryDuration}`));
	}
	const window = candidates[0]?.window;
	if (window) parts.push(footerWindowSummary(window, theme));
	if (parts.length === 0) {
		return { limited, summary: theme.fg(limited ? "warning" : "dim", limited ? "⏳" : "✓") };
	}
	return { limited, summary: parts.join(theme.fg("dim", ",")) };
}

function subscriptionFooterSummary(subscription: SubscriptionUsage, theme: Theme): FooterSummary {
	const window = firstFooterWindow([
		{ ...subscription.rolling, suffix: "r" },
		{ ...subscription.weekly, suffix: "w" },
		{ ...subscription.monthly, suffix: "m" },
	]);
	return quotaFooterSummary(theme, window, subscription.status, subscription.retryAfterSeconds, subscription.retryResetAt);
}

function selectedProviderQuota(snapshot: UsageSnapshot, provider: string, theme: Theme): FooterSummary | undefined {
	if (provider === "openai-codex") {
		const codex = snapshot.codex;
		if (!codexUsageHasData(codex)) return undefined;
		return codexFooterSummary(codex, theme);
	}
	if (provider === "openai") {
		const usage = snapshot.openai;
		if (usage?.source !== "codex_cli" || !codexUsageHasData(usage.usage)) return undefined;
		return codexFooterSummary(usage.usage, theme);
	}
	if (provider === "anthropic") {
		const usage = snapshot.anthropic;
		if (!usageHasData(usage)) return undefined;
		const fiveHour = usage.fiveHour?.utilizationPercent !== undefined
			? { usedPercent: usage.fiveHour.utilizationPercent, resetAt: usage.fiveHour.resetAt, resetAfterSeconds: usage.fiveHour.resetAfterSeconds }
			: undefined;
		const weekly = usage.weekly?.utilizationPercent !== undefined
			? { usedPercent: usage.weekly.utilizationPercent, resetAt: usage.weekly.resetAt, resetAfterSeconds: usage.weekly.resetAfterSeconds }
			: undefined;
		return quotaFooterSummary(theme, fiveHour ?? weekly, usage.status, usage.retryAfterSeconds, usage.retryResetAt);
	}
	if (provider === "github-copilot") {
		const usage = snapshot.copilot;
		if (!usageHasData(usage)) return undefined;
		const window = firstFooterWindow([
			{ ...usage.premiumRequests, suffix: "p" },
			{ ...usage.requests, suffix: "r" },
		]);
		return quotaFooterSummary(theme, window, usage.status, usage.retryAfterSeconds, usage.retryResetAt);
	}
	if (provider === "opencode-go") {
		const usage = snapshot.go;
		if (!usageHasData(usage)) return undefined;
		return subscriptionFooterSummary(usage, theme);
	}
	const subscription = snapshot.subscriptions.find((usage) => usage.provider === provider);
	if (subscription) {
		if (!usageHasData(subscription)) return undefined;
		return subscriptionFooterSummary(subscription, theme);
	}
	const minimax = snapshot.minimax?.find((usage) => usage.provider === provider);
	if (minimax?.kind === "token-plan") {
		if (!usageHasData(minimax)) return undefined;
		return subscriptionFooterSummary(minimax, theme);
	}
	return undefined;
}

function selectedProviderBalance(snapshot: UsageSnapshot, provider: string, fmt: Fmt): string | undefined {
	switch (provider) {
		case "openrouter": {
			const usage = snapshot.openrouter;
			const credit = usage?.creditRemaining;
			if (credit !== undefined && Number.isFinite(credit)) {
				return fmt(credit <= 0 ? "error" : "dim", moneyAmount(credit, "USD"));
			}
			return usage?.error ? fmt("warning", "error") : undefined;
		}
		case "deepseek": {
			const usage = snapshot.deepseek;
			if (usage?.amount !== undefined && Number.isFinite(usage.amount)) {
				return fmt(usage.available === false ? "warning" : "dim", moneyAmount(usage.amount, usage.currency ?? "CNY"));
			}
			return usage?.error ? fmt("warning", "error") : undefined;
		}
		case "xiaomi": {
			const usage = snapshot.xiaomi;
			if (usage?.availableBalance !== undefined && Number.isFinite(usage.availableBalance)) {
				return fmt(usage.available === false ? "warning" : "dim", moneyAmount(usage.availableBalance, usage.currency ?? "CNY"));
			}
			return usage?.error ? fmt("warning", "error") : undefined;
		}
		default: {
			const moonshot = snapshot.moonshots?.find((usage) => usage.provider === provider);
			if (moonshot) {
				if (moonshot.availableBalance !== undefined && Number.isFinite(moonshot.availableBalance)) {
					return fmt(moonshot.available === false ? "warning" : "dim", moneyAmount(moonshot.availableBalance, moonshot.currency));
				}
				return moonshot.error ? fmt("warning", "error") : undefined;
			}
			const minimax = snapshot.minimax?.find((usage) => usage.provider === provider);
			if (minimax?.kind === "account-balance") {
				if (minimax.availableBalance !== undefined && Number.isFinite(minimax.availableBalance)) {
					return fmt(minimax.available === false ? "warning" : "dim", moneyAmount(minimax.availableBalance, minimax.currency));
				}
				return minimax.error ? fmt("warning", "error") : undefined;
			}
			return undefined;
		}
	}
}

export function updateFooterStatus(
	ctx: UsageContext,
	snapshot: UsageSnapshot,
	provider: string | undefined = ctx.model?.provider,
): void {
	if (!ctx.hasUI) return;

	if (!provider) {
		ctx.ui.setStatus("pi-usage", undefined);
		return;
	}

	const theme = ctx.ui.theme;
	const fmt: Fmt = (color, text) => theme.fg(color, text);
	const quota = selectedProviderQuota(snapshot, provider, theme);
	if (quota) {
		const prefix = quota.limited
			? `${fmt("warning", "ran out")}${fmt("dim", ", ")}`
			: "";
		ctx.ui.setStatus("pi-usage", `${fmt("dim", `${provider}:`)}${prefix}${quota.summary}`);
		return;
	}
	const balance = selectedProviderBalance(snapshot, provider, fmt);
	if (balance) {
		ctx.ui.setStatus("pi-usage", `${fmt("dim", `${provider}:`)}${balance}`);
	} else {
		ctx.ui.setStatus("pi-usage", undefined);
	}
}

// ───────── Data Presence Guards ─────────

export function codexUsageHasData(codex: CodexUsage | undefined): codex is CodexUsage {
	return codex !== undefined && (codex.error === undefined || codex.rateLimited);
}

/** True when a provider is configured (anything but no_key). */
export function usageHasData<T extends { status: GoModelStatus }>(usage: T | undefined): usage is T {
	return usage !== undefined && usage.status !== "no_key";
}

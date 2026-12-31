import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { CHECK_TIMEOUT_MS } from "./src/config.ts";
import {
	checkXiaomiUsage,
	getXiaomiAuth,
	parseXiaomiBalance,
	parseXiaomiCreditsPayload,
	parseXiaomiPlan,
	parseXiaomiUtcTimestamp,
	XIAOMI_BALANCE_URL,
	XIAOMI_TOKEN_PLAN_CREDITS_PATH,
	XIAOMI_TOKEN_PLAN_CREDITS_URLS,
} from "./src/xiaomi.ts";
import { checkSubscriptionUsageApi } from "./src/subscription-usage.ts";
import { SUBSCRIPTION_PROVIDERS } from "./src/subscriptions.ts";
import {
	buildUsagePanelLines,
	updateFooterStatus,
	renderXiaomi,
	xiaomiFooter,
} from "./src/render.ts";
import type { UsageContext, XiaomiUsage } from "./src/types.ts";

const plain = (_color: string, text: string): string => text;

const creditsFixture = {
	object: "token_plan",
	plan_code: "mimo-pro",
	period: { start_at: "2026-10-01 00:00:00", end_at: "2026-11-01 00:00:00" },
	quota: { total_credits: 1_000, used_credits: 250, remaining_credits: 750 },
	auto_renew: true,
	claw_enabled: false,
};

test("Xiaomi balance parses string amounts and records availability", () => {
	const balance = parseXiaomiBalance({
		object: "balance",
		is_available: true,
		balance_infos: [{
			currency: "CNY",
			cash_balance: "80.50",
			gift_balance: "20.00",
			frozen_balance: "1.00",
			credit_limit: "500.00",
			credit_available: "380.00",
			total_available: "480.50",
		}],
	});
	assert.deepEqual(balance, {
		availableBalance: 480.5,
		currency: "CNY",
		cashBalance: 80.5,
		giftBalance: 20,
		frozenBalance: 1,
		creditAvailable: 380,
		available: true,
	});
	const minimal = parseXiaomiBalance({ balance_infos: [{ total_available: "0.00" }] });
	assert.deepEqual(minimal, {
		availableBalance: 0,
		currency: "CNY",
		cashBalance: undefined,
		giftBalance: undefined,
		frozenBalance: undefined,
		creditAvailable: undefined,
		available: false,
	});
	assert.equal(parseXiaomiBalance({ is_available: true, balance_infos: [{ currency: "usd", total_available: "5" }] })?.currency, "USD");
	assert.equal(parseXiaomiBalance({ is_available: true, balance_infos: [{ total_available: "-3.25" }] })?.availableBalance, -3.25);
});

test("Xiaomi balance keeps hostile and malformed entries from becoming amounts", () => {
	for (const bad of [
		undefined, null, [], {}, { balance_infos: [] }, { balance_infos: [{}] },
		{ balance_infos: [{ total_available: "NaN" }] },
		{ balance_infos: [{ total_available: "0x10" }] },
		{ balance_infos: [{ total_available: "1e3" }] },
		{ balance_infos: [{ total_available: true }] },
		{ balance_infos: [{ total_available: [100] }] },
	]) {
		assert.equal(parseXiaomiBalance(bad), undefined);
	}
	// Entries without a usable total are skipped instead of reporting a zero balance.
	assert.equal(parseXiaomiBalance({
		balance_infos: [{ total_available: "NaN" }, { total_available: "2.00" }],
	})?.availableBalance, 2);
	const hostile = parseXiaomiBalance({
		balance_infos: [{ currency: "\u001b[31mCNY", total_available: "5.00", gift_balance: "\u001b[32m3.00" }],
	});
	assert.equal(hostile?.currency, "CNY");
	assert.equal(hostile?.giftBalance, undefined);
	assert.equal(parseXiaomiBalance({ balance_infos: [{ total_available: "5.00" }] })?.available, false);
});

test("Xiaomi timestamps parse as UTC and reject malformed dates", () => {
	assert.equal(parseXiaomiUtcTimestamp("2026-10-31 23:59:59"), Date.UTC(2026, 9, 31, 23, 59, 59) / 1000);
	assert.equal(parseXiaomiUtcTimestamp("2026-10-31T23:59:59Z"), Date.UTC(2026, 9, 31, 23, 59, 59) / 1000);
	assert.equal(parseXiaomiUtcTimestamp(" 2026-01-01 00:00:00 "), Date.UTC(2026, 0, 1) / 1000);
	for (const bad of [
		undefined, null, 1_800_000_000, "", "now",
		"2026-10-31", "2026-10-31 23:59", "2026-02-31 00:00:00",
		"2026-13-01 00:00:00", "2026-10-31 24:00:00", "2026-10-31 23:59:60",
		"2026-10-31T23:59:59+08:00", "0020-01-01 00:00:00", "2026-10-31 23:59:59.500",
	]) {
		assert.equal(parseXiaomiUtcTimestamp(bad), undefined, `accepted ${JSON.stringify(bad)}`);
	}
});

test("Xiaomi credits map one billing period onto its matching quota window", () => {
	const windows = parseXiaomiCreditsPayload(creditsFixture);
	assert.deepEqual(windows, {
		monthly: {
			usedPercent: 25,
			remainingPercent: 75,
			limit: 1000,
			used: 250,
			remaining: 750,
			resetAt: Date.UTC(2026, 10, 1) / 1000,
		},
	});

	// Window kind follows the period length (kimi.ts convention).
	assert.ok(parseXiaomiCreditsPayload({
		period: { start_at: "2026-10-01 00:00:00", end_at: "2026-10-01 06:00:00" },
		quota: { total_credits: 10, used_credits: 1 },
	})?.rolling);
	assert.ok(parseXiaomiCreditsPayload({
		period: { start_at: "2026-10-01 00:00:00", end_at: "2026-10-08 00:00:00" },
		quota: { total_credits: 10, used_credits: 1 },
	})?.weekly);
	// Unknown or inverted periods stay usable as the plan's long window.
	assert.ok(parseXiaomiCreditsPayload({ quota: { total_credits: 10, used_credits: 1 } })?.monthly);
	assert.ok(parseXiaomiCreditsPayload({
		period: { start_at: "2026-11-01 00:00:00", end_at: "2026-10-01 00:00:00" },
		quota: { total_credits: 10, used_credits: 1 },
	})?.monthly);
	assert.equal(parseXiaomiCreditsPayload({
		period: { start_at: "not a date", end_at: "also not a date" },
		quota: { total_credits: 10, used_credits: 1 },
	})?.monthly?.resetAt, undefined);
});

test("Xiaomi credits derive missing counters and never report spare quota from malformed ones", () => {
	// A malformed counter must not discard the still-valid one.
	assert.deepEqual(parseXiaomiCreditsPayload({ quota: { total_credits: 100, used_credits: "NaN", remaining_credits: 25 } })?.monthly, {
		usedPercent: 75,
		remainingPercent: 25,
		limit: 100,
		used: 75,
		remaining: 25,
	});
	assert.deepEqual(parseXiaomiCreditsPayload({ quota: { total_credits: "100", used_credits: "25", remaining_credits: [] } })?.monthly, {
		usedPercent: 25,
		remainingPercent: 75,
		limit: 100,
		used: 25,
	});
	// Overspending is clamped to a full window instead of a negative percent.
	assert.deepEqual(parseXiaomiCreditsPayload({ quota: { total_credits: 100, used_credits: 150, remaining_credits: 0 } })?.monthly, {
		usedPercent: 100,
		remainingPercent: 0,
		limit: 100,
		used: 150,
		remaining: 0,
	});
	for (const bad of [
		undefined, null, [], "token_plan", {}, { quota: {} },
		{ quota: { total_credits: 100 } },
		{ quota: { total_credits: 0, used_credits: 0, remaining_credits: 0 } },
		{ quota: { total_credits: "NaN", used_credits: 1 } },
		{ quota: { total_credits: 100, used_credits: "NaN", remaining_credits: "NaN" } },
		// A remaining count larger than the total cannot be reconciled with the total.
		{ quota: { total_credits: 100, used_credits: "NaN", remaining_credits: 150 } },
		{ quota: { total_credits: 100, used_credits: -1 } },
		{ quota: { total_credits: -100, used_credits: -1, remaining_credits: -1 } },
		{ quota: { total_credits: 100, used_credits: true } },
		{ quota: { total_credits: "1e3", used_credits: 1 } },
	]) {
		assert.equal(parseXiaomiCreditsPayload(bad), undefined, `accepted ${JSON.stringify(bad)}`);
	}
});

test("Xiaomi plan code is bounded display text", () => {
	assert.equal(parseXiaomiPlan(creditsFixture), "mimo-pro");
	assert.equal(parseXiaomiPlan({ plan_code: "  mimo-pro  " }), "mimo-pro");
	const hostilePlan = parseXiaomiPlan({ plan_code: "\u001b[31mmimo\u001b[0m" });
	assert.ok(hostilePlan?.includes("mimo"));
	assert.doesNotMatch(hostilePlan ?? "", /[\u0000-\u001f\u007f-\u009f\u001b]/);
	assert.equal(parseXiaomiPlan({ plan_code: "x".repeat(64) }), "x".repeat(32) + "…");
	for (const bad of [undefined, null, {}, { plan_code: 7 }, { plan_code: {} }, { plan_code: "" }, { plan_code: "   " }]) {
		assert.equal(parseXiaomiPlan(bad), undefined);
	}
});

test("Xiaomi report and footer display total and useful balance breakdown", () => {
	const usage: XiaomiUsage = {
		availableBalance: 480.5, currency: "CNY",
		cashBalance: 80.5, giftBalance: 20, frozenBalance: 1, creditAvailable: 380,
		available: true,
	};
	const report = renderXiaomi(usage, plain).join("\n");
	assert.match(report, /Xiaomi/);
	assert.match(report, /balance: ¥480\.50/);
	assert.match(report, /cash ¥80\.50/);
	assert.match(report, /gift ¥20\.00/);
	assert.match(report, /frozen ¥1\.00/);
	assert.match(report, /credit ¥380\.00/);

	// A plain cash wallet needs no breakdown.
	const cashOnly = renderXiaomi({ availableBalance: 40.41, currency: "CNY", cashBalance: 40.41, available: true }, plain).join("\n");
	assert.match(cashOnly, /balance: ¥40\.41/);
	assert.doesNotMatch(cashOnly, /cash|gift|frozen|credit/);

	const usd = renderXiaomi({ availableBalance: 9.53, currency: "USD", available: true }, plain).join("\n");
	assert.match(usd, /balance: \$9\.53/);
	assert.equal(xiaomiFooter(usage, plain), "¥480.50");
	assert.equal(xiaomiFooter({ availableBalance: 2, currency: "USD", available: true }, plain), "$2.00");
	assert.equal(xiaomiFooter({ availableBalance: 0.5, currency: "CNY", available: false }, plain), "¥0.50");
	assert.equal(xiaomiFooter({ error: "HTTP 500" }, plain), "error");
	assert.equal(xiaomiFooter({}, plain), "");

	const mockTheme = { fg: plain, bold: (text: string) => text } as any;
	assert.match(buildUsagePanelLines({ xiaomi: usage, subscriptions: [] }, mockTheme, { loading: false }).join("\n"), /Xiaomi/);
	assert.match(renderXiaomi({ availableBalance: 0.5, currency: "CNY", available: false }, plain).join("\n"), /balance too low/);

	let status: string | undefined;
	updateFooterStatus({
		hasUI: true,
		model: { provider: "xiaomi", id: "mimo-v2-flash", api: "openai-completions", baseUrl: "https://api.xiaomimimo.com/v1" },
		ui: {
			theme: { fg: plain } as never,
			setStatus: (_id: string, value?: string) => { status = value; },
		},
	} as unknown as UsageContext, { xiaomi: usage, subscriptions: [] });
	assert.equal(status, "xiaomi:¥480.50");
});

test("read-only Xiaomi balance request, origin binding, errors, and abort handling", async (t) => {
	const calls: string[] = [];
	t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		calls.push(String(url));
		assert.equal(String(url), XIAOMI_BALANCE_URL);
		assert.equal(init.method, undefined);
		assert.equal(init.body, undefined);
		assert.equal(init.redirect, "error");
		const headers = new Headers(init.headers);
		assert.equal(headers.get("authorization"), "Bearer test-key");
		assert.equal(headers.get("accept"), "application/json");
		return Response.json({
			object: "balance",
			is_available: true,
			balance_infos: [{ currency: "CNY", cash_balance: "80.50", gift_balance: "20.00", total_available: "100.50" }],
		});
	});
	const auth = { apiKey: "test-key", baseUrl: "https://api.xiaomimimo.com/v1" };
	const usage = await checkXiaomiUsage(auth);
	assert.equal(usage.availableBalance, 100.5);
	assert.equal(usage.error, undefined);
	calls.length = 0;

	// Credentials stay bound to their resolved origin; gateways get no key.
	const foreign = await checkXiaomiUsage({ ...auth, baseUrl: "https://custom.example/v1" });
	assert.match(foreign.error ?? "", /Refusing credentialed request/);
	assert.equal(calls.length, 0);

	const controller = new AbortController();
	controller.abort();
	const aborted = await checkXiaomiUsage(auth, controller.signal);
	assert.match(aborted.error ?? "", /abort/i);
	assert.equal(calls.length, 0);

	t.mock.method(globalThis, "fetch", async () => new Response("unavailable", { status: 503 }));
	assert.match((await checkXiaomiUsage(auth)).error ?? "", /HTTP 503/);
	t.mock.method(globalThis, "fetch", async () => Response.json({ error: { message: "invalid api key" } }, { status: 401 }));
	assert.match((await checkXiaomiUsage(auth)).error ?? "", /HTTP 401:.*invalid api key/);
	t.mock.method(globalThis, "fetch", async () => new Response("{}"));
	assert.match((await checkXiaomiUsage(auth)).error ?? "", /Invalid balance response/);
});

test("stalled Xiaomi balance request times out", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let requestSignal: AbortSignal | undefined;
	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		requestSignal = init.signal ?? undefined;
		return new Promise<Response>(() => {});
	});
	const pending = checkXiaomiUsage({ apiKey: "test-key", baseUrl: "https://api.xiaomimimo.com/v1" });
	await setImmediate();
	t.mock.timers.tick(CHECK_TIMEOUT_MS);
	const usage = await pending;
	assert.equal(requestSignal?.aborted, true);
	assert.match(usage.error ?? "", /timed out/i);
});

test("Xiaomi reuses resolved auth and preserves its bound origin", async () => {
	const ctx = { modelRegistry: {
		find: () => undefined,
		getProviderAuth: async (provider: string) => {
			assert.equal(provider, "xiaomi");
			return { auth: { apiKey: " key ", baseUrl: "https://custom.example/v1" }, source: "test" };
		},
	} } as unknown as UsageContext;
	assert.deepEqual(await getXiaomiAuth(ctx), { apiKey: "key", baseUrl: "https://custom.example/v1", source: "test" });
});

test("Token Plan providers read credits from their regional endpoint", async (t) => {
	let expectedUrl = "";
	t.mock.method(globalThis, "fetch", async (requestUrl: string, init: RequestInit) => {
		assert.equal(String(requestUrl), expectedUrl);
		const headers = new Headers(init.headers);
		assert.equal(headers.get("authorization"), "Bearer tp-test-key");
		return Response.json(creditsFixture);
	});
	const region = (provider: string) => SUBSCRIPTION_PROVIDERS.find((config) => config.provider === provider)!;
	for (const [provider, url] of [
		["xiaomi-token-plan-cn", XIAOMI_TOKEN_PLAN_CREDITS_URLS.cn],
		["xiaomi-token-plan-sgp", XIAOMI_TOKEN_PLAN_CREDITS_URLS.sgp],
		["xiaomi-token-plan-ams", XIAOMI_TOKEN_PLAN_CREDITS_URLS.ams],
	] as const) {
		expectedUrl = url;
		const config = region(provider);
		assert.equal(config.usageApi?.url, url);
		assert.equal(new URL(url).pathname, XIAOMI_TOKEN_PLAN_CREDITS_PATH);
		assert.ok(config.usageApi?.parse);
		assert.equal(config.usageApi?.plan, parseXiaomiPlan);

		const result = await checkSubscriptionUsageApi(config, {
			apiKey: "tp-test-key",
			baseUrl: new URL(url).origin + "/v1",
		});
		assert.equal(result.success, true);
		if (!result.success) continue;
		assert.equal(result.usage.plan, "mimo-pro");
		assert.equal(result.usage.quotaSource, "usage api");
		assert.equal(result.usage.status, "available");
		assert.equal(result.usage.monthly?.usedPercent, 25);
		assert.equal(result.usage.monthly?.resetAt, Date.UTC(2026, 10, 1) / 1000);
	}
});

test("an exhausted Token Plan is reported as rate limited", async (t) => {
	const config = SUBSCRIPTION_PROVIDERS.find((entry) => entry.provider === "xiaomi-token-plan-cn")!;
	t.mock.method(globalThis, "fetch", async () => Response.json({
		...creditsFixture,
		quota: { total_credits: 1_000, used_credits: 1_000, remaining_credits: 0 },
	}));
	const result = await checkSubscriptionUsageApi(config, {
		apiKey: "tp-test-key",
		baseUrl: "https://token-plan-cn.xiaomimimo.com/v1",
	});
	assert.equal(result.success, true);
	if (result.success) {
		assert.equal(result.usage.status, "rate_limited");
		assert.equal(result.usage.available, false);
		assert.equal(result.usage.monthly?.remainingPercent, 0);
	}
});

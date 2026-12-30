import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import type { ProviderHeaders } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { getAnthropicAuth, checkAnthropicUsage } from "./src/anthropic.ts";
import { resolveBoundProviderAuth, resolveProviderAuth } from "./src/auth.ts";
import { getCodexToken, checkCodexUsage, checkCodexUsageFromUsageApi } from "./src/codex.ts";
import { agentDir } from "./src/config.ts";
import { checkCopilotUsageFromUsageApi, getCopilotAuth } from "./src/copilot.ts";
import { bearerToken, hasCredentialHeaders, mergeProviderHeaders, mergeRequestHeaders } from "./src/headers.ts";
import { checkOpenRouterUsage, getOpenRouterAuth } from "./src/openrouter.ts";
import { checkSubscriptionProviderUsage, getSubscriptionAuth } from "./src/subscription-usage.ts";
import type { SubscriptionProviderConfig } from "./src/subscription-usage.ts";
import type { UsageContext } from "./src/types.ts";

const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const testAgentDir = mkdtempSync(join(tmpdir(), "pi-usage-auth-"));
beforeEach(() => { process.env.PI_CODING_AGENT_DIR = testAgentDir; });
after(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(testAgentDir, { recursive: true, force: true });
});

interface TestAuth {
	apiKey?: string;
	headers?: ProviderHeaders;
	baseUrl?: string;
}

function context(provider: string, auth: TestAuth, models: object[] = []): UsageContext {
	return { modelRegistry: {
		find: () => undefined,
		getProviderAuth: async (id: string) => id === provider ? { auth, source: "test" } : undefined,
		getProvider: (id: string) => id === provider ? { baseUrl: auth.baseUrl, getModels: () => models } : undefined,
	} } as unknown as UsageContext;
}

test("new openai ChatGPT credentials are not borrowed for legacy Codex monitoring", async () => {
	const ctx = context("openai", { apiKey: "new-chatgpt-token", baseUrl: "https://api.openai.com/v1" });
	assert.equal(await getCodexToken(ctx), undefined);
});

function codexPayload() {
	return { plan_type: "plus", rate_limit: { primary_window: { used_percent: 42, limit_window_seconds: 18000 } } };
}

test("request headers merge case-insensitively and honor null removals without mutating inputs", () => {
	const defaults = { Authorization: "Bearer default", "X-Remove": "default", "Content-Type": "application/json" };
	const model = { AUTHORIZATION: "Bearer model", "x-remove": "model", "X-Model": "model" };
	const resolved = { authorization: "Bearer provider", "X-REMOVE": null };
	assert.deepEqual(mergeRequestHeaders(defaults, model, resolved), {
		authorization: "Bearer provider", "content-type": "application/json", "x-model": "model",
	});
	assert.equal(defaults.Authorization, "Bearer default");
	assert.equal(model["x-remove"], "model");
	assert.equal(mergeRequestHeaders(defaults, { authorization: null }).authorization, undefined);
	assert.equal(bearerToken({ AUTHORIZATION: "bEaReR opaque-token" }), "opaque-token");
	assert.equal(bearerToken({ Authorization: "Basic opaque-token" }), undefined);
});

test("credential-header detection is case-insensitive and distinguishes routing and removals", () => {
	for (const name of ["Authorization", "AUTHORIZATION", "x-api-key", "X-API-Key", "aPi-KeY"]) {
		assert.equal(hasCredentialHeaders({ [name]: "credential" }), true);
		for (const value of [null, "", "   "]) assert.equal(hasCredentialHeaders({ [name]: value }), false);
	}
	assert.equal(hasCredentialHeaders({ Authorization: "Basic dXNlcjpwYXNz" }), true);
	assert.equal(hasCredentialHeaders({ Authorization: "Bearer model-token" }), true);
	assert.equal(hasCredentialHeaders({ "X-Route": "route", "X-Model-Secret": "routing-metadata" }), false);
	assert.equal(hasCredentialHeaders(undefined), false);
	assert.equal(hasCredentialHeaders({ Authorization: "Bearer old", authorization: null }), false);
	assert.equal(hasCredentialHeaders({ Authorization: null, authorization: "Bearer current" }), true);
});

test("shared provider header merging retains null markers and model precedence", () => {
	const shared = { Authorization: "Bearer shared", "X-Route": "shared", "x-route": "shared-lowercase" };
	const merged = mergeProviderHeaders(shared, { "X-Route": "model", AUTHORIZATION: null });
	assert.deepEqual(merged, { authorization: null, "x-route": "model" });
	assert.deepEqual(mergeRequestHeaders({ Authorization: "Bearer generated-default" }, merged), { "x-route": "model" });
	assert.equal(shared.Authorization, "Bearer shared");
	const specialName = { ["__proto__"]: "valid-header" };
	assert.deepEqual(mergeProviderHeaders(specialName), specialName);
});

test("resolved header-only auth stays bound to its origin and retains deletion markers", async () => {
	const headers = { Authorization: "Bearer gateway-token", "x-api-key": null };
	const ctx = context("anthropic", { headers, baseUrl: "https://gateway.example/anthropic" });
	assert.deepEqual(await resolveBoundProviderAuth(ctx, "anthropic"), {
		apiKey: undefined, headers, baseUrl: "https://gateway.example/anthropic", source: "test",
	});
});

test("empty or deletion-only auth is not considered configured", async () => {
	const cases: ProviderHeaders[] = [{}, { Authorization: null }, { Authorization: "   " }];
	for (const headers of cases) {
		assert.equal(await resolveProviderAuth(context("demo", { apiKey: "  ", headers }), "demo"), undefined);
	}
});

test("header-only auth requires an unambiguous HTTP origin", async () => {
	const headers = { Authorization: "Bearer gateway-token" };
	assert.equal(await resolveBoundProviderAuth(context("demo", { headers }), "demo"), undefined);
	assert.equal(await resolveBoundProviderAuth(context("demo", { headers, baseUrl: "file:///tmp/demo" }), "demo"), undefined);
	const ctx = context("demo", { headers }, [
		{ baseUrl: "https://one.example/v1" }, { baseUrl: "https://two.example/v1" },
	]);
	assert.equal(await resolveBoundProviderAuth(ctx, "demo"), undefined);
});

test("agent directory resolution matches Pi for default, absolute, relative and tilde paths", () => {
	for (const value of [undefined, "", testAgentDir, "./relative-agent", "~/pi-usage-test-agent"]) {
		if (value === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = value;
		assert.equal(agentDir(), getAgentDir());
	}
});

test("Anthropic API-key gateways resolve auth without manufacturing keys or requests", async (t) => {
	const baseUrl = "https://gateway.example/anthropic";
	const ctx = context("anthropic", {
		baseUrl,
		headers: { AUTHORIZATION: "Bearer gateway-token", "X-Gateway": "required", "x-remove": null },
	}, [{ provider: "anthropic", id: "gateway-model", api: "anthropic-messages", baseUrl }]);
	const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("must not fetch"); });
	const auth = await getAnthropicAuth(ctx);
	assert.equal(auth?.type, "api_key");
	assert.equal(auth?.headers?.["X-Gateway"], "required");
	// Plain API keys have no usage endpoint; they rely on passive headers only.
	assert.equal(await checkAnthropicUsage(auth), null);
	assert.equal(fetch.mock.callCount(), 0);
});

test("Anthropic OAuth resolved through headers keeps the free quota endpoint and extra headers", async (t) => {
	const ctx = context("anthropic", {
		baseUrl: "https://api.anthropic.com",
		headers: { Authorization: "Bearer sk-ant-oat-current", "X-Gateway": "required", "X-App": null },
	});
	t.mock.method(globalThis, "fetch", async (url: Parameters<typeof globalThis.fetch>[0], init: RequestInit) => {
		assert.equal(String(url), "https://api.anthropic.com/api/oauth/usage");
		assert.equal(init.method, undefined);
		const headers = new Headers(init.headers);
		assert.equal(headers.get("authorization"), "Bearer sk-ant-oat-current");
		assert.equal(headers.get("x-gateway"), "required");
		assert.equal(headers.get("x-app"), null);
		return Response.json({ five_hour: { utilization: 17 } });
	});
	const auth = await getAnthropicAuth(ctx);
	assert.equal(auth?.type, "oauth");
	const usage = await checkAnthropicUsage(auth);
	assert.ok(usage);
	assert.equal(usage.source, "usage_api");
});

test("Copilot resolves header-only auth without making any request", async (t) => {
	const baseUrl = "https://copilot.gateway.example";
	const ctx = context("github-copilot", {
		baseUrl, headers: { "X-Gateway-Key": "secret", Authorization: null, "x-remove": null },
	}, [{ id: "gpt-test", api: "openai-completions", baseUrl, headers: { "X-Model": "model" } }]);
	const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("must not fetch"); });
	const auth = await getCopilotAuth(ctx);
	assert.equal(auth?.baseUrl, baseUrl);
	assert.equal(auth?.headers?.["X-Gateway-Key"], "secret");
	// Without an OAuth refresh token, only passive headers supply Copilot data.
	assert.equal(auth?.oauthToken, undefined);
	assert.equal(fetch.mock.callCount(), 0);
});

test("Copilot usage API uses the stored GitHub OAuth token without extra headers", async (t) => {
	const authPath = join(testAgentDir, "auth.json");
	writeFileSync(authPath, JSON.stringify({
		"github-copilot": {
			type: "oauth",
			access: "tid=old;proxy-ep=proxy.individual.githubcopilot.com",
			refresh: "ghu-refresh-token",
			expires: 1,
		},
	}));
	try {
		const ctx = context("github-copilot", {
			baseUrl: "https://api.individual.githubcopilot.com",
			apiKey: "tid=old;proxy-ep=proxy.individual.githubcopilot.com",
			headers: { Authorization: "Bearer tid=old;proxy-ep=proxy.individual.githubcopilot.com", "X-Gateway": "secret" },
		});
		const fetch = t.mock.method(globalThis, "fetch", async (url: Parameters<typeof globalThis.fetch>[0], init: RequestInit) => {
			assert.equal(String(url), "https://api.github.com/copilot_internal/user");
			assert.equal(init.redirect, "error");
			const headers = new Headers(init.headers);
			assert.equal(headers.get("authorization"), "Bearer ghu-refresh-token");
			assert.equal(headers.get("copilot-integration-id"), null);
			assert.equal(headers.get("x-gateway"), null);
			return Response.json({
				quota_reset_date_utc: "2030-01-01T00:00:00.000Z",
				quota_snapshots: { premium_interactions: { entitlement: 1500, remaining: 468, credits_used: 1031, percent_remaining: 31.2 } },
			});
		});
		const auth = await getCopilotAuth(ctx);
		assert.equal(auth?.oauthToken, "ghu-refresh-token");
		const result = await checkCopilotUsageFromUsageApi(auth!.oauthToken!, undefined, auth!.enterpriseDomain);
		assert.ok(result.success);
		assert.equal(result.usage.source, "usage_api");
		assert.equal(result.usage.status, "available");
		assert.equal(result.usage.premiumRequests?.usedPercent, 68.8);
		assert.equal(result.usage.premiumRequests?.remainingPercent, 31.2);
		assert.equal(fetch.mock.callCount(), 1);
	} finally {
		rmSync(authPath, { force: true });
	}
});

test("dedicated subscription quota endpoints preserve header-only authentication", async (t) => {
	const config: SubscriptionProviderConfig = {
		provider: "demo", label: "Demo", shortLabel: "Demo",
		usageApi: { url: "https://gateway.example/usage", parse: () => ({ rolling: { usedPercent: 17 } }) },
	};
	const ctx = context("demo", { baseUrl: "https://gateway.example", headers: { "X-Gateway-Key": "secret", Authorization: null } });
	t.mock.method(globalThis, "fetch", async (url: Parameters<typeof globalThis.fetch>[0], init: RequestInit) => {
		assert.equal(String(url), config.usageApi!.url);
		assert.equal(init.method, undefined);
		const headers = new Headers(init.headers);
		assert.equal(headers.get("x-gateway-key"), "secret");
		assert.equal(headers.get("authorization"), null);
		return Response.json({});
	});
	const usage = await checkSubscriptionProviderUsage(config, await getSubscriptionAuth(ctx, config));
	assert.ok(usage);
	assert.equal(usage.source, "usage_api");
});

test("header-only subscription credentials cannot reach a foreign quota endpoint", async (t) => {
	const config: SubscriptionProviderConfig = {
		provider: "demo", label: "Demo", shortLabel: "Demo",
		usageApi: { url: "https://foreign.example/usage", parse: () => ({ rolling: { usedPercent: 0 } }) },
	};
	const ctx = context("demo", {
		baseUrl: "https://gateway.example", headers: { Authorization: "Bearer gateway-token" },
	}, [{ id: "foreign-model", api: "openai-completions", baseUrl: "https://foreign.example" }]);
	const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("must not fetch"); });
	const result = await checkSubscriptionProviderUsage(config, await getSubscriptionAuth(ctx, config));
	assert.ok(result);
	assert.equal(result.status, "error");
	assert.match(result.error!, /Refusing credentialed request/);
	assert.equal(fetch.mock.callCount(), 0);
});

test("OpenRouter accounting preserves header-only auth and rejects a foreign credential origin", async (t) => {
	const ctx = context("openrouter", {
		baseUrl: "https://openrouter.ai/api/v1", headers: { Authorization: "Bearer resolved-token", "X-Gateway": "required" },
	});
	const fetch = t.mock.method(globalThis, "fetch", async (url: Parameters<typeof globalThis.fetch>[0], init: RequestInit) => {
		const headers = new Headers(init.headers);
		assert.equal(headers.get("authorization"), "Bearer resolved-token");
		assert.equal(headers.get("x-gateway"), "required");
		assert.equal(init.redirect, "error");
		return String(url).endsWith("/key") ? Response.json({ data: { usage_daily: 3 } }) : new Response(null, { status: 403 });
	});
	const auth = await getOpenRouterAuth(ctx);
	assert.ok(auth);
	assert.equal((await checkOpenRouterUsage(auth)).dailySpend, 3);
	assert.equal(fetch.mock.callCount(), 2);
	assert.match((await checkOpenRouterUsage({ ...auth, baseUrl: "https://foreign.example" })).error!, /Refusing credentialed request/);
	assert.equal(fetch.mock.callCount(), 2);
});

test("Codex resolves bearer and account headers and preserves them on quota requests", async (t) => {
	const ctx = context("openai-codex", {
		baseUrl: "https://chatgpt.com/backend-api",
		headers: { Authorization: "Bearer opaque-token", "ChatGPT-Account-Id": "header-account", "X-Gateway": "required", "User-Agent": null },
	});
	const auth = await getCodexToken(ctx);
	assert.ok(auth);
	assert.equal(auth.accountId, "header-account");
	assert.equal(auth.token, "opaque-token");
	let fail = false;
	const fetch = t.mock.method(globalThis, "fetch", async (url: Parameters<typeof globalThis.fetch>[0], init: RequestInit) => {
		const headers = new Headers(init.headers);
		assert.equal(headers.get("authorization"), "Bearer opaque-token");
		assert.equal(headers.get("chatgpt-account-id"), "header-account");
		assert.equal(headers.get("x-gateway"), "required");
		assert.equal(headers.get("user-agent"), null);
		assert.equal(init.redirect, "error");
		assert.ok(String(url).endsWith("/usage"));
		return fail ? new Response(null, { status: 500 }) : Response.json(codexPayload());
	});
	assert.equal((await checkCodexUsage(auth.token, auth.accountId, undefined, auth.baseUrl, auth.headers)).primaryUsedPercent, 42);
	fail = true;
	const failed = await checkCodexUsage(auth.token, auth.accountId, undefined, auth.baseUrl, auth.headers);
	assert.equal(failed.source, "usage_api");
	assert.match(failed.error ?? "", /HTTP 500/);
	// Only the read-only usage endpoint is contacted; no model request is made.
	assert.equal(fetch.mock.callCount(), 2);
	const rejected = await checkCodexUsageFromUsageApi(auth.token, auth.accountId, undefined, "https://foreign.example", auth.headers);
	assert.equal(rejected.success, false);
	if (!rejected.success) assert.match(rejected.error, /Refusing credentialed request/);
	assert.equal(fetch.mock.callCount(), 2);
});

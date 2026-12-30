import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import type { Credential, CredentialStore } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { checkAnthropicUsage, getAnthropicAuth } from "./src/anthropic.ts";
import { checkCodexUsage, getCodexToken } from "./src/codex.ts";
import { checkOpenCodeGoUsage, getOpenCodeAuth } from "./src/opencode-go.ts";

const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
let agentDir: string;
beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "pi-usage-runtime-auth-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
});
afterEach(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(agentDir, { recursive: true, force: true });
});

async function runtimeContext(provider: string, api: string, options: {
	baseUrl?: string;
	modelBaseUrl?: string;
	modelHeaders?: Record<string, string>;
	providerHeaders?: Record<string, string>;
	apiKey?: string | null;
	credential?: Credential;
} = {}) {
	const credentials: CredentialStore = {
		read: async (id) => id === provider ? options.credential : undefined,
		list: async () => [],
		modify: async (_id, fn) => fn(undefined),
		delete: async () => {},
	};
	const runtime = await ModelRuntime.create({
		credentials, modelsPath: null, modelsStorePath: join(agentDir, "models-store.json"), refreshOnCreate: false,
	});
	const baseUrl = options.baseUrl ?? "https://gateway.example/v1";
	runtime.registerProvider(provider, {
		baseUrl,
		apiKey: options.apiKey === null ? undefined : options.apiKey ?? "provider-key",
		headers: { "X-Route": "provider-route", "X-Provider": "required", ...options.providerHeaders },
		models: [{
			id: "configured-model", name: "Configured model", api, baseUrl: options.modelBaseUrl ?? baseUrl,
			reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 64,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			headers: options.modelHeaders,
		}],
	});
	const modelRegistry = new ModelRegistry(runtime);
	const model = modelRegistry.find(provider, "configured-model");
	assert.ok(model);
	return { runtime, ctx: { modelRegistry }, model, baseUrl };
}

test("stale file-backed OAuth metadata cannot misclassify a real runtime API key", async (t) => {
	writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ anthropic: {
		type: "oauth", access: "sk-ant-oat-stale", refresh: "stale-refresh", expires: 1,
	} }));
	const { ctx } = await runtimeContext("anthropic", "anthropic-messages", { apiKey: "sk-ant-api-current" });
	const auth = await getAnthropicAuth(ctx);
	assert.equal(auth?.token, "sk-ant-api-current");
	assert.equal(auth?.type, "api_key");
	const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("must not fetch"); });
	// Plain API keys have no usage endpoint; passive headers are the only source.
	assert.equal(await checkAnthropicUsage(auth), null);
	assert.equal(fetch.mock.callCount(), 0);
});

test("a real runtime OAuth token still uses free usage even when auth.json contains an old API key", async (t) => {
	writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "old-api-key" } }));
	const { ctx } = await runtimeContext("anthropic", "anthropic-messages", {
		baseUrl: "https://api.anthropic.com", apiKey: null,
		credential: { type: "oauth", access: "sk-ant-oat-current", refresh: "refresh-token", expires: Date.now() + 3_600_000 },
	});
	const auth = await getAnthropicAuth(ctx);
	assert.equal(auth?.type, "oauth");
	const fetch = t.mock.method(globalThis, "fetch", async (url: Parameters<typeof globalThis.fetch>[0], init: RequestInit) => {
		assert.equal(String(url), "https://api.anthropic.com/api/oauth/usage");
		assert.equal(init.method, undefined);
		assert.equal(new Headers(init.headers).get("authorization"), "Bearer sk-ant-oat-current");
		return Response.json({ five_hour: { utilization: 17 } });
	});
	const usage = await checkAnthropicUsage(auth);
	assert.ok(usage);
	assert.equal(usage.source, "usage_api");
	assert.equal(fetch.mock.callCount(), 1);
});

test("real runtime Codex quota requests use provider headers without model headers", async (t) => {
	const { ctx, baseUrl } = await runtimeContext("openai-codex", "openai-codex-responses", {
		baseUrl: "https://chatgpt.com/backend-api",
		modelHeaders: { "X-Route": "model-route", "X-Model-Secret": "model-secret", Authorization: "Bearer model-token", "ChatGPT-Account-Id": "model-account" },
	});
	const provider = await ctx.modelRegistry.getProviderAuth("openai-codex");
	assert.ok(provider);
	const fetch = t.mock.method(globalThis, "fetch", async (url: Parameters<typeof globalThis.fetch>[0], init: RequestInit) => {
		assert.ok(String(url).endsWith("/wham/usage"));
		assert.equal(init.redirect, "error");
		const headers = new Headers(init.headers);
		assert.equal(headers.get("x-route"), "provider-route");
		assert.equal(headers.get("x-model-secret"), null);
		return new Response(null, { status: 500 });
	});
	const usage = await checkCodexUsage("provider-key", "provider-account", undefined, baseUrl, provider.auth.headers);
	assert.equal(usage.source, "usage_api");
	assert.match(usage.error ?? "", /HTTP 500/);
	assert.equal(fetch.mock.callCount(), 1);
});

function accountToken(accountId: unknown): string {
	const payload = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } })).toString("base64url");
	return `header.${payload}.signature`;
}

function storedCodex(access: string, accountId: unknown): void {
	writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ "openai-codex": {
		type: "oauth", access, accountId, refresh: "refresh-token", expires: Date.now() + 3_600_000,
	} }));
}

for (const sameToken of [false, true]) {
	test(`Codex uses current JWT account claims over ${sameToken ? "conflicting" : "stale"} stored metadata`, async (t) => {
		const token = accountToken("current-account");
		storedCodex(sameToken ? token : accountToken("old-account"), "old-account");
		const { ctx, baseUrl } = await runtimeContext("openai-codex", "openai-codex-responses", {
			baseUrl: "https://chatgpt.com/backend-api", apiKey: token,
		});
		const auth = await getCodexToken(ctx);
		assert.ok(auth);
		assert.equal(auth.accountId, "current-account");
		const fetch = t.mock.method(globalThis, "fetch", async (url: Parameters<typeof globalThis.fetch>[0], init: RequestInit) => {
			assert.equal(String(url), `${baseUrl}/wham/usage`);
			const headers = new Headers(init.headers);
			assert.equal(headers.get("authorization"), `Bearer ${token}`);
			assert.equal(headers.get("chatgpt-account-id"), "current-account");
			return Response.json({ rate_limit: { primary_window: { used_percent: 17 } } });
		});
		const usage = await checkCodexUsage(auth.token, auth.accountId, undefined, auth.baseUrl, auth.headers);
		assert.ok(usage);
		assert.equal(usage.source, "usage_api");
		assert.equal(fetch.mock.callCount(), 1);
	});
}

test("effective Codex account headers take precedence over JWT and stored metadata", async () => {
	const token = accountToken("jwt-account");
	storedCodex(token, "stored-account");
	const { ctx } = await runtimeContext("openai-codex", "openai-codex-responses", {
		apiKey: token, providerHeaders: { "ChatGPT-Account-Id": "selected-account" },
	});
	assert.equal((await getCodexToken(ctx))?.accountId, "selected-account");
});

test("opaque Codex tokens can use stored account metadata only for the exact active credential", async () => {
	const { ctx } = await runtimeContext("openai-codex", "openai-codex-responses", { apiKey: "opaque-current-token" });
	storedCodex("opaque-current-token", "matching-account");
	assert.equal((await getCodexToken(ctx))?.accountId, "matching-account");
	storedCodex("opaque-old-token", "old-account");
	assert.equal(await getCodexToken(ctx), undefined);
});

test("malformed or empty JWT account claims cannot become Codex request headers", async () => {
	for (const accountId of [null, 17, {}, ["account"], "", "  "]) {
		const { ctx } = await runtimeContext("openai-codex", "openai-codex-responses", { apiKey: accountToken(accountId) });
		assert.equal(await getCodexToken(ctx), undefined);
	}
});

test("invalid stored account metadata is rejected even when the opaque token matches", async () => {
	const { ctx } = await runtimeContext("openai-codex", "openai-codex-responses", { apiKey: "opaque-token" });
	for (const accountId of [null, 17, {}, ["account"], "", "  "]) {
		storedCodex("opaque-token", accountId);
		assert.equal(await getCodexToken(ctx), undefined);
	}
});

test("an unrelated model-token override never reaches the Codex quota request", async (t) => {
	const { ctx, baseUrl } = await runtimeContext("openai-codex", "openai-codex-responses", {
		baseUrl: "https://chatgpt.com/backend-api", apiKey: accountToken("provider-account"),
		modelHeaders: { Authorization: "Bearer unrelated-opaque-model-token" },
	});
	const auth = await getCodexToken(ctx);
	assert.ok(auth);
	const fetch = t.mock.method(globalThis, "fetch", async (url: Parameters<typeof globalThis.fetch>[0], init: RequestInit) => {
		assert.equal(String(url), `${baseUrl}/wham/usage`);
		const headers = new Headers(init.headers);
		assert.equal(headers.get("authorization"), `Bearer ${auth.token}`);
		assert.equal(headers.get("chatgpt-account-id"), "provider-account");
		return new Response(null, { status: 500 });
	});
	const result = await checkCodexUsage(auth.token, auth.accountId, undefined, auth.baseUrl, auth.headers);
	assert.equal(result.source, "usage_api");
	assert.equal(fetch.mock.callCount(), 1);
});

test("real opencode-go usage API retains explicitly shared credentials without model headers", async (t) => {
	const oldKey = process.env.OPENCODE_API_KEY;
	delete process.env.OPENCODE_API_KEY;
	t.after(() => {
		if (oldKey === undefined) delete process.env.OPENCODE_API_KEY;
		else process.env.OPENCODE_API_KEY = oldKey;
	});
	const { ctx, runtime } = await runtimeContext("opencode-go", "openai-completions", {
		baseUrl: "https://opencode.ai/zen/go/v1", apiKey: null,
		modelHeaders: { "X-Route": "model-route", "X-Model-Secret": "model-secret" },
	});
	runtime.registerProvider("opencode", {
		baseUrl: "https://opencode.ai/zen/v1", apiKey: "shared-key", models: [],
		headers: { Authorization: "Bearer shared-key", "X-Shared": "required", "X-Route": "shared-route" },
	});
	const auth = await getOpenCodeAuth(ctx);
	assert.ok(auth);
	assert.equal(auth.fallbackProvider, "opencode");
	const fetch = t.mock.method(globalThis, "fetch", async (url: Parameters<typeof globalThis.fetch>[0], init: RequestInit) => {
		assert.equal(String(url), "https://opencode.ai/inference/go/v1/usage");
		assert.equal(init.redirect, "error");
		const headers = new Headers(init.headers);
		assert.equal(headers.get("authorization"), "Bearer shared-key");
		assert.equal(headers.get("x-shared"), "required");
		assert.equal(headers.get("x-route"), "shared-route");
		assert.equal(headers.get("x-model-secret"), null);
		return Response.json({ usage: { rolling: { status: "ok", percent: 10 } } });
	});
	const usage = await checkOpenCodeGoUsage(auth);
	assert.equal(usage.status, "available");
	assert.equal(usage.source, "usage_api");
	assert.equal(usage.rolling?.usedPercent, 10);
	assert.equal(fetch.mock.callCount(), 1);
});

import assert from "node:assert/strict";
import { mock } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionEvent, ExtensionHandler, RegisteredCommand } from "@earendil-works/pi-coding-agent";
import usageExtension from "../../index.ts";

mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1_800_000_000_000 });
const handlers = new Map<string, unknown>();
let command: RegisteredCommand["handler"] | undefined;
let footer = "";
let panel: { render(width: number): string[]; handleInput(data: string): void; dispose?(): void } | undefined;
let panelText = "";
let panelSession: Promise<void> | undefined;
let requests = 0;
let pendingResponse: Promise<Response> | undefined;
let requestSignal: AbortSignal | undefined;
const auth = { auth: {
	baseUrl: "https://chatgpt.com/backend-api",
	headers: { Authorization: "Bearer opaque-token", "ChatGPT-Account-Id": "account", "X-Gateway": "required" },
} };
let authResult: Promise<typeof auth | undefined> = Promise.resolve(auth);
const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
const pi = {
	on: (event: string, handler: unknown) => {
		handlers.set(event, handler);
		return () => { handlers.delete(event); };
	},
	registerCommand: (_name, options) => { command = options.handler; },
} satisfies Pick<ExtensionAPI, "on" | "registerCommand">;
usageExtension(pi as unknown as ExtensionAPI);
const ctx = {
	hasUI: true,
	model: { provider: "openai-codex", id: "codex-test" },
	ui: {
		theme,
		setStatus: (_id: string, text: string | undefined) => { footer = text ?? ""; },
		custom: (factory: any) => new Promise<void>((resolve) => {
			const tui = { requestRender: () => { if (panel) panelText = panel.render(80).join("\n"); } };
			const keybindings = { matches: (data: string, kb: string) => kb === "tui.select.cancel" && data === "\x1b" };
			panel = factory(tui, theme, keybindings, () => {
				panel?.dispose?.();
				panel = undefined;
				resolve();
			});
			panelText = panel!.render(80).join("\n");
		}),
	},
	modelRegistry: {
		find: () => undefined,
		getProviderAuth: (provider: string) => provider === "openai-codex" ? authResult : Promise.resolve(undefined),
		getProvider: () => undefined,
	},
} as unknown as ExtensionCommandContext;
function openPanel(): void {
	if (!panel) panelSession = command!("", ctx) as Promise<void>;
}
async function refreshNow(): Promise<void> {
	if (!panel) openPanel();
	else panel.handleInput("r");
	await setImmediate();
}
globalThis.fetch = async (url, init) => {
	requests++;
	assert.equal(String(url), "https://chatgpt.com/backend-api/wham/usage");
	const headers = new Headers(init?.headers);
	assert.equal(headers.get("authorization"), "Bearer opaque-token");
	assert.equal(headers.get("chatgpt-account-id"), "account");
	assert.equal(headers.get("x-gateway"), "required");
	requestSignal = init?.signal ?? undefined;
	if (pendingResponse) return pendingResponse;
	return Response.json({ plan_type: "plus", rate_limit: { primary_window: { used_percent: 42, limit_window_seconds: 18000 } } });
};
async function emit<E extends ExtensionEvent>(event: E): Promise<void> {
	const handler = handlers.get(event.type) as ExtensionHandler<E> | undefined;
	assert.ok(handler);
	await handler(event, ctx);
}
async function passive(percent: number): Promise<void> {
	await emit({ type: "after_provider_response", status: 200, headers: { "x-codex-primary-used-percent": String(percent) } });
}
async function activity(): Promise<void> {
	await emit({ type: "message_end", message: {
		role: "assistant", provider: "openai-codex", api: "openai-codex-responses", model: "codex-test",
		content: [], stopReason: "stop", timestamp: Date.now(),
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	} });
	mock.timers.tick(1000);
	await setImmediate();
}
try {
	assert.ok(command);
	await refreshNow();
	assert.equal(footer, "openai-codex:42%");
	assert.match(panelText, /42%/);
	assert.equal(requests, 1);

	authResult = Promise.resolve(undefined);
	await refreshNow();
	assert.equal(footer, "");
	assert.doesNotMatch(panelText, /Codex/);
	assert.equal(requests, 1, "missing auth must not send requests");

	await passive(55);
	let finishAuth!: (value: undefined) => void;
	authResult = new Promise((resolve) => { finishAuth = resolve; });
	panel!.handleInput("r");
	await setImmediate();
	await passive(65);
	finishAuth(undefined);
	await setImmediate();
	assert.equal(footer, "openai-codex:65%");
	assert.match(panelText, /65%/, "manual cleanup must not erase newer passive state");

	await emit({ type: "session_start", reason: "new" });
	authResult = Promise.resolve(undefined);
	await activity();
	assert.equal(footer, "");
	assert.doesNotMatch(panelText, /Codex/, "scheduled missing auth must clear cached usage too");

	await passive(55);
	authResult = new Promise((resolve) => { finishAuth = resolve; });
	await activity();
	await passive(65);
	finishAuth(undefined);
	await setImmediate();
	assert.equal(footer, "openai-codex:65%");
	assert.match(panelText, /65%/, "scheduled cleanup must not erase newer passive state");

	authResult = Promise.resolve(auth);
	await activity();
	assert.equal(footer, "openai-codex:42%");
	assert.match(panelText, /42%/);
	assert.equal(requests, 2, "scheduled refresh must forward resolved authentication headers");

	let finishResponse!: (response: Response) => void;
	pendingResponse = new Promise((resolve) => { finishResponse = resolve; });
	await activity();
	assert.equal(requests, 3);
	authResult = Promise.resolve(undefined);
	await refreshNow();
	assert.equal(requestSignal?.aborted, true, "logout must cancel a previously authenticated scheduled request");
	finishResponse(Response.json({ rate_limit: { primary_window: { used_percent: 42 } } }));
	await setImmediate();
	assert.equal(footer, "");
	assert.doesNotMatch(panelText, /Codex/, "a late scheduled result must not restore logged-out data");
} finally {
	await emit({ type: "session_shutdown", reason: "quit" });
	await panelSession;
	mock.timers.reset();
}

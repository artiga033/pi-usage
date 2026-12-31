import assert from "node:assert/strict";
import { mock } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionEvent, ExtensionHandler, RegisteredCommand } from "@earendil-works/pi-coding-agent";
import usageExtension from "../../index.ts";

const proactive = process.env.PI_USAGE_PROACTIVE === "true";
mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: Date.UTC(2026, 0, 31, 23, 59, 58) });
const handlers = new Map<string, unknown>();
let command: RegisteredCommand["handler"] | undefined;
let configured = true;
let requests = 0;
let footer = "";
let panel: { render(width: number): string[]; handleInput(data: string): void; dispose?(): void } | undefined;
let panelText = "";
let panelSession: Promise<void> | undefined;
const lookups: string[] = [];

globalThis.fetch = async (url, init) => {
	assert.equal(init?.body, undefined);
	requests++;
	if (String(url).endsWith("/credits")) return new Response(null, { status: 403 });
	assert.equal(String(url), "https://openrouter.ai/api/v1/key");
	return Response.json({ data: { usage_daily: 3.42, limit: 25, limit_remaining: 18.7, limit_reset: "monthly" } });
};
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
	model: { provider: "openrouter", id: "openrouter/auto" },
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
		getProviderAuth: async (provider: string) => {
			lookups.push(provider);
			return configured && provider === "openrouter"
				? { auth: { apiKey: "test-key", baseUrl: "https://openrouter.ai/api/v1" } } : undefined;
		},
	},
} as unknown as ExtensionCommandContext;
async function emit<E extends ExtensionEvent>(event: E) {
	await (handlers.get(event.type) as ExtensionHandler<E>)(event, ctx);
}
try {
	await emit({ type: "session_start", reason: "new" });
	assert.ok(command);
	panelSession = command("", ctx) as Promise<void>;
	await setImmediate();
	assert.equal(requests, 2);
	assert.equal(footer, "");
	assert.match(panelText, /key: [█░]+/);
	lookups.length = 0;
	mock.timers.tick(2000);
	await setImmediate();
	assert.equal(requests, proactive ? 4 : 2);
	assert.deepEqual(lookups, proactive ? ["openrouter"] : []);
	if (!proactive) assert.equal(footer, "");
	mock.timers.tick(1000);
	await setImmediate();
	assert.equal(requests, proactive ? 4 : 2);
	configured = false;
	panel!.handleInput("r");
	await setImmediate();
	assert.doesNotMatch(footer, /OpenRouter/);
	assert.doesNotMatch(panelText, /OpenRouter/);
} finally {
	await emit({ type: "session_shutdown", reason: "quit" });
	await panelSession;
	mock.timers.reset();
}

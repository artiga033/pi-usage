import { getAgentDir } from "@earendil-works/pi-coding-agent";

// ───────── Constants ─────────

export const CHECK_TIMEOUT_MS = 15_000;
export const MAX_BODY_BYTES = 512_000;
export const OPENAI_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
export const OPENAI_USAGE_SETTINGS_URL = "https://chatgpt.com/settings/usage";
export const ANTHROPIC_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
export const COPILOT_USAGE_URL = "https://api.github.com/copilot_internal/user";
export const KIMI_CODING_USAGE_URL = "https://api.kimi.com/coding/v1/usages";
export const OPENCODE_GO_USAGE_URL = "https://opencode.ai/inference/go/v1/usage";
export const OPENAI_CODEX_PROVIDER = "openai-codex";
export const OPENAI_PROVIDER = "openai";
export const OPENAI_DIRECT_SCOPE = "chatgpt.tokens.use.direct";
export const OPENCODE_GO_PROVIDER = "opencode-go";
export const ANTHROPIC_PROVIDER = "anthropic";
export const GITHUB_COPILOT_PROVIDER = "github-copilot";
export const AUTO_REFRESH_MINUTES = parseEnvInt("PI_USAGE_REFRESH_MIN", 30);
export const UI_REFRESH_SECONDS = parseEnvInt("PI_USAGE_UI_REFRESH_SEC", 60);
/** Minimum interval between proactive refreshes triggered by expired quota windows. */
export const EXPIRED_REFRESH_DEBOUNCE_MS = parseEnvInt("PI_USAGE_EXPIRED_REFRESH_DEBOUNCE_SEC", 300) * 1000;
export const PROACTIVE_REFRESH_ENABLED = parseEnvBool("PI_USAGE_PROACTIVE", true);
export const CODEX_RESPONSE_REFRESH_ENABLED = parseEnvBool("PI_USAGE_CODEX_RESPONSE_REFRESH", PROACTIVE_REFRESH_ENABLED);
export const CODEX_RESPONSE_REFRESH_SECONDS = parseEnvInt("PI_USAGE_CODEX_RESPONSE_REFRESH_SEC", 60);

// ───────── Env / Config Helpers ─────────

export function parseEnvInt(name: string, fallback: number): number {
	const parsed = parseInt(process.env[name] ?? "", 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function parseEnvBool(name: string, fallback: boolean): boolean {
	return parseBoolValue(process.env[name]) ?? fallback;
}

/** Override for the local Codex CLI binary used by the OpenAI fallback. */
export function codexCliBin(): string {
	return process.env.PI_USAGE_CODEX_BIN?.trim() || "codex";
}

export function codexCliTimeoutMs(): number {
	return parseEnvInt("PI_USAGE_CODEX_CLI_TIMEOUT_MS", 10_000);
}

export function codexCliFallbackEnabled(): boolean {
	return parseEnvBool("PI_USAGE_CODEX_CLI_FALLBACK", true);
}

export function parseBoolValue(value: string | undefined): boolean | undefined {
	if (value === undefined) return undefined;
	switch (value.trim().toLowerCase()) {
		case "1":
		case "true":
		case "yes":
		case "on":
			return true;
		case "0":
		case "false":
		case "no":
		case "off":
			return false;
		default:
			console.warn(`pi-usage: unrecognized boolean "${value.trim()}" in config`);
			return undefined;
	}
}

export function agentDir(): string {
	return getAgentDir();
}

export function extractAccountId(token: string): string | undefined {
	try {
		const parts = token.split(".");
		if (parts.length !== 3) return undefined;
		const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
		const accountId = payload?.["https://api.openai.com/auth"]?.chatgpt_account_id;
		return typeof accountId === "string" ? accountId.trim() || undefined : undefined;
	} catch {
		return undefined;
	}
}

export function resolveConfigValue(config: string): string | undefined {
	// Treat value as env var name, fall back to literal string.
	const resolved = process.env[config];
	return resolved !== undefined ? resolved : config;
}

# pi-usage

Usage limit checker extension for [pi coding agent](https://github.com/earendil-works/pi) — shows **Codex**, **Anthropic Claude**, **GitHub Copilot**, **OpenCode Go/Zen**, **OpenRouter**, **DeepSeek**, **Moonshot**, and **MiniMax** accounting, and other compatible subscription limits at startup so you know your limits before you start coding. Persistent widget is opt-in.

## Repository and Credits

This repository is the maintained fork at [mtrojnar/pi-usage](https://github.com/mtrojnar/pi-usage). It was forked from [timm-u/pi-usage](https://github.com/timm-u/pi-usage), created by [timm-u](https://github.com/timm-u).

[Michał Trojnara](https://github.com/mtrojnar) maintains this fork. Copyright remains with `timm-u` for original work and with Michał Trojnara for fork changes.

## Major Changes from timm-u/pi-usage

Compared with [timm-u/pi-usage](https://github.com/timm-u/pi-usage), this fork at [mtrojnar/pi-usage](https://github.com/mtrojnar/pi-usage):

### Security Changes

- Uses OpenCode Go's official usage API (`GET https://opencode.ai/inference/go/v1/usage`) instead of scraping browser auth cookies from the dashboard.
- Authentication and model discovery through pi v0.85's session-owned model registry, including provider-managed OAuth refresh and effective custom-provider base URLs.
- Provider credentials are bound to their resolved HTTP origin; proactive checks reject cross-origin endpoints and all authenticated checks reject redirects.
- No active model probing at all: usage is read only from free read-only quota/balance endpoints and from response headers of your normal messages, so the monitor never consumes tokens or quota.
- Bounded response-body reads to reduce hang and memory-exhaustion risk; incomplete bodies are rejected on timeout or cancellation even if the received prefix is parseable.
- Runtime validation of usage-endpoint JSON so malformed windows cannot masquerade as unused quota. Valid windows remain usable when optional fields are malformed.

### Functional Changes

- `PI_CODING_AGENT_DIR` support instead of assuming `~/.pi/agent`.
- `limited` status in the footer and startup notification when Codex reports `rate_limited`.
- Color-coded footer usage/reset chunks for Codex, Anthropic, GitHub Copilot, OpenCode Go/Zen, and compatible subscription providers, with labels dimmed.
- Configurable persistent widget display; default startup report includes enable instructions.
- Safer config/model handling for falsy environment values and missing OpenCode Go model cost data.
- Cancellation of unused response bodies to avoid stalled connections.

## What It Does

When pi starts up, **pi-usage** automatically:

1. **Codex** — Calls the free ChatGPT usage endpoint (no model request). It shows your:
   - **5hr window** usage percentage, when the plan exposes it
   - **Weekly window** usage percentage
   - Reset times for the available windows
   - Plan type, active limit, and credits info

2. **Anthropic Claude** — For Claude Pro/Max it calls Anthropic's free subscription usage endpoint (same OAuth token pi uses); no model request is made. It shows:
   - **5-hour window** utilization percentage
   - **Weekly (7-day) window** utilization percentage
   - Reset times for both windows
   - Whether Claude is **available** or **rate limited**
   - (API-key auth has no subscription usage endpoint; its display updates only from passive response headers)

3. **GitHub Copilot** — Calls GitHub's read-only Copilot user endpoint (`GET https://api.github.com/copilot_internal/user`) using the GitHub OAuth token from pi's auth. No model request is made. It shows:
   - **Premium-request quota percentage** and its reset time from the usage API
   - Whether Copilot models are **available**, **rate limited**, or **quota exhausted**
   - Generic request rate-limit percentages when GitHub exposes `x-ratelimit-*` headers

4. **OpenCode Go** — Calls the official OpenCode Go usage endpoint (`GET https://opencode.ai/inference/go/v1/usage`) using the same API key pi uses. No model request is made. It shows:
   - **Rolling, weekly, and monthly usage percentages** from the OpenCode Go usage API
   - Reset times for all quota windows
   - Whether Go models are **available** or **rate limited**
   - Auth/entitlement errors (e.g., HTTP 401/403 when the key is invalid or lacks an active Go subscription)

5. **OpenCode Zen and compatible subscriptions** — Supports OpenCode Zen (`opencode`), Kimi Coding, Z.AI, Z.AI Coding CN, Xiaomi Token Plan regions, and Qwen Token Plan regional/individual providers when their API keys are configured. Kimi Coding reads its dedicated usage endpoint, showing **5-hour rolling and weekly quota windows** without making a model request. Z.AI and Z.AI Coding CN read their quota monitor endpoint, showing **5-hour and weekly token quota windows** plus the plan tier. It shows:
   - Whether a provider's models are **available** or **rate limited**
   - Rolling, weekly, and monthly quota percentages from dedicated endpoints or response headers, plus plan tier details
   - Error details for quota/auth failures

6. **DeepSeek** — Uses the effective `deepseek` credential resolved through pi to read account balance from `GET https://api.deepseek.com/user/balance` without making a paid model request. It shows the total balance, plus granted and topped-up amounts when a nonzero grant is reported, and warns when the account balance is too low for API calls.

7. **Moonshot** — Uses the effective `moonshotai` or `moonshotai-cn` credential resolved through pi to read the Kimi Open Platform balance from `GET /v1/users/me/balance` without making a paid model request. It shows available balance, plus voucher and cash breakdown when useful, and warns when the available balance is too low for inference API calls.

8. **MiniMax** — Supports `minimax` and `minimax-cn`. M Plan/Token Plan API keys read 5-hour rolling and weekly quota windows from the dedicated quota endpoint without a model request. `sk-api-` pay-as-you-go keys read account balance from `GET /account/query_balance` without a model request and show available balance plus cash, voucher, credit, or owed detail when useful.

By default, results are displayed as a startup **Usage Limits** report. Only configured providers are shown; unconfigured ones are omitted. The footer status line stays updated with compact, color-coded usage/reset summaries (`17%/4.9h`, `15%p(45/300)/1h`, etc.) while labels remain dimmed. When the widget is enabled, results are displayed as a **widget above the editor** with progress bars and color-coded status instead.

## Installation

Requires pi **v0.85.0 or newer**. CI tests pi **v0.85.0** and **v1.5.0** on Node.js 22.19 and 24.

### Via pi install from npm (recommended)

```bash
pi install npm:@mtrojnar/pi-usage
```

Or add to your `settings.json`:

```json
{
  "packages": ["npm:@mtrojnar/pi-usage"]
}
```

### Via pi install from GitHub

```bash
pi install git:github.com/mtrojnar/pi-usage
```

### Manual

Clone or copy into your extensions directory:

```bash
# Global
git clone https://github.com/mtrojnar/pi-usage ~/.pi/agent/extensions/pi-usage

# Then install dependencies
cd ~/.pi/agent/extensions/pi-usage && npm install
```

## Setup

### Codex

No additional setup needed — pi-usage resolves the same effective `openai-codex` authentication as pi through the current model registry API (pi v0.85 or newer). Provider-managed OAuth refresh is reused automatically. Account selection prefers effective request headers, then the current token's JWT claims. Stored account metadata from `$PI_CODING_AGENT_DIR/auth.json` (or `~/.pi/agent/auth.json` by default) is used only when its access token exactly matches the active credential.

If you haven't set up Codex yet, run `/login openai-codex` in pi (shown as OpenAI Codex (legacy) in pi 1.5.0).

**Compatibility:** The legacy `openai-codex` provider is monitored directly through `wham/usage`. Pi's newer **Sign in with ChatGPT** flow under `/login openai` has no documented usage API, and its direct token is never sent to ChatGPT's `backend-api` endpoints. Instead, pi-usage can fall back to the locally installed Codex CLI: it starts `codex app-server` over stdio and calls `account/rateLimits/read`, which uses the Codex CLI's own login and reports the ChatGPT plan's 5-hour/weekly windows.

This fallback requires the `codex` binary on `PATH` and a Codex CLI login for the same ChatGPT account. Set `PI_USAGE_CODEX_BIN` to point at a different binary, or `PI_USAGE_CODEX_CLI_FALLBACK=false` to disable it. It reports plan-wide ChatGPT/Codex usage, not the Sign in with ChatGPT app-specific weekly cap. If the CLI is missing, not logged in, or fails to start, pi-usage falls back to a guidance-only **OpenAI** section linking to ChatGPT Settings → Usage and shows nothing in the footer. OpenAI API-key spending is not reported either.

### Anthropic Claude Pro/Max

No additional setup needed if you already use pi's Anthropic subscription login. `pi-usage` resolves effective `anthropic` authentication through pi's session-owned model registry, including provider-managed OAuth refresh. Authentication mode is determined from the effective token, not from stale entries in `auth.json`.

If you haven't set up Anthropic yet, run `/login` in pi and select the Anthropic / Claude Pro/Max provider.

Through pi, `pi-usage` also recognizes `ANTHROPIC_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, and header-based gateway authentication such as `ANTHROPIC_AUTH_TOKEN`. Resolved provider headers and same-origin model headers are preserved, including explicit header removals; gateway credentials are never sent to an official endpoint on another origin. For Claude Pro/Max (OAuth), the proactive check reads Anthropic's free subscription usage endpoint — it makes **no model request** and does not draw from your usage. For plain API keys there is no subscription usage endpoint, so pi-usage makes no active request at all and updates only from passive rate-limit response headers.

### GitHub Copilot

No additional setup needed if you already use pi's GitHub Copilot login. `pi-usage` resolves effective `github-copilot` authentication through pi's model registry, including provider-managed OAuth refresh and the account-specific base URL. Account metadata, including the enterprise domain and allowed models when available, is read from stored credentials.

The proactive check calls `GET https://api.github.com/copilot_internal/user` (or `https://api.<enterprise-domain>/copilot_internal/user` for GitHub Enterprise) with the stored GitHub OAuth token. It makes **no model request** and does not draw from your Copilot quota. If the usage endpoint fails, the error is reported without any model request; status and any exposed quota headers still update passively during normal use.

If you haven't set up Copilot yet, run `/login` in pi and select the GitHub Copilot provider.

Pi recognizes `COPILOT_GITHUB_TOKEN`; `GITHUB_COPILOT_TOKEN` is not a supported alias.

### OpenCode Go

Current pi releases include OpenCode Go as a built-in provider (`opencode-go`), so the old `pi-opencode` extension is not required.

Configure OpenCode Go the same way pi does: set the `OPENCODE_API_KEY` environment variable, or store a key in `$PI_CODING_AGENT_DIR/auth.json` (`~/.pi/agent/auth.json` by default) under `opencode-go`:

```bash
export OPENCODE_API_KEY="your-key-here"
```

```json
{
  "opencode-go": { "type": "api_key", "key": "your-key-here" }
}
```

`pi-usage` checks `$PI_CODING_AGENT_DIR/auth.json` first (`opencode-go`, then `opencode`; default `~/.pi/agent/auth.json`) and falls back to `OPENCODE_API_KEY`. The same key is used to read rolling, weekly, and monthly quota percentages from `GET https://opencode.ai/inference/go/v1/usage` — no workspace id or browser cookies are required.

### OpenCode Zen and compatible subscription providers

OpenCode Zen (`opencode`) uses the same `OPENCODE_API_KEY` as OpenCode Go. If you store the key in `$PI_CODING_AGENT_DIR/auth.json` under `opencode`, pi-usage uses that first; it can also reuse an `opencode-go` stored key. Go can likewise reuse a Zen key. Shared credentials remain bound to the source provider's HTTP origin; missing source credentials and origin changes fail closed rather than reusing a stale key. Zen has no read-only quota endpoint, so its display updates only from passive response headers.

Additional OpenAI/Anthropic-compatible subscription providers are tracked only when their keys are configured. Unconfigured providers are simply omitted from both the startup report and the widget (no "not configured" rows):

| Provider | pi provider id | Env var |
|----------|----------------|---------|
| OpenCode Zen | `opencode` | `OPENCODE_API_KEY` |
| Kimi Coding | `kimi-coding` | `KIMI_API_KEY` |
| Z.AI | `zai` | `ZAI_API_KEY` |
| Z.AI Coding CN | `zai-coding-cn` | `ZAI_CODING_CN_API_KEY` |
| Xiaomi Token Plan AMS | `xiaomi-token-plan-ams` | `XIAOMI_TOKEN_PLAN_AMS_API_KEY` |
| Xiaomi Token Plan CN | `xiaomi-token-plan-cn` | `XIAOMI_TOKEN_PLAN_CN_API_KEY` |
| Xiaomi Token Plan SGP | `xiaomi-token-plan-sgp` | `XIAOMI_TOKEN_PLAN_SGP_API_KEY` |
| Qwen Token Plan | `qwen-token-plan` | `QWEN_TOKEN_PLAN_API_KEY` |
| Qwen Token Plan CN | `qwen-token-plan-cn` | `QWEN_TOKEN_PLAN_CN_API_KEY` |
| Qwen Token Plan Individual | `qwen-token-plan-individual` | `QWEN_TOKEN_PLAN_API_KEY` |

Kimi Coding reads `https://api.kimi.com/coding/v1/usages` with Bearer authentication to show **5-hour rolling and weekly quota windows** without a model request or usage billing. Z.AI reads `https://api.z.ai/api/monitor/usage/quota/limit` and Z.AI Coding CN reads `https://open.bigmodel.cn/api/monitor/usage/quota/limit` with the raw API key in `Authorization` (no `Bearer` prefix), showing 5-hour/weekly token quota windows and plan level without a model request. When a usage endpoint fails, its error is reported — there is no fallback model request. Providers without a dedicated usage endpoint (OpenCode Zen, Xiaomi Token Plan, Qwen Token Plan) make no active requests and update only from passive response headers. Checks are skipped on auto-refresh when recent passive provider/quota signals are available and cached quota windows have not expired; bare successful responses do not defer checks.

### OpenRouter

No extra setup is needed when pi has OpenRouter configured (`openrouter`, including `OPENROUTER_API_KEY`). pi-usage reuses the session registry's effective credential and checks two read-only endpoints—never a paid model probe:

- `GET https://openrouter.ai/api/v1/key`: daily OpenRouter credit spend and the optional per-key spending cap.
- `GET https://openrouter.ai/api/v1/credits`: account credit remaining (`total_credits - total_usage`). OpenRouter currently documents this endpoint as requiring a management key. Permission failures or unavailable balance data simply omit this field; no separate management credential is requested.

Compact footer example:

```text
⚡ Codex:25%/7d │ Claude:25%/2.4h,12%/1.3d │ OpenRouter:$3.42/d,$6.30/$25/2.4h,$42.10 left
```

OpenRouter fields are daily spend, key-budget used/limit (with a countdown when known), and account credit remaining. Unavailable fields are omitted. Uncapped keys have no budget field. A cap with unknown usage displays `--/$25` without a bar. Nonzero amounts below one cent display as `<$0.01`.

The widget/report labels these as `today`, `key`, and `credit`; only a key budget with both used and limit values gets a progress bar. Budget usage comes from `limit - limit_remaining`, respecting OpenRouter's reset period and BYOK limit setting. Daily spend is OpenRouter credit usage, excluding external BYOK spend. Known daily/weekly/monthly resets use OpenRouter's documented midnight UTC boundaries (weeks start Monday); unknown reset types have no countdown. Expired daily/budget values display `--` until refreshed and trigger the usual debounced provider-only refresh when proactive checks are enabled.

Account credits are shared across keys and are distinct from the key budget. Accounting success does not assert model availability. Checks run at startup, periodically, and on `/usage`; ordinary model responses do not defer accounting refreshes. Credentials remain origin-bound, and redirects are rejected just as for other providers.

### DeepSeek

No extra setup is needed when pi has DeepSeek configured (`deepseek`, including `DEEPSEEK_API_KEY`). pi-usage reuses the session registry's effective credential and calls the read-only balance endpoint—never a paid model probe:

- `GET https://api.deepseek.com/user/balance`: account balance and availability flag. When multiple currencies are returned, CNY is preferred, otherwise the largest balance is shown. Reported numeric strings are parsed without coercion of malformed values.

The widget/report shows `DeepSeek` with `balance`, and `grant` / `top-up` detail when a nonzero grant is present. The compact footer shows `DeepSeek:¥40.41` (or `$`/currency-prefixed amounts). Accounts with `is_available: false` are marked as balance too low. Balance checks are accounting only and do not defer periodic refreshes; credentials remain origin-bound and redirects are rejected.

### Moonshot

No extra setup is needed when pi has Moonshot configured (`moonshotai` or `moonshotai-cn`, including `MOONSHOT_API_KEY`). `platform.kimi.ai` and `platform.kimi.com` keys are independent, so pi-usage uses the matching regional endpoint and currency:

- `GET https://api.moonshot.ai/v1/users/me/balance` (USD)
- `GET https://api.moonshot.cn/v1/users/me/balance` (CNY)

The widget/report shows `Moonshot AI` / `Moonshot AI CN` with `balance`, plus `voucher` and `cash` detail when a voucher balance exists or cash is negative. The compact footer shows `Moonshot:$49.59` or `Moonshot CN:¥40.41`. Accounts with available balance at or below zero are marked as balance too low. Balance checks are read-only accounting and do not defer periodic refreshes; credentials remain origin-bound and redirects are rejected.

### MiniMax

No extra setup is needed when pi has MiniMax configured (`minimax` with `MINIMAX_API_KEY`, or `minimax-cn` with `MINIMAX_CN_API_KEY`). pi-usage selects the read-only endpoint from the credential type, without probing both endpoints:

- Regular plan keys (`Authorization: Bearer`): `GET /v1/token_plan/remains` on `https://api.minimax.io` or the China origin (`https://api.minimaxi.com` / `https://api.minimax.cn`). Parses 5-hour rolling and weekly quota windows (including percentage-only payloads), selects the `general` text/coding quota row, and handles active, exhausted, and unlimited windows. If the quota endpoint fails, the error is reported without any model request.
- Pay-as-you-go `sk-api-` keys: `GET /account/query_balance` with Bearer auth. Read-only accounting shows available balance and reports cash, voucher, credit, or owed detail when applicable; no model request is ever made.

Business errors returned inside HTTP 200 (`base_resp.status_code`) are surfaced as errors. Credentials remain origin-bound and redirects are rejected; custom cross-origin gateways do not receive MiniMax credentials.

## Usage

### Automatic

Usage limits are checked automatically on startup and every 30 minutes. pi-usage also listens for normal provider response headers and updates cached Codex/Anthropic/Copilot/OpenCode Go/OpenCode Zen/compatible-provider status passively when headers expose usage or rate-limit details. Because Codex WebSocket responses do not expose those headers, pi-usage checks a 1-minute activity window: refresh Codex usage when Codex data flowed during the window, or after enough clean windows to match the normal auto-refresh interval (30 clean windows / 30 minutes by default) while idle. Cached reset countdowns in the widget and footer are re-rendered every 60 seconds. When proactive checks are enabled, an expired Anthropic, Copilot, OpenCode Go, or compatible-provider quota window also triggers an automatic refresh of that provider on a display tick, debounced independently per provider to at most once every 300 seconds by default. Unrelated providers are not checked by these expiry-triggered refreshes; startup, periodic, and manual checks retain their normal scope. Expired percentages display as `--` until refreshed. With `PI_USAGE_PROACTIVE=false`, display ticks only re-render cached data; use `/usage` to refresh manually.

By default, startup shows a one-time **Usage Limits** report plus compact footer status. Footer labels (`⚡`, `Codex`, `Claude`, `Copilot`, `Go`, `Zen`, separators) are dimmed; usage/reset chunks are color-coded by percentage. Enable the persistent widget above the editor in `~/.pi/agent/pi-usage.json`:

```json
{
  "showWidget": true
}
```

Project-local override is also supported in `.pi/pi-usage.json` after the project is trusted.

For a one-off run:

```bash
pi --usage-widget
```

If you enabled it in config and want a one-off run without the widget:

```bash
pi --no-usage-widget
```

### Manual refresh

Type `/usage` in pi to refresh the display on demand. Manual refresh still performs the full usage check even when proactive checks are disabled.

## Example Display

```
⚡ Usage Limits (used %)
────────────────────────────────────────
Codex (plus) [premium]
  5hr      ██████████░░░░░░░░░░  49%            resets in 5m
  week     ████████████░░░░░░░░  62%            resets in 3.8d
────────────────────────────────────────
✓ Anthropic (Claude Pro/Max) — available
  5hr      ███████░░░░░░░░░░░░░  36%            resets in 2h
  week     █░░░░░░░░░░░░░░░░░░░   3%            resets in 6.1d
────────────────────────────────────────
✓ GitHub Copilot — available
  premium  ███░░░░░░░░░░░░░░░░░  15% (45/300)   resets in 1h
  requests ██░░░░░░░░░░░░░░░░░░  10% (100/1000) resets in 1h
  working: gpt-5-mini
────────────────────────────────────────
✓ OpenCode Go — available
  rolling  ████░░░░░░░░░░░░░░░░  20%            resets in 3.2h
  week     ████████░░░░░░░░░░░░  40%            resets in 4.8d
  month    ████████████░░░░░░░░  60%            resets in 12.4d
  working: glm-5.1
────────────────────────────────────────
✓ OpenCode Zen — available
  working: big-pickle
```

Every percentage in the report and widget is **used percent**, stated once in the header. Window columns (label, progress bar, right-aligned percentage, optional exact counters, reset) are measured from the rendered rows at display time and rounded up to a 2-column grid, so every provider section lines up without hardcoded widths. Exact counters are shown in parentheses when the provider reports them (`(45/300)`); providers that only expose percentages omit the column content. Unlimited windows keep their row and show `unlimited` instead of a progress bar and percentage. Stale windows show `--` and `stale` instead of a percentage and reset.

Footer status shows the currently selected provider, for example:

```text
github-copilot:15%p(45/300)/1h
opencode-go:20%r/3.2h
anthropic:36%/2h
deepseek:¥40.41
```

Claude footer chunks are the 5-hour then weekly window (no suffix, like Codex). Copilot footer suffixes are `p` (premium requests) and `r` (generic requests). OpenCode Go and compatible-provider footer suffixes are `r` (rolling), `w` (week), and `m` (month). Exact counters are appended in parentheses when available, and unlimited windows render as `unlimited`. Widget progress bars and percentages turn **yellow** (>70%) or **red** (>90%). Footer chunks use: dim (`0–50%`), accent (`51–80%`), warning (`81–99%`), error (`100%`).

### Footer status format

The footer status is designed to be machine-parseable: strip ANSI escapes and parse the plain text with this grammar.

```text
status      = provider ":" payload
payload     = [ "ran out, " ] ( quota | balance | "error" )
quota       = token ( "," token )*
token       = window | "⏳" [ "/" duration ] | "✓" | "✗" | "⚠"
window      = "unlimited" | percent [ suffix ] [ "(" detail ")" ] [ "/" reset ]
percent     = digits "%" | "--"
suffix      = "p" | "r" | "w" | "m"
detail      = digits "/" digits
reset       = duration | "now"
```

- `provider` is the pi provider id (e.g. `openai-codex`, `openai`, `github-copilot`, `opencode-go`).
- Tokens are separated by `,` with no spaces.
- `"ran out, "` marks a rate-limited or credits-exhausted provider.
- Exact counters appear only inside parentheses, so `/` inside `(45/300)` never conflicts with the `/reset` separator.
- Balances use a currency-prefixed amount (`$42.10`, `¥40.41`, `<$0.01`, `-$1.00`).
- Colors are applied per token, so a parser can recover the plain grammar by stripping ANSI escapes and can recolor individual fields.

## How It Works

### Codex Rate Limits

pi-usage first calls `https://chatgpt.com/backend-api/wham/usage` with the effective OAuth token pi resolves for legacy `openai-codex` auth. This returns the plan type, available usage windows, reset times, and credits without making a model request. Windows are labeled by their reported duration because some plans expose only a weekly window in the API's primary slot.

For the new `openai` provider using Sign in with ChatGPT OAuth, pi-usage does not use the direct token with `wham/usage`. Instead, it queries the local Codex CLI's app-server JSON-RPC method `account/rateLimits/read` (via `codex app-server --listen stdio://`, with a fallback to `codex app-server`). The fallback is read-only and starts no model turn.

Display format when the Codex CLI is available:

```text
────────────────────────────────────────
OpenAI (data from codex cli) (plus)
  5hr  ████░░░░░░░░░░░░░░░░ 42%  resets in 2h
  week ███░░░░░░░░░░░░░░░░░ 15%  resets in 3d
```

Footer: `openai:42%/2h` (the source label is omitted from the compact footer).

When the Codex CLI is missing, not logged in, or cannot start, the section becomes a guidance-only fallback recommended by OpenAI's UI guidelines:

```text
────────────────────────────────────────
OpenAI
  Manage usage: https://chatgpt.com/settings/usage
```

The footer shows nothing for `openai` in this state.

If that endpoint fails, the error is reported; there is no fallback request. When Codex responses expose rate limit information via HTTP response headers, pi-usage parses them:

| Header | Description |
|--------|-------------|
| `x-codex-primary-used-percent` | 5hr window usage % |
| `x-codex-secondary-used-percent` | Weekly window usage % |
| `x-codex-primary-window-minutes` | Primary window duration |
| `x-codex-secondary-window-minutes` | Secondary window duration |
| `x-codex-primary-reset-at` | Primary reset timestamp |
| `x-codex-secondary-reset-at` | Secondary reset timestamp |
| `x-codex-plan-type` | Plan type (plus, etc.) |
| `x-codex-active-limit` | Active limit tier |
| `x-codex-credits-*` | Credit balance info |

During normal Codex model use, pi-usage passively reads the same `x-codex-*` headers from pi's `after_provider_response` extension event and updates cached values immediately. `429` responses with `retry-after` are also reflected as rate-limited status. When Codex uses WebSocket transport, response headers are unavailable, so pi-usage performs a lightweight ChatGPT usage-endpoint refresh on dirty 1-minute windows, or after enough clean windows to match the normal auto-refresh interval by default.

### Anthropic Claude

For Claude Pro/Max (OAuth), pi-usage calls Anthropic's subscription usage endpoint `https://api.anthropic.com/api/oauth/usage` with the same OAuth token pi stores for `anthropic`. This returns the plan's 5-hour and 7-day utilization and reset times **without making a model request** (so it does not draw from your usage):

```json
{
  "five_hour": { "utilization": 37, "resets_at": "2026-07-08T13:00:00+00:00" },
  "seven_day": { "utilization": 4,  "resets_at": "2026-07-14T23:00:00+00:00" }
}
```

If that endpoint is unavailable, the error is reported and the display falls back to the unified rate-limit response headers, which are read passively from pi's `after_provider_response` event during normal Claude use, so the display updates live:

| Header | Description |
|--------|-------------|
| `anthropic-ratelimit-unified-5h-utilization` | 5-hour window utilization (0..1 fraction) |
| `anthropic-ratelimit-unified-5h-reset` | 5-hour window reset timestamp |
| `anthropic-ratelimit-unified-7d-utilization` | 7-day window utilization (0..1 fraction) |
| `anthropic-ratelimit-unified-7d-reset` | 7-day window reset timestamp |
| `anthropic-ratelimit-unified-status` | Overall status (`rejected` ⇒ rate limited) |
| `retry-after` | Retry delay for `429` rate-limit responses |

For plain API-key auth there is no subscription usage endpoint, so pi-usage makes no active request; status updates come only from passive rate-limit response headers when the provider exposes them.

### GitHub Copilot

pi-usage reads the monthly premium-request quota from `https://api.github.com/copilot_internal/user` using the stored GitHub OAuth token from pi auth (`github-copilot.refresh`) with a plain `Authorization: Bearer` header. The response's `quota_snapshots.premium_interactions` supplies `entitlement` (limit), `remaining`, `credits_used` (used), `percent_remaining`, and `quota_reset_date_utc` (reset time). Enterprise logins use `https://api.<enterprise-domain>/copilot_internal/user`.

If the usage endpoint fails, the error is reported without any model request. During normal Copilot model use, status and quota windows are also read from passive response headers when available:

| Header | Description |
|--------|-------------|
| `x-ratelimit-*` | Generic request limit, remaining requests, used requests, reset time, and resource |
| `x-copilot-premium-requests-*` | Future/potential premium-request usage percentage and reset time |
| `retry-after` | Retry delay for `429` rate-limit responses |

During normal Copilot model use, successful responses passively mark Copilot as available, `429`/quota responses mark it as limited, and exposed quota headers update the footer/widget cache.

### OpenCode Go

pi-usage calls OpenCode Go's official usage endpoint (`GET https://opencode.ai/inference/go/v1/usage`) using the same Bearer API key resolved for `opencode-go` (or shared from `opencode`). The response reports `rolling` (5-hour), `weekly`, and `monthly` meters with `status` (`ok` or `rate-limited`), `percent` (0–100 used), and ISO 8601 `resetsAt`.

If the usage API fails (for example, HTTP `401` for an invalid key or HTTP `403` when the workspace lacks an active Go subscription), pi-usage reports that error directly; no model request is made as a fallback.

During normal OpenCode Go model use, successful responses passively mark the current model as available, and `429` responses mark it as rate limited. If OpenCode Go responses expose quota headers such as `x-opencode-go-rolling-used-percent`, those are parsed and used too.

### OpenCode Zen and compatible subscription providers

OpenCode Zen and the additional compatible providers share the same read-only quota plumbing:

- Resolves effective API keys or header-based authentication through pi's session-owned model registry, including configured providers and provider-managed OAuth refresh.
- Tries a dedicated quota endpoint first when configured, without making a model request. Kimi Coding's `/coding/v1/usages` maps its top-level usage to the weekly window and classifies additional windows by duration (up to 1 day: rolling, up to 8 days: weekly, longer: monthly). Z.AI/BigModel's `/api/monitor/usage/quota/limit` maps reset-sorted `TOKENS_LIMIT` entries to rolling (5-hour) and weekly windows and preserves `data.level` as the plan tier.
- When a usage endpoint fails, its error is reported — there is no fallback model request. Providers without a dedicated usage endpoint (OpenCode Zen, Xiaomi Token Plan, Qwen Token Plan) never make active requests.
- Keeps credentials bound to their resolved origin: a custom-provider key is never sent to an official quota endpoint on another origin. Usage checks reject redirects.
- Parses future/provider quota headers shaped like `x-<provider>-rolling-used-percent`, `x-<provider>-weekly-used-percent`, and `x-<provider>-monthly-reset-after-seconds`.

During normal model use, successful compatible-provider responses passively mark that provider as available, and `429`/quota responses mark it as limited.

## Configuration

Widget display uses pi-style extension config files:

- Global: `~/.pi/agent/pi-usage.json`
- Project: `.pi/pi-usage.json` (only after project trust)

```json
{ "showWidget": true }
```

| Variable | Default | Description |
|----------|---------|-------------|
| `PI_USAGE_REFRESH_MIN` | `30` | Network usage-check interval in minutes; recent passive provider/quota signals defer matching auto checks unless cached windows have expired |
| `PI_USAGE_UI_REFRESH_SEC` | `60` | Cached widget/footer re-render interval in seconds; also checks for expired windows when proactive checks are enabled |
| `PI_USAGE_EXPIRED_REFRESH_DEBOUNCE_SEC` | `300` | Minimum interval in seconds per provider between automatic refreshes triggered by expired quota windows; only applies when proactive checks are enabled |
| `PI_USAGE_PROACTIVE` | `true` | Run startup, periodic, and expired-window network checks; set `false` for passive headers plus manual `/usage` only (unless Codex response refresh is explicitly enabled) |
| `PI_USAGE_CODEX_RESPONSE_REFRESH` | same as `PI_USAGE_PROACTIVE` | Refresh Codex usage endpoint while Codex responses transfer data; useful because WebSocket transport has no usage headers |
| `PI_USAGE_CODEX_RESPONSE_REFRESH_SEC` | `60` | Codex activity-window length; dirty windows refresh usage, and clean windows produce an idle refresh after the normal auto-refresh interval |
| `PI_USAGE_CODEX_CLI_FALLBACK` | `true` | Query the local Codex CLI (`account/rateLimits/read`) for the new `openai` Sign in with ChatGPT provider; set `false` to disable |
| `PI_USAGE_CODEX_BIN` | `codex` | Codex CLI executable used by the OpenAI fallback |
| `PI_USAGE_CODEX_CLI_TIMEOUT_MS` | `10000` | Timeout in milliseconds for each Codex CLI app-server attempt |
| `PI_CODING_AGENT_DIR` | `~/.pi/agent` | pi agent directory used for `auth.json` and `pi-usage.json` lookup |
| `ANTHROPIC_OAUTH_TOKEN` | unset | Optional Anthropic OAuth token override for Claude Pro/Max checks |
| `ANTHROPIC_API_KEY` | unset | Optional Anthropic API key fallback for rate-limit checks |
| `ANTHROPIC_AUTH_TOKEN` | unset | Bearer authentication for an Anthropic gateway configured in pi; requests remain bound to its resolved origin |
| `COPILOT_GITHUB_TOKEN` | unset | GitHub Copilot token resolved through pi; OAuth login supplies the read-only usage API token |
| `OPENCODE_API_KEY` | unset | OpenCode API key used for OpenCode Go usage API and OpenCode Zen shared authentication |
| `OPENROUTER_API_KEY` | unset | OpenRouter key resolved through pi for read-only accounting checks |
| `DEEPSEEK_API_KEY` | unset | DeepSeek API key resolved through pi for read-only balance accounting |
| `KIMI_API_KEY` | unset | Kimi Coding API key for the dedicated usage endpoint |
| `ZAI_API_KEY` | unset | Z.AI API key for the dedicated quota endpoint |
| `ZAI_CODING_CN_API_KEY` | unset | Z.AI Coding CN API key for the dedicated quota endpoint |
| `MOONSHOT_API_KEY` | unset | Moonshot/Kimi Open Platform API key for read-only balance accounting |
| `MINIMAX_API_KEY` | unset | MiniMax international API key for M Plan/Token Plan quota or pay-as-you-go balance |
| `MINIMAX_CN_API_KEY` | unset | MiniMax China API key for M Plan/Token Plan quota or pay-as-you-go balance |
| `XIAOMI_TOKEN_PLAN_AMS_API_KEY` | unset | Xiaomi Token Plan AMS API key for compatible subscription tracking |
| `XIAOMI_TOKEN_PLAN_CN_API_KEY` | unset | Xiaomi Token Plan CN API key for compatible subscription tracking |
| `XIAOMI_TOKEN_PLAN_SGP_API_KEY` | unset | Xiaomi Token Plan SGP API key for compatible subscription tracking |
| `QWEN_TOKEN_PLAN_API_KEY` | unset | Qwen Token Plan international/individual API key |
| `QWEN_TOKEN_PLAN_CN_API_KEY` | unset | Qwen Token Plan CN API key |

## Development and release notes

```bash
npm ci --ignore-scripts
npm run check
npm test
npm run pack:dry-run
```

CI covers the minimum supported Pi version (0.85.0) and Pi 1.5.0. The minimum-version job installs the old `pi-server` package only as a workaround for Pi 0.85.0's upstream SDK import bug; it is not a dependency of this extension.

[CHANGELOG.md](CHANGELOG.md) is included in the npm package. Pi 1.5.0 displays new versioned entries after an update. When preparing a release, promote the `Unreleased` section to a `## [x.y.z] - YYYY-MM-DD` heading matching the package version.

## License

MIT. See [LICENSE](LICENSE).

Copyright (c) 2026 timm-u  
Copyright (c) 2026 Michał Trojnara

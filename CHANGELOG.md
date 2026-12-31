# Changelog

## [Unreleased]

### Added

- Fallback monitoring for pi's new `openai` Sign in with ChatGPT provider: query the locally installed Codex CLI app-server (`account/rateLimits/read`) for 5-hour/weekly ChatGPT plan windows, rendered as `OpenAI (data from codex cli)` with footer support for provider `openai`. When the CLI is missing, not logged in, or fails to start, show an `OpenAI` section with a `Manage usage: https://chatgpt.com/settings/usage` link and hide the footer. Requires a Codex CLI login for the same account; can be disabled with `PI_USAGE_CODEX_CLI_FALLBACK=false` or redirected with `PI_USAGE_CODEX_BIN`. The native direct token is never sent to `backend-api` endpoints.

### Changed

- Removed all active model probing: pi-usage never issues model requests anymore, so monitoring consumes no tokens or quota. Usage now updates only from free read-only quota/balance endpoints (Codex `wham/usage`, Anthropic `oauth/usage`, OpenRouter, DeepSeek, Moonshot, MiniMax, Kimi Coding, Z.AI, OpenCode Go dashboard) and from passive response headers of normal conversation messages.
- Codex, Anthropic (OAuth), and MiniMax no longer fall back to a paid model request when their usage endpoint fails; the endpoint error is reported instead.
- GitHub Copilot, Anthropic API-key auth, OpenCode Zen, Xiaomi Token Plan, and Qwen Token Plan have no read-only endpoint, so they are updated exclusively from passive response headers and simply show no data until such headers arrive.
- Removed the probe engine, probe model catalogs, and the `checked N/M models`/`available: N account models` display lines.
- Unified report/widget window format to used percentages only (`⚡ Usage Limits (used %)`): removed the redundant `used` suffix and `/ x% left` column, measured label/percentage/detail columns dynamically from rendered rows (rounded to a 2-column grid) so all provider sections align, and added exact counters in parentheses when available (Copilot, Kimi, Xiaomi, MiniMax). Unlimited windows keep their row and render as `unlimited` (including MiniMax Token Plan).
- Footer window tokens may include exact counters, e.g. `github-copilot:15%p(45/300)/1h`; the footer grammar is documented in README for machine parsing.
- Removed the startup report's `Widget disabled. Enable: ...` help line.

## [0.3.0] - 2026-12-15

### Added

- DeepSeek read-only account balance accounting.
- Moonshot/Kimi Open Platform balance accounting for `moonshotai` and `moonshotai-cn`.
- Z.AI and Z.AI Coding CN dedicated quota windows and plan tier, with fallback model probing.
- Qwen Token Plan international, CN, and individual provider coverage.
- MiniMax M Plan/Token Plan quota windows and pay-as-you-go balance accounting for `minimax` and `minimax-cn`.

### Fixed

- Sanitized provider-supplied display text and rejected non-decimal numeric strings.
- Skipped MiniMax paid probe fallback on explicit authentication/permission errors.

## [0.2.1] - 2026-11-09

### Fixed

- Support Pi 1.5.0 while retaining compatibility with Pi 0.85.0.
- Honor effective provider and model authentication, including gateway headers, custom endpoints, and shared OpenCode Go/Zen credentials, without mixing credentials or crossing their bound origins.
- Prevent stale OAuth metadata from misclassifying Anthropic API keys or selecting the wrong Codex account.
- Clear cached Codex usage after logout and prevent late refreshes from restoring it.
- Follow Pi's agent-directory resolution and correct authentication setup documentation, including the legacy-only Codex monitoring limitation.

### Added

- Packaged changelog for Pi 1.5.0 extension update notices.

## [0.2.0] - 2026-09-07

### Added

- OpenRouter daily spending, key-budget usage and resets, and optional account-credit reporting through read-only endpoints.

### Fixed

- Validate usage endpoint payloads and isolate provider failures so malformed or stalled responses cannot hide completed checks.
- Scope expired-window refreshes to affected providers and protect newer passive updates from in-flight refresh results.

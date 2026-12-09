# Changelog

## [0.2.3] - 2026-12-09

- The permission check for `python` bridge cells treats `bg(...)` (pi-rlm's background jobs) as a side effect, like `bash(...)`.
- Bundles pi-rlm 0.1.3.

## [0.2.2] - 2026-12-09

- agy publishes its quota on `globalThis[Symbol.for("pi.agy.api")]` (`protocol: 1`, `quota(maxAgeMs?)`, `thresholds()`), so other extensions can check the Gemini quota before they start an agy run.
- Bundles pi-rlm 0.1.2.

## [0.2.1] - 2026-12-09

- Source is on GitHub; releases are built and published to npm by GitHub Actions (Trusted Publishing, with provenance).

## [0.2.0] - 2026-12-09

- The MCP bridge's `python` tool runs in the REPL of [`@ymadd/pi-rlm`](https://www.npmjs.com/package/@ymadd/pi-rlm) when that package is installed, so agy and the pi model share variables and helpers. Without pi-rlm, the bridge keeps using its own private REPL.
- All user-facing messages (permission prompts and reasons) are in English.

## [0.1.0] - 2026-12-09

- First public release, split out of a personal pi-extensions repository.
- `agy/*` models over ACP (`agy acp`), the experimental `agy-api/*` mode, `/agy` status and quota, and the MCP bridge (`python`, `llm_batch`, `session_search`).
- Context usage: `usage.totalTokens` now reports the context size of the last model call in a turn, not the sum over all of agy's internal calls. The old sum made pi's context percentage far too high and triggered auto-compaction almost every turn.

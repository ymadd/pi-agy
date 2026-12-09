# pi-agy

Use Google Antigravity models in [pi](https://pi.dev) through the Antigravity CLI (`agy`).

When you pick an `agy/*` model, pi hands each turn to Antigravity over ACP (`agy acp`, one long-lived process). Antigravity works with its own tools and its own sign-in. pi shows its messages, thoughts and tool steps as they stream, and answers Antigravity's permission requests. pi does not send its tool declarations and does not run tool calls for agy, so this is task delegation, not an API proxy.

## Requirements

- pi
- Node.js 22.18 or newer
- The Antigravity CLI on your `PATH` as `agy`, already signed in. Check that `agy acp` starts.
- Optional: Python 3 for the bridge's `python` tool

## Install

pi-agy is published on npm as [`@ymadd/pi-agy`](https://www.npmjs.com/package/@ymadd/pi-agy). Install it with pi, not with `npm install`. pi installs npm packages into its own directory and supplies the pi libraries the extension needs.

```bash
# Install for your user (written to ~/.pi/agent/settings.json)
pi install npm:@ymadd/pi-agy

# Or pin a version
pi install npm:@ymadd/pi-agy@0.2.2

# Or install for the current project only (written to .pi/settings.json)
pi install -l npm:@ymadd/pi-agy
```

You can also add it to `settings.json` by hand:

```json
{
  "packages": ["npm:@ymadd/pi-agy"]
}
```

To try it for one run without changing your settings:

```bash
pi -e npm:@ymadd/pi-agy
```

Restart pi or run `/reload`, then pick a model with `/model agy/neon`. To check that the models are registered:

```bash
pi --list-models agy
```

Update or remove it:

```bash
pi update --extensions
pi remove npm:@ymadd/pi-agy
```

Optional: install [`@ymadd/pi-rlm`](https://www.npmjs.com/package/@ymadd/pi-rlm) too, so agy's `python` bridge tool shares the REPL of pi's own `python` tool (see [MCP bridge](#mcp-bridge)).

```bash
pi install npm:@ymadd/pi-rlm
```

## Models

| Model | agy model |
|---|---|
| `agy/neon` | `gemini-4-neon-<level>` (thinking low / medium / high / xhigh) |
| `agy/carbon` | `gemini-4-carbon-<level>` (low / medium / high) |
| `agy/hydrogen` | `gemini-4-hydrogen-<level>` (low / medium / high / xhigh) |
| `agy/orchestrator-neon` | `gemini-pro-orchestrator-neon` |
| `agy/orchestrator-carbon` | `gemini-pro-orchestrator` |
| `agy/orchestrator-argon` | `gemini-pro-orchestrator-argon` |
| `agy-api/neon`, `agy-api/carbon`, `agy-api/hydrogen` | Experimental. Each request is one non-interactive `agy` run that returns text and tool calls, and pi runs those tool calls itself. This works inside sub-agents and other loops, at a fixed cost of about 10 s and about 12k input tokens per turn. |

pi's thinking level picks the `<level>` suffix.

Other extensions can also use these models through `ctx.modelRegistry.streamSimple` / `completeSimple`. Such a request has no pi session id, so it runs in a throwaway agy session.

## Commands

| Command | What it does |
|---|---|
| `/agy` | Quota and connection status |
| `/agy mode <accept-edits\|plan\|default>` | ACP mode for new sessions |
| `/agy new` | Start a fresh agy session for this pi session on the next turn |
| `/agy restart` | Restart the `agy acp` process |
| `/agy doctor` | Diagnose the setup |
| `/agy log` | Recent extension log lines |

The footer shows the remaining Gemini quota while an agy model is selected.

## Permissions

pi answers Antigravity's permission requests as follows:

- **Shell commands:** a built-in rule set allows routine commands and asks you about risky ones. If a [Jev](https://typesafe.ai) classifier model is configured in pi (`typesafe/jev-latest` or a provider alias), it judges the remaining commands. Without Jev, those commands are asked about.
- **File access:** secret paths such as `.env*`, `*.pem`, `*.key`, `~/.ssh/` and pi's `auth.json` are blocked.

Classifier threshold and exclusions are set in `~/.pi/agent/jev-gate.json` (`riskThreshold`, `exclude`).

## MCP bridge

New agy sessions get a small MCP server back into pi, so agy can call these tools during its turn (they appear as `mcp_pi_*`):

- `python`: a persistent Python REPL. Cells are checked against the secret-path list and the shell rules. If [`@ymadd/pi-rlm`](https://www.npmjs.com/package/@ymadd/pi-rlm) is installed, this is the same interpreter as pi's own `python` tool, so agy and the pi model share variables, imports and the `llm()` / `session.*` helpers. Without pi-rlm, the bridge starts a private REPL.
- `llm_batch`: parallel calls to a pi model.
- `session_search`: search the current pi session transcript.

## Settings

Settings live in `~/.pi/agent/agy.json`. Every key is optional. These are the defaults:

```json
{
  "command": "agy",
  "args": ["acp"],
  "mode": "accept-edits",
  "defaultLevel": "high",
  "handoffChars": 24000,
  "minFiveHourRemaining": 0.1,
  "minWeeklyRemaining": 0.05,
  "mcpBridge": { "enabled": true, "tools": ["python", "llm_batch", "session_search"], "llmConcurrency": 8, "maxPrompts": 200 },
  "json": { "mode": "plan", "promptVia": "arg", "timeoutMs": 600000, "extraArgs": [] }
}
```

- `handoffChars`: how many characters of earlier conversation to send when agy starts a session in the middle of a pi conversation.
- `minFiveHourRemaining` / `minWeeklyRemaining`: refuse to start a turn when the remaining quota falls below this fraction. `0` turns the check off.
- `mcpBridge`: turns the bridge off or picks its tools. When this changes, existing agy session bindings rotate automatically.
- `json`: settings for the experimental `agy-api/*` mode.

Session bindings (pi session → agy session) are stored in `~/.pi/agent/agy/sessions.json`.

## Context usage

agy reports a turn's token usage as the sum over all of its internal model calls. pi-agy reports the context size of the last call as `totalTokens`, which is what pi uses for its context percentage and auto-compaction. The summed values stay in `input` / `output` / `cacheRead`.

## For extension authors

agy's quota is available to other extensions:

```ts
const agy = (globalThis as any)[Symbol.for("pi.agy.api")];
if (agy?.protocol === 1) {
  const q = await agy.quota();   // { fetchedAt, buckets: [{ id: "gemini-5h" | "gemini-weekly" | ..., remaining: 0..1, reset? }] }
  agy.thresholds();              // { minFiveHourRemaining, minWeeklyRemaining } from agy.json
}
```

## Development

pi-agy bundles part of [pi-rlm](https://github.com/ymadd/pi-rlm): the REPL kernel and helpers its MCP bridge uses. `scripts/fetch-rlm.mjs` fetches those files into `extensions/rlm/` (git-ignored) from the pi-rlm tag pinned in `package.json` (`piBuild.rlmRef`). `npm test` and `npm run build` run it first. Set `RLM_SRC=<path to a pi-rlm checkout>` to use a local checkout instead.

```bash
npm test          # node:test
npm run build     # writes the npm package to dist/
```

To release, bump `version` in `package.json`, add a `CHANGELOG.md` entry, then push a tag `v<version>`. The `Publish` workflow tests, builds `dist/` and publishes it to npm through Trusted Publishing.

## License

MIT. Includes [acorn](https://github.com/acornjs/acorn) (MIT, `extensions/rlm/vendor/acorn.LICENSE`).

/**
 * agy: Google Antigravity models in pi (`agy/neon`, `agy/carbon`, `agy/hydrogen`, `agy/orchestrator-*`).
 *
 * Selecting a model hands each turn to Antigravity over ACP (`agy acp`, one long-lived process). Antigravity
 * works with its own tools under its own sign-in; pi shows its messages, thoughts and tool steps, and answers its
 * permission requests (shell commands through jev-gate, file paths through guard's secret list). pi never sends its
 * tool declarations and never executes tool calls for agy, so this is task delegation, not an API proxy.
 *
 *   /model agy/neon                thinking level low/medium/high/xhigh → gemini-4-neon-<level>
 *   /model agy/carbon              thinking level low/medium/high → gemini-4-carbon-<level>
 *   /model agy/hydrogen            thinking level low/medium/high/xhigh → gemini-4-hydrogen-<level>
 *   /model agy/orchestrator-neon   gemini-pro-orchestrator-neon
 *   /model agy/orchestrator-carbon gemini-pro-orchestrator
 *   /model agy/orchestrator-argon  gemini-pro-orchestrator-argon
 *   /model agy-api/neon|carbon|hydrogen   experimental API-compatible mode: pi's tools are returned as tool_calls
 *                                  (fresh `agy` process every turn, fixed cost ~10s / ~12k tokens; settings: `json` in agy.json)
 *   /agy                           quota and connection status
 *   /agy new                       start a fresh agy session for this pi session on the next turn
 *   /agy restart                   restart the agy acp process
 *
 * Other extensions can use these models as processing models (`ctx.modelRegistry.streamSimple` / `completeSimple`):
 * such a request carries no pi session id, runs in a throwaway agy session and passes its system prompt through
 * ACP's systemPrompt.append.
 *
 * MCP bridge: new agy sessions of a pi session get pi's own MCP server (`mcp-bridge.ts`), so agy can call `llm_batch` and
 * `session_search` (as `mcp_pi_*`) from inside its turn. `mcpBridge` in agy.json turns it off or picks tools.
 *
 * Settings: ~/.pi/agent/agy.json (see DEFAULTS). Session bindings: ~/.pi/agent/agy/sessions.json.
 */
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { queuedDialog, waitingNote } from "../lib/permission-dialogs.ts";
import { assessCommand } from "../lib/bash-policy.ts";
import { allowedFor, askUser, decide, judge, sessionKey } from "../lib/jev-gate.ts";
import { AcpClient, type AcpPermissionRequest } from "./acp.ts";
import { BRIDGE_DEFAULTS, BridgeHost, bridgeSignature, isBridgeTool, type BridgeConfig } from "./mcp-bridge.ts";
import { Bindings } from "./bindings.ts";
import { activeContext, ContextTracker } from "./context.ts";
import { AGY_JSON_API, AGY_JSON_PROVIDER, buildJsonProviderModels, buildProviderModels } from "./models.ts";
import { checkAgyDenyRules, classifyToolCall, optionOf, pathPolicy } from "./permissions.ts";
import { bucket, describe, QuotaCache, statusText, type Quota } from "./quota.ts";
import { createAgyJsonStream, type AgyJsonConfig } from "./json-stream.ts";
import { createAgyStream, type AgyConfig, type Runtime, type TurnInfo } from "./stream.ts";

const PROVIDER = "agy";
const CONFIG_PATH = join(getAgentDir(), "agy.json");
const BINDINGS_PATH = join(getAgentDir(), "agy", "sessions.json");
const MAX_BINDINGS = 500;
const VALID_MODES = ["accept-edits", "plan", "default"] as const;
const SUBCOMMANDS = ["new", "restart", "mode", "doctor", "log"];

const DEFAULTS: AgyConfig = {
  command: "agy",
  args: ["acp"],
  mode: "accept-edits",
  modelPrefix: "gemini-4-neon",
  defaultLevel: "high",
  handoffChars: 24_000,
  minFiveHourRemaining: 0.1,
  minWeeklyRemaining: 0.05,
};

type FullConfig = AgyConfig & { mcpBridge: BridgeConfig; json?: Partial<AgyJsonConfig> };

function loadConfig(): FullConfig {
  let raw: any = {};
  try {
    const parsed = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) raw = parsed;
  } catch {}
  const b = raw.mcpBridge && typeof raw.mcpBridge === "object" ? raw.mcpBridge : {};
  const json = raw.json && typeof raw.json === "object" && !Array.isArray(raw.json) ? raw.json : undefined;
  return { ...DEFAULTS, ...raw, json, mcpBridge: { ...BRIDGE_DEFAULTS, ...b, tools: Array.isArray(b.tools) ? b.tools.map(String) : BRIDGE_DEFAULTS.tools } };
}


function saveConfigPatch(patch: Partial<AgyConfig>) {
  let existing: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) existing = raw;
  } catch {}
  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  const tmp = `${CONFIG_PATH}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...existing, ...patch }, null, 2) + "\n");
  renameSync(tmp, CONFIG_PATH);
}

function readJsonFile(file: string): unknown {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return undefined; }
}

export default function (pi: ExtensionAPI) {
  let config = loadConfig();
  const bindings = new Bindings(BINDINGS_PATH, MAX_BINDINGS);
  const tracker = new ContextTracker();
  const turns = new Map<string, TurnInfo>();
  const quota = new QuotaCache(() => config.command);
  // Other extensions (loop's pre-flight check in pi-extensions) read agy's quota through globalThis, so they work
  // whether agy is loaded from that repo or from the @ymadd/pi-agy package. Protocol 1: { quota(maxAgeMs?), thresholds() }.
  (globalThis as any)[Symbol.for("pi.agy.api")] = {
    protocol: 1,
    quota: (maxAgeMs?: number) => quota.get(maxAgeMs),
    thresholds: () => ({ minFiveHourRemaining: config.minFiveHourRemaining, minWeeklyRemaining: config.minWeeklyRemaining }),
  };
  const logLines: string[] = [];
  const log = (line: string) => { logLines.push(`${new Date().toISOString()} ${line}`); if (logLines.length > 200) logLines.shift(); };

  const remember = (ctx: ExtensionContext) => tracker.remember(ctx);

  const showStatus = (ctx = tracker.latest()) => {
    try {
      if (!ctx?.hasUI) return;
      ctx.ui.setStatus("agy", (ctx.model?.provider === PROVIDER || ctx.model?.provider === AGY_JSON_PROVIDER) ? statusText(quota.last) : undefined);
    } catch {}
  };
  const refreshQuota = (ctx = tracker.latest()) => {
    let ui = false;
    try { ui = !!ctx?.hasUI; } catch {}
    if (!ui) return; // print/JSON mode: nobody sees the footer
    quota.get(0).then(() => showStatus(ctx), (e) => log(`quota refresh failed: ${e.message ?? e}`));
  };

  // ---- permissions ----------------------------------------------------------------------------------------

  const genericAllowed = new Map<string, Set<string>>();
  const genericSetFor = (ctx: ExtensionContext) => {
    const key = sessionKey(ctx);
    let set = genericAllowed.get(key);
    if (!set) genericAllowed.set(key, (set = new Set()));
    return set;
  };

  async function askGeneric(ctx: ExtensionContext | undefined, title: string, allowKey: string, signal?: AbortSignal): Promise<boolean> {
    const live = activeContext(ctx);
    if (!live?.hasUI || signal?.aborted) return false;
    const allowed = genericSetFor(live);
    if (allowed.has(allowKey)) return true;
    const choice = await queuedDialog((waiting) => {
      if (allowed.has(allowKey)) return Promise.resolve("Allow once");
      return live.ui.select(
        `⚠️ agy: ${title}${waitingNote(waiting)}\n\nAllow?`,
        ["Block", "Allow once", "Allow for this session"],
        { signal, blockedKind: "permission" },
      );
    });
    if (choice === "Allow for this session") { allowed.add(allowKey); return true; }
    return choice === "Allow once";
  }

  async function onPermission(req: AcpPermissionRequest): Promise<string | undefined> {
    const turn = turns.get(req.sessionId);
    const deny = (why: string) => {
      log(`deny ${req.toolCall.name ?? req.toolCall.kind}: ${why}`);
      turn?.denials.push(`${req.toolCall.title ?? req.toolCall.name ?? "tool"} — ${why}`);
      try {
        if (turn?.ctx?.hasUI) turn.ctx.ui.notify(`agy: blocked — ${why}`, "warning");
      } catch {}
      return optionOf(req, false);
    };
    if (!turn) return deny("no active turn for this agy session");
    if (turn.noTools) return deny("tool-less sub-LLM call: tools are disabled");
    const { cwd, signal } = turn;
    const ctx = activeContext(turn.ctx);
    // pi's own bridge tools: they run inside pi under pi's rules, so agy may call them without asking.
    if (isBridgeTool(req.toolCall.name, config.mcpBridge)) return optionOf(req, true);
    const r = classifyToolCall(req.toolCall);

    if (r.type === "command") {
      if (!r.command) return deny("empty command");
      if (!ctx) return assessCommand(r.command, { cwd }).tier === "allow" ? optionOf(req, true) : deny(`no pi context to vet: ${r.command}`);
      if (allowedFor(ctx).has(r.command)) return optionOf(req, true);
      const d = await decide(ctx, r.command, true, cwd, signal);
      if (d.allow) { log(`allow command (${d.how}): ${r.command}`); return optionOf(req, true); }
      if (!ctx.hasUI) return deny(`${d.problem}: ${r.command}`);
      const blocked = await askUser(ctx, r.command, d.problem, { source: "agy", signal, allowNote: false });
      return blocked ? deny(blocked.reason) : optionOf(req, true);
    }
    if (r.type === "paths") {
      if (turn.readOnly && r.write) return deny("read-only run: file writes are disabled");
      const v = pathPolicy(r.paths, cwd, r.write);
      if (v.verdict === "allow") return optionOf(req, true);
      if (v.verdict === "deny") return deny(v.why);
      const key = `paths:${r.write ? "w" : "r"}:${[...r.paths].sort().join("|")}`;
      return (await askGeneric(ctx, v.why, key, signal)) ? optionOf(req, true) : deny(v.why);
    }
    if (r.type === "web") return optionOf(req, true);
    const input = JSON.stringify(req.toolCall.rawInput ?? {});
    const key = `other:${req.toolCall.name ?? req.toolCall.kind ?? r.what}`;
    return (await askGeneric(ctx, `${r.what}\n\n  ${input.length > 500 ? `${input.slice(0, 500)}…` : input}`, key, signal)) ? optionOf(req, true) : deny(r.what);
  }

  const client = new AcpClient({
    command: config.command,
    args: config.args,
    cwd: process.env.HOME,
    onPermission,
    onLog: log,
  });

  const bridge = new BridgeHost({
    config: () => config.mcpBridge,
    turnFor: (sid) => {
      const t = turns.get(sid);
      return t ? { ctx: activeContext(t.ctx), cwd: t.cwd, signal: t.signal, readOnly: Boolean(t.readOnly || config.mode === "plan") } : undefined;
    },
    vetPython: async (code, verdict, turn) => {
      const ctx = activeContext(turn.ctx);
      const cwd = turn.cwd ?? ctx?.cwd ?? process.cwd();
      if (!ctx) return { allow: false, reason: "python cell requires a pi context to vet" };
      if (allowedFor(ctx).has(code)) return { allow: true };
      if (verdict.kind === "ask") {
        if (!ctx.hasUI) return { allow: false, reason: `jev-permission-gate: blocked, ${verdict.reason}` };
        const blocked = await askUser(ctx, code, verdict.reason, { source: "agy-python", signal: turn.signal, allowNote: false });
        return blocked ? { allow: false, reason: blocked.reason } : { allow: true };
      }
      const decision = await judge(
        ctx,
        `# python REPL cell (uses: ${verdict.apis.join(", ")})\n${code}`,
        (process.env.JEV_GATE_CACHE ?? "1") !== "0",
        cwd,
        turn.signal,
        verdict.apis,
      );
      if (decision.allow) return { allow: true };
      if (!ctx.hasUI) return { allow: false, reason: `jev-permission-gate: blocked python cell, ${decision.problem}` };
      const blocked = await askUser(ctx, code, decision.problem, { source: "agy-python", signal: turn.signal, allowNote: false });
      return blocked ? { allow: false, reason: blocked.reason } : { allow: true };
    },
    log,
  });

  // ---- provider -------------------------------------------------------------------------------------------

  const rt: Runtime = {
    client,
    config: () => config,
    contextFor: (id) => tracker.forSession(id),
    getBinding: (id) => bindings.get(id),
    setBinding: (id, b) => bindings.set(id, b),
    turns,
    mcpServers: () => bridge.mcpServers(),
    bridgeSignature: () => bridgeSignature(config.mcpBridge),
    async beforeTurn() {
      const need5h = config.minFiveHourRemaining > 0;
      const needWk = config.minWeeklyRemaining > 0;
      if (!need5h && !needWk) return;
      const enforce = (q: Quota) => {
        if (need5h) {
          const h = bucket(q, "gemini-5h");
          if (h && h.remaining < config.minFiveHourRemaining) {
            throw new Error(
              `agy: only ${Math.round(h.remaining * 100)}% of the 5-hour Gemini quota is left (resets ${h.reset ? new Date(h.reset).toLocaleString() : "soon"}). ` +
              `Lower minFiveHourRemaining in ${CONFIG_PATH} to go on anyway.`,
            );
          }
        }
        if (needWk) {
          const w = bucket(q, "gemini-weekly");
          if (w && w.remaining < config.minWeeklyRemaining) {
            throw new Error(
              `agy: only ${Math.round(w.remaining * 100)}% of the weekly Gemini quota is left (resets ${w.reset ? new Date(w.reset).toLocaleString() : "soon"}). ` +
              `Lower minWeeklyRemaining in ${CONFIG_PATH} to go on anyway.`,
            );
          }
        }
      };
      // If we have a cached snapshot, judge immediately (no startup lag) and refresh stale data in the background.
      if (quota.last) {
        enforce(quota.last);
        if (Date.now() - quota.last.fetchedAt >= 5 * 60_000) {
          quota.get(5 * 60_000).then(() => showStatus(), (e) => log(`background quota refresh failed: ${(e as Error).message}`));
        }
        return;
      }
      let q: Quota;
      try { q = await quota.get(5 * 60_000); } catch (e) { log(`quota check skipped: ${(e as Error).message}`); return; }
      enforce(q);
    },
    afterTurn() { quota.invalidate(); refreshQuota(); },
    log,
  };

  pi.registerProvider(PROVIDER, {
    name: "Antigravity (agy acp)",
    baseUrl: "acp://agy",
    apiKey: "agy-local-signin",
    api: "agy-acp",
    models: buildProviderModels(),
    streamSimple: createAgyStream(rt),
  });
  pi.registerProvider(AGY_JSON_PROVIDER, {
    name: "Antigravity (agy -p, JSON tool calls)",
    baseUrl: "agy-json://agy",
    apiKey: "agy-local-signin",
    api: AGY_JSON_API,
    models: buildJsonProviderModels(),
    streamSimple: createAgyJsonStream({
      config: rt.config,
      contextFor: rt.contextFor,
      beforeTurn: rt.beforeTurn,
      afterTurn: rt.afterTurn,
      log: rt.log,
      jsonConfig: () => config.json ?? {},
    }),
  });

  // ---- events ---------------------------------------------------------------------------------------------

  pi.on("session_start", async (_e, ctx) => {
    config = loadConfig();
    remember(ctx);
    if (ctx.model?.provider === PROVIDER || ctx.model?.provider === AGY_JSON_PROVIDER) refreshQuota(ctx);
  });
  pi.on("before_agent_start", async (_e, ctx) => { remember(ctx); });
  pi.on("model_select", async (e, ctx) => {
    remember(ctx);
    if (e.model.provider === PROVIDER || e.model.provider === AGY_JSON_PROVIDER) refreshQuota(ctx);
    else if (ctx.hasUI) ctx.ui.setStatus("agy", undefined);
  });
  pi.on("session_tree", async (e, ctx) => {
    remember(ctx);
    if (e.newLeafId === e.oldLeafId) return;
    let sid: string | undefined;
    try { sid = ctx.sessionManager.getSessionId(); } catch {}
    if (sid && bindings.get(sid)) {
      bindings.set(sid, undefined);
      log(`session_tree (${e.oldLeafId ?? "root"} → ${e.newLeafId ?? "root"}): cleared agy binding for ${sid}`);
      if (ctx.hasUI && ctx.model?.provider === PROVIDER) {
        ctx.ui.notify("agy: branch changed — the next turn will start a fresh Antigravity session.", "info");
      }
    }
  });
  pi.on("session_shutdown", async () => {
    tracker.clear();
    client.stop();
    bridge.stop();
  });

  pi.registerCommand("agy", {
    description: "Antigravity model: /agy (quota & status), /agy mode <accept-edits|plan|default>, /agy doctor, /agy new, /agy restart, /agy log",
    getArgumentCompletions: (prefix: string) => SUBCOMMANDS.filter((s) => s.startsWith(prefix)).map((s) => ({ value: s, label: s })),
    handler: async (args, ctx) => {
      remember(ctx);
      config = loadConfig();
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const sub = parts[0] ?? "";
      if (sub === "new") {
        bindings.set(ctx.sessionManager.getSessionId(), undefined);
        return ctx.ui.notify("agy: the next turn starts a new Antigravity session (earlier conversation is handed over, capped).", "info");
      }
      if (sub === "restart") {
        client.stop();
        await client.ensureStarted().catch((e) => ctx.ui.notify(`agy: ${e.message}`, "error"));
        return ctx.ui.notify(`agy: restarted (${client.agentInfo?.name ?? "agy"} ${client.agentInfo?.version ?? ""})`, "info");
      }
      if (sub === "mode") {
        const next = parts[1];
        if (!next || !(VALID_MODES as readonly string[]).includes(next)) {
          return ctx.ui.notify(`Usage: /agy mode <${VALID_MODES.join("|")}>\nCurrent mode: ${config.mode}`, "warning");
        }
        config = { ...config, mode: next };
        saveConfigPatch({ mode: next });
        const b = bindings.get(ctx.sessionManager.getSessionId());
        if (b && client.liveSessions.has(b.agySessionId)) {
          try { await client.setMode(b.agySessionId, next); } catch (e) { log(`set_mode ${next} failed: ${(e as Error).message}`); }
        }
        return ctx.ui.notify(`agy: mode set to "${next}" (saved to ${CONFIG_PATH})`, "info");
      }
      if (sub === "doctor") {
        const agySettingsPath = join(homedir(), ".gemini", "antigravity-cli", "settings.json");
        const projectSettingsPath = join(ctx.cwd, ".gemini", "settings.json");
        const merged = [readJsonFile(agySettingsPath), readJsonFile(projectSettingsPath)].filter(Boolean);
        const check = checkAgyDenyRules(merged);
        const curBinding = bindings.get(ctx.sessionManager.getSessionId());
        const expectedSig = bridgeSignature(config.mcpBridge);
        const bindingNote = !curBinding
          ? ""
          : curBinding.bridgeSig === expectedSig
            ? ` · bound session in sync`
            : ` · bound session has ${curBinding.bridgeSig ?? "no bridge"} (will auto-refresh on next turn)`;
        const lines = [
          `agy doctor`,
          `- pi config (${CONFIG_PATH}): ${existsSync(CONFIG_PATH) ? "loaded" : "using defaults"} · mode=${config.mode} · 5h>=${Math.round(config.minFiveHourRemaining * 100)}% · wk>=${Math.round(config.minWeeklyRemaining * 100)}%`,
          `- agy settings (${agySettingsPath}): ${existsSync(agySettingsPath) ? "found" : "not found"}`,
          `- pi MCP bridge: ${config.mcpBridge.enabled ? `on (${config.mcpBridge.tools.join(", ")}${bridge.socketPath ? ` · ${bridge.socketPath}` : " · starts with the next new agy session"}${bindingNote})` : "off"}`,
          existsSync(projectSettingsPath) ? `- project settings (${projectSettingsPath}): found` : "",
          check.ok
            ? `✓ agy deny rules cover: ${check.present.join(", ")}`
            : `⚠ agy settings missing deny rules for: ${check.missing.join(", ")} (pi still blocks/cancels secret paths, but adding deny rules in agy settings prevents agy from reading them before pi sees the tool_call)`,
        ].filter(Boolean);
        return ctx.ui.notify(lines.join("\n"), check.ok ? "info" : "warning");
      }
      if (sub === "log") return ctx.ui.notify(logLines.slice(-30).join("\n") || "(empty)", "info");
      let q;
      try { q = await quota.get(0); } catch (e) { return ctx.ui.notify(`agy: could not read quota: ${(e as Error).message}`, "error"); }
      showStatus(ctx);
      const b = bindings.get(ctx.sessionManager.getSessionId());
      ctx.ui.notify(
        [
          describe(q),
          "",
          `process: ${client.running ? `running (${client.agentInfo?.name ?? "agy"} ${client.agentInfo?.version ?? ""})` : "not started"}`,
          `this pi session → agy session: ${b ? `${b.agySessionId} (${b.modelId ?? "model ?"})` : "none yet"}`,
          `mode ${config.mode} · default level ${config.defaultLevel} · stop below ${Math.round(config.minFiveHourRemaining * 100)}% (5h) / ${Math.round(config.minWeeklyRemaining * 100)}% (wk)`,
        ].join("\n"),
        "info",
      );
    },
  });
}

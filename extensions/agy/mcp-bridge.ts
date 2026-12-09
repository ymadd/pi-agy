/**
 * MCP bridge: pi tools that agy can call from inside its own ACP turn.
 *
 * agy spawns `mcp-child.mjs` (a stdio MCP server) for every session that pi creates with `mcpServers`. The child
 * forwards each `tools/list` / `tools/call` to this host over a unix socket (token-authenticated). The host maps the
 * agy conversation id from the call's `_meta` to the active pi turn and runs the tool with that turn's pi context.
 *
 * Tools:
 *   python          — persistent Python REPL (shared with extensions/rlm when loaded), gated by guard + read-only + jev-gate
 *   llm_batch       — many independent, tool-less sub-LLM prompts in parallel through pi's model registry
 *   session_search  — search the pi session's full transcript (including compacted messages)
 *
 * Settings (agy.json → `mcpBridge`): { enabled, tools, llmModel, llmConcurrency, maxPrompts }.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assessCommand } from "../lib/bash-policy.ts";
import { secretPathsInCode, sideEffectApis, stringLiterals } from "../lib/code-policy.ts";
import { historyRows, PRELUDES as HISTORY_PRELUDES } from "../rlm/features/history.ts";
import { PRELUDES as LLM_PRELUDES, Semaphore, withAgyReadOnlySystem } from "../rlm/features/llm.ts";
import { DEFAULT_MAX_OUTPUT_CHARS, Kernel } from "../rlm/kernel.ts";
import { envNumber, formatExecResult } from "../rlm/output.ts";
import { getSharedRepl } from "../rlm/shared.ts";

export const BRIDGE_SERVER_NAME = "pi";
const CHILD_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "mcp-child.mjs");
const MAX_LINE = 8 * 1024 * 1024;
const DEFAULT_PYTHON_TIMEOUT_S = 300;

export interface BridgeConfig {
  enabled: boolean;
  /** Tool names to expose (subset of BRIDGE_TOOLS). */
  tools: string[];
  /** provider/id for llm_batch when the caller passes none (default: the pi session's model). */
  llmModel?: string;
  llmConcurrency: number;
  /** Most prompts per llm_batch call. */
  maxPrompts: number;
  /** Node executable used to run the child (default: `node` on PATH). */
  node?: string;
}

export const BRIDGE_DEFAULTS: BridgeConfig = {
  enabled: true,
  tools: ["python", "llm_batch", "session_search"],
  llmConcurrency: 8,
  maxPrompts: 200,
};

/** Deterministic signature of the active bridge toolset; changing it rotates old agy bindings automatically. */
export function bridgeSignature(cfg: BridgeConfig): string {
  if (!cfg.enabled) return "off";
  const enabledNames = new Set(BRIDGE_TOOLS.map((t) => t.name));
  const active = [...new Set(cfg.tools.filter((t) => enabledNames.has(t)))].sort();
  return active.length ? active.join(",") : "off";
}

/** agy names MCP tools `mcp_<server>_<tool>`; true for an enabled tool of pi's own bridge. */
export function isBridgeTool(name: string | undefined, cfg: BridgeConfig): boolean {
  const prefix = `mcp_${BRIDGE_SERVER_NAME}_`;
  return !!name && cfg.enabled && name.startsWith(prefix) && cfg.tools.includes(name.slice(prefix.length));
}

export interface BridgeTurn { ctx?: ExtensionContext; cwd?: string; signal?: AbortSignal; readOnly?: boolean }

export interface McpTool { name: string; description: string; inputSchema: Record<string, unknown> }

export const BRIDGE_TOOLS: McpTool[] = [
  {
    name: "python",
    description:
      "Run Python code in pi's persistent RLM REPL (shared across turns and with pi's own python tool). " +
      "Variables, imports, and functions persist between calls. Built in: `llm(prompt)`, `llm_batch(prompts)` for parallel sub-LLM calls, " +
      "`session.search(pattern)` / `session.messages()` for full pi transcript access, and `bash(cmd)` (blocked on read-only turns). " +
      "Keep large files/datasets in variables and print only summaries or slices. Secret paths and unsafe side effects are vetted by pi's safety gates.",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", description: "Python source to run. May span many lines; top-level await is allowed." },
        timeout_s: { type: "number", description: "Seconds before the call is interrupted (default 300)." },
      },
      required: ["code"],
    },
  },
  {
    name: "llm_batch",
    description:
      "Ask a language model many independent questions in parallel and get the answers in the same order. Each prompt is a fresh, tool-less " +
      "completion that sees only that prompt: include the instructions, the data and an exact answer format. Use it to classify, extract or " +
      "judge every item of a large input (split it into chunks of e.g. 50-200 records or 10-30k characters) instead of sampling. " +
      "Returns a JSON array of strings (failed prompts become \"ERROR: …\").",
    inputSchema: {
      type: "object",
      properties: {
        prompts: { type: "array", items: { type: "string" }, description: "The prompts, one per independent question." },
        system: { type: "string", description: "Optional system prompt shared by every prompt." },
        model: { type: "string", description: "Optional provider/id (e.g. anthropic/claude-haiku-5-5). Default: the session's configured sub-model." },
        thinking: { type: "string", enum: ["off", "low", "medium", "high"], description: "Optional reasoning level." },
        max_tokens: { type: "number", description: "Optional output cap per answer." },
      },
      required: ["prompts"],
    },
  },
  {
    name: "session_search",
    description:
      "Search the full transcript of the user's pi session (the conversation that delegated this task to you), including messages that were " +
      "compacted away and tool outputs. Use it to recover an exact earlier detail (a value, an id, a command output, what the user asked for). " +
      "Returns matches as JSON: [{index, role, toolName, compacted, snippet}]. With `index` set, returns that whole message instead.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Text to find (case-insensitive substring unless regex is true)." },
        regex: { type: "boolean" },
        role: { type: "string", description: "Only rows with this role (user, assistant, toolResult, compactionSummary, …)." },
        limit: { type: "number", description: "Most hits, newest kept (default 20)." },
        context: { type: "number", description: "Snippet characters around each hit (default 300)." },
        index: { type: "number", description: "Return the full text of the message at this transcript index instead of searching." },
      },
    },
  },
];

// ---- tool implementations (pure enough to test) -----------------------------------------------------------

export interface SearchArgs { pattern?: string; regex?: boolean; role?: string; limit?: number; context?: number; index?: number }

export function searchRows(rows: ReturnType<typeof historyRows>, a: SearchArgs) {
  const filtered = a.role ? rows.filter((r) => r.role === a.role) : rows;
  if (typeof a.index === "number") {
    const r = rows.find((x) => x.index === a.index);
    if (!r) throw new Error(`no message at index ${a.index} (transcript has ${rows.length})`);
    return { index: r.index, role: r.role, toolName: r.toolName, compacted: r.compacted, text: r.text };
  }
  if (!a.pattern) throw new Error("pattern (or index) is required");
  const limit = clampInt(a.limit, 1, 200, 20);
  const context = clampInt(a.context, 20, 5000, 300);
  const source = a.regex ? a.pattern : a.pattern.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
  const rx = new RegExp(source, "gi");
  const hits: { index: number; role: string; toolName?: string; compacted: boolean; snippet: string }[] = [];
  for (const r of filtered) {
    for (const m of r.text.matchAll(rx)) {
      const s = Math.max(0, m.index! - Math.floor(context / 2));
      const e = Math.min(r.text.length, m.index! + m[0].length + Math.floor(context / 2));
      hits.push({ index: r.index, role: r.role, ...(r.toolName ? { toolName: r.toolName } : {}), compacted: r.compacted, snippet: r.text.slice(s, e) });
      if (!m[0].length) break;
    }
  }
  return hits.slice(-limit);
}

function clampInt(v: unknown, lo: number, hi: number, dflt: number) {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : dflt;
  return Math.min(hi, Math.max(lo, n));
}

export interface LlmArgs { prompts?: unknown; system?: string; model?: string; thinking?: string; max_tokens?: number }

/** Pick the model for llm_batch: explicit arg → config → session model. */
export function resolveLlmModel(ctx: ExtensionContext, spec: string | undefined): Model<Api> {
  if (spec) {
    const [provider, ...rest] = spec.split("/");
    const m = ctx.modelRegistry.find(provider, rest.join("/"));
    if (!m) throw new Error(`unknown model ${spec}`);
    return m;
  }
  if (!ctx.model) throw new Error("the pi session has no model");
  return ctx.model;
}

export async function runLlmBatch(ctx: ExtensionContext, a: LlmArgs, cfg: BridgeConfig, signal?: AbortSignal): Promise<string[]> {
  if (!Array.isArray(a.prompts) || a.prompts.length === 0) throw new Error("prompts must be a non-empty array of strings");
  if (a.prompts.length > cfg.maxPrompts) throw new Error(`too many prompts (${a.prompts.length} > ${cfg.maxPrompts}); split the work`);
  const model = resolveLlmModel(ctx, a.model || cfg.llmModel);
  const systemPrompt = withAgyReadOnlySystem(model, a.system);
  const sem = new Semaphore(Math.max(1, cfg.llmConcurrency));
  const maxTokens = clampInt(a.max_tokens, 16, 64_000, 8192);
  const thinking = a.thinking && a.thinking !== "off" ? a.thinking : undefined;
  return Promise.all(a.prompts.map((p) => sem.run(async () => {
    if (signal?.aborted) return "ERROR: aborted";
    try {
      const stream = ctx.modelRegistry.streamSimple(
        model,
        { ...(systemPrompt ? { systemPrompt } : {}), messages: [{ role: "user", content: [{ type: "text", text: String(p) }], timestamp: Date.now() }] } as any,
        { maxTokens, signal, cacheRetention: "none", ...(thinking ? { reasoning: thinking } : {}) } as any,
      );
      const msg = await stream.result();
      if (msg.stopReason === "error" || msg.stopReason === "aborted") return `ERROR: ${msg.errorMessage ?? msg.stopReason}`;
      return msg.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
    } catch (e) {
      return `ERROR: ${(e as Error).message}`;
    }
  })));
}

export type PythonStaticVerdict =
  | { kind: "allow" }
  | { kind: "deny"; reason: string }
  | { kind: "ask"; reason: string; apis: string[] }
  | { kind: "judge"; apis: string[] };

/**
 * Pure static safety check for a bridged Python cell, matching guard.ts + jev-permission-gate.ts:
 *   1. Secret paths in string literals → always deny.
 *   2. Read-only turns → deny any side-effect API (bash(), file writes, subprocess, network, dynamic code, …).
 *   3. String literals matching tier-1 bash-policy rules → ask (or deny on read-only).
 *   4. No side-effect APIs (pure computation, file reads, llm()/llm_batch(), session.*) → allow.
 *   5. Otherwise → hand to Jev / user approval callback.
 */
export function vetPythonCellStatic(code: string, opts: { cwd: string; readOnly?: boolean }): PythonStaticVerdict {
  if (!code.trim()) return { kind: "allow" };
  const secret = secretPathsInCode(code)[0];
  if (secret) return { kind: "deny", reason: `guard: ${secret} is a protected secret path` };

  const apis = sideEffectApis(code, "python");
  if (apis.length === 0) return { kind: "allow" };
  if (opts.readOnly) {
    return {
      kind: "deny",
      reason: `read-only turn: python cell cannot use ${apis.join(", ")} (only pure computation, file reads, llm()/llm_batch(), and session.* are allowed)`,
    };
  }

  for (const literal of stringLiterals(code)) {
    const text = literal.trim();
    if (!text || text.length > 4000) continue;
    const policy = assessCommand(text, { cwd: opts.cwd });
    if (policy.tier === "ask") {
      const reason = `Needs review (python cell): ${policy.reasons.join(" / ") || "risky operation"}`;
      return { kind: "ask", reason, apis };
    }
  }

  return { kind: "judge", apis };
}

// ---- host -------------------------------------------------------------------------------------------------

export interface BridgeHostOptions {
  config(): BridgeConfig;
  /** Active pi turn for an agy session id (the conversation id agy sends in `_meta`). */
  turnFor(agySessionId: string): BridgeTurn | undefined;
  log(line: string): void;
  /** Vets side-effectful / tier-1 Python cells using pi's jev-gate + approval dialog. Fail-closed when omitted. */
  vetPython?: (
    code: string,
    verdict: Extract<PythonStaticVerdict, { kind: "ask" | "judge" }>,
    turn: BridgeTurn,
  ) => Promise<{ allow: boolean; reason?: string }>;
  /** Override tool execution (tests). */
  exec?: (name: string, args: any, turn: BridgeTurn) => Promise<string>;
}

export class BridgeHost {
  private server?: Server;
  private dir?: string;
  private starting?: Promise<void>;
  private fallbackKernel?: Kernel;
  private fallbackCtx?: ExtensionContext;
  readonly token = randomBytes(24).toString("hex");
  socketPath?: string;
  private readonly opts: BridgeHostOptions;
  constructor(opts: BridgeHostOptions) { this.opts = opts; }

  tools(): McpTool[] {
    const want = new Set(this.opts.config().tools);
    return BRIDGE_TOOLS.filter((t) => want.has(t.name));
  }

  async ensureStarted(): Promise<void> {
    if (this.server) return;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      this.dir = mkdtempSync(join(tmpdir(), "pi-agy-bridge-"));
      chmodSync(this.dir, 0o700);
      const path = join(this.dir, "bridge.sock");
      const server = createServer((sock) => this.onConnection(sock));
      await new Promise<void>((res, rej) => { server.once("error", rej); server.listen(path, () => { server.off("error", rej); res(); }); });
      server.unref();
      this.server = server;
      this.socketPath = path;
    })().finally(() => { this.starting = undefined; });
    return this.starting;
  }

  /** The `mcpServers` entry for ACP `session/new` / `session/load` (empty when disabled). */
  async mcpServers(): Promise<unknown[]> {
    const cfg = this.opts.config();
    if (!cfg.enabled || this.tools().length === 0) return [];
    await this.ensureStarted();
    return [{
      name: BRIDGE_SERVER_NAME,
      command: cfg.node ?? "node",
      args: [CHILD_SCRIPT],
      env: [
        { name: "PI_AGY_BRIDGE_SOCKET", value: this.socketPath! },
        { name: "PI_AGY_BRIDGE_TOKEN", value: this.token },
      ],
    }];
  }

  stop() {
    try { this.server?.close(); } catch {}
    this.server = undefined;
    if (this.fallbackKernel) {
      const k = this.fallbackKernel;
      this.fallbackKernel = undefined;
      this.fallbackCtx = undefined;
      void k.shutdown();
    }
    if (this.dir && existsSync(this.dir)) rmSync(this.dir, { recursive: true, force: true });
    this.dir = undefined;
    this.socketPath = undefined;
  }

  private getFallbackKernel(): Kernel {
    if (this.fallbackKernel) return this.fallbackKernel;
    const kernel = new Kernel({ cwd: () => this.fallbackCtx?.cwd ?? process.cwd(), lang: "python" });
    kernel.addPrelude("history", HISTORY_PRELUDES.python);
    kernel.registerHostFunction("history_rows", () => {
      if (!this.fallbackCtx) throw new Error("session: no active pi session");
      return historyRows(this.fallbackCtx.sessionManager.getBranch() as any[]);
    });
    kernel.addPrelude("llm", LLM_PRELUDES.python);
    kernel.registerHostFunction("llm", async (params, signal) => {
      const ctx = this.fallbackCtx;
      if (!ctx) throw new Error("llm(): no active pi session");
      const [ans] = await runLlmBatch(
        ctx,
        {
          prompts: [String(params.prompt ?? "")],
          system: typeof params.system === "string" && params.system ? params.system : undefined,
          model: typeof params.model === "string" && params.model ? params.model : undefined,
          thinking: typeof params.thinking === "string" && params.thinking ? params.thinking : undefined,
          max_tokens: typeof params.max_tokens === "number" ? params.max_tokens : undefined,
        },
        this.opts.config(),
        signal,
      );
      if (ans.startsWith("ERROR: ")) throw new Error(`llm(): ${ans.slice(7)}`);
      return ans;
    });
    this.fallbackKernel = kernel;
    return kernel;
  }

  private onConnection(sock: Socket) {
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("error", () => {});
    sock.on("data", (c: string) => {
      buf += c;
      if (buf.length > MAX_LINE) { sock.destroy(); return; }
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const line = buf.slice(0, nl);
      buf = "";
      void this.handle(line).then(
        (result) => sock.end(JSON.stringify({ result }) + "\n"),
        (e) => sock.end(JSON.stringify({ error: (e as Error).message }) + "\n"),
      );
    });
  }

  async handle(line: string): Promise<unknown> {
    let req: any;
    try { req = JSON.parse(line); } catch { throw new Error("invalid request"); }
    if (req?.token !== this.token) throw new Error("unauthorized");
    if (req.op === "list") return this.tools();
    if (req.op !== "call") throw new Error(`unknown op ${req.op}`);
    const name = String(req.name ?? "");
    if (!this.tools().some((t) => t.name === name)) throw new Error(`tool ${name} is not enabled`);
    const id = String(req.conversationId ?? "");
    const turn = (id && this.opts.turnFor(id)) || (req.rootConversationId && this.opts.turnFor(String(req.rootConversationId))) || undefined;
    if (!turn) throw new Error("no active pi turn for this agy conversation");
    this.opts.log(`bridge ${name} (${id.slice(0, 8)})`);
    if (this.opts.exec) return this.opts.exec(name, req.arguments ?? {}, turn);
    return this.exec(name, req.arguments ?? {}, turn);
  }

  private async exec(name: string, args: any, turn: BridgeTurn): Promise<string> {
    const ctx = turn.ctx;
    if (!ctx) throw new Error("no pi context for this turn");
    if (name === "python") return this.runPython(ctx, args, turn);
    if (name === "llm_batch") return JSON.stringify(await runLlmBatch(ctx, args, this.opts.config(), turn.signal));
    if (name === "session_search") {
      const rows = historyRows(ctx.sessionManager.getBranch() as any[]);
      return JSON.stringify(searchRows(rows, args));
    }
    throw new Error(`unknown tool ${name}`);
  }

  private async runPython(ctx: ExtensionContext, args: any, turn: BridgeTurn): Promise<string> {
    const code = typeof args?.code === "string" ? args.code : "";
    const cwd = turn.cwd ?? ctx.cwd ?? process.cwd();
    const verdict = vetPythonCellStatic(code, { cwd, readOnly: turn.readOnly });
    if (verdict.kind === "deny") throw new Error(verdict.reason);
    if (verdict.kind === "ask" || verdict.kind === "judge") {
      if (!this.opts.vetPython) {
        throw new Error(verdict.kind === "ask" ? verdict.reason : `python cell requires vetting for: ${verdict.apis.join(", ")}`);
      }
      const res = await this.opts.vetPython(code, verdict, turn);
      if (!res.allow) throw new Error(res.reason || "python cell blocked by safety gate");
    }

    const shared = getSharedRepl();
    let kernel: Kernel;
    let limit: number;
    let defaultTimeoutS: number;
    // A busy shared kernel means a pi `python` cell is running, possibly waiting on the very tool
    // call that led here (python → tools.* → agy): queueing behind it would deadlock.
    if (shared && shared.lang === "python" && !shared.kernel.busy) {
      shared.setContext(ctx);
      kernel = shared.kernel;
      limit = shared.outputLimit;
      defaultTimeoutS = shared.defaultTimeoutS;
    } else {
      this.fallbackCtx = ctx;
      kernel = this.getFallbackKernel();
      limit = Math.floor(envNumber(process.env.PI_RLM_OUTPUT_LIMIT, DEFAULT_MAX_OUTPUT_CHARS));
      defaultTimeoutS = envNumber(process.env.PI_RLM_TIMEOUT_S, DEFAULT_PYTHON_TIMEOUT_S);
    }

    const rawTimeout = typeof args?.timeout_s === "number" && Number.isFinite(args.timeout_s) && args.timeout_s > 0 ? args.timeout_s : defaultTimeoutS;
    const timeoutS = Math.min(600, Math.max(1, rawTimeout));
    const result = await kernel.execute(code, { timeoutMs: timeoutS * 1000, signal: turn.signal, maxOutputChars: limit });
    return formatExecResult(result, { limit, timeoutS, lang: "python" }).text;
  }
}

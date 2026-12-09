/**
 * Minimal Agent Client Protocol (ACP) client for `agy acp` (JSON-RPC 2.0 over stdio, one JSON object per line).
 *
 * One process serves many sessions. Session notifications go to the listener registered for that session id;
 * `session/request_permission` goes to the permission handler. Other agent → client requests (fs/*, terminal/*)
 * are declined, because this client advertises no such capabilities.
 *
 * No pi imports, so it can be tested with a fake agent.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export interface AcpPermissionOption { optionId: string; name: string; kind: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string }
export interface AcpToolCall {
  toolCallId: string;
  name?: string;
  title?: string;
  kind?: string;
  status?: string;
  rawInput?: Record<string, unknown>;
  locations?: { path: string; line?: number }[];
  content?: unknown[];
}
export interface AcpPermissionRequest { sessionId: string; toolCall: AcpToolCall; options: AcpPermissionOption[] }
export type AcpUpdate = { sessionUpdate: string; [key: string]: any };
export interface AcpUsage { inputTokens?: number; outputTokens?: number; cachedReadTokens?: number; cachedWriteTokens?: number; thoughtTokens?: number; totalTokens?: number }
export interface AcpPromptResult { stopReason: string; usage?: AcpUsage }
export interface AcpNewSession { sessionId: string; models?: { currentModelId?: string; availableModels?: { modelId: string; name: string }[] }; modes?: { currentModeId?: string } }
export type AcpContentBlock = { type: "text"; text: string } | { type: "image"; mimeType: string; data: string };

export interface AcpClientOptions {
  command: string;
  args: string[];
  cwd?: string;
  /** Answers `session/request_permission`; return the chosen optionId, or undefined to cancel. */
  onPermission: (req: AcpPermissionRequest) => Promise<string | undefined>;
  onLog?: (line: string) => void;
  /** Request timeout for everything except session/prompt (ms). */
  requestTimeoutMs?: number;
}

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; timer?: NodeJS.Timeout };

export class AcpError extends Error {
  readonly code?: number;
  readonly data?: unknown;
  constructor(message: string, code?: number, data?: unknown) { super(message); this.code = code; this.data = data; }
}

export class AcpClient {
  private proc?: ChildProcessWithoutNullStreams;
  private starting?: Promise<void>;
  private buf = "";
  private nextId = 0;
  private pending = new Map<number, Pending>();
  private listeners = new Map<string, (u: AcpUpdate) => void>();
  private stderrTail: string[] = [];
  /** Sessions created or loaded by the current process; a restart empties it. */
  readonly liveSessions = new Set<string>();
  agentInfo?: { name?: string; version?: string };

  private readonly opts: AcpClientOptions;
  constructor(opts: AcpClientOptions) { this.opts = opts; }

  get running() { return !!this.proc && this.proc.exitCode === null && !this.proc.killed; }

  /** Start the agent (once) and run `initialize`. */
  ensureStarted(): Promise<void> {
    if (this.running && !this.starting) return Promise.resolve();
    if (this.starting) return this.starting;
    this.starting = this.start().finally(() => { this.starting = undefined; });
    return this.starting;
  }

  private async start() {
    this.liveSessions.clear();
    const proc = spawn(this.opts.command, this.opts.args, { cwd: this.opts.cwd, stdio: ["pipe", "pipe", "pipe"], env: process.env });
    this.proc = proc;
    this.buf = "";
    proc.stdin.on("error", (err) => {
      this.opts.onLog?.(`stdin error: ${err.message}`);
    });
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => { if (this.proc === proc) this.onData(chunk); });
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk: string) => {
      for (const line of chunk.split("\n")) if (line.trim()) {
        this.stderrTail.push(line);
        if (this.stderrTail.length > 20) this.stderrTail.shift();
        this.opts.onLog?.(`stderr: ${line}`);
      }
    });
    proc.on("exit", (code, signal) => {
      if (this.proc !== proc) return;
      this.proc = undefined;
      this.failAll(`agy acp exited (code ${code ?? "?"}${signal ? `, ${signal}` : ""})${this.stderrTail.length ? `: ${this.stderrTail.slice(-3).join(" | ")}` : ""}`);
    });
    proc.on("error", (err) => {
      if (this.proc !== proc) return;
      this.proc = undefined;
      this.failAll(`could not start ${this.opts.command}: ${err.message}`);
    });
    try {
      const init = await this.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "pi-agy", version: "0.1.0" },
      });
      this.agentInfo = init?.agentInfo;
    } catch (err) {
      if (this.proc === proc) this.stop();
      else if (proc.exitCode === null) proc.kill("SIGTERM");
      throw err;
    }
  }

  private failAll(why: string) {
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(new AcpError(why)); this.pending.delete(id); }
    this.liveSessions.clear();
  }

  stop() {
    const p = this.proc;
    this.proc = undefined;
    this.failAll("agy acp stopped");
    if (p && p.exitCode === null) {
      p.kill("SIGTERM");
      setTimeout(() => { if (p.exitCode === null) p.kill("SIGKILL"); }, 3000).unref();
    }
  }

  private write(msg: unknown) {
    if (!this.proc || this.proc.stdin.destroyed || !this.proc.stdin.writable) throw new AcpError("agy acp is not running");
    this.proc.stdin.write(JSON.stringify(msg) + "\n");
  }

  request<T = any>(method: string, params: unknown, opts: { timeoutMs?: number | 0 } = {}): Promise<T> {
    const id = ++this.nextId;
    const timeoutMs = opts.timeoutMs ?? this.opts.requestTimeoutMs ?? 60_000;
    return new Promise<T>((resolve, reject) => {
      const p: Pending = { resolve, reject };
      if (timeoutMs > 0) {
        p.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new AcpError(`${method} timed out after ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);
      }
      this.pending.set(id, p);
      try {
        this.write({ jsonrpc: "2.0", id, method, params });
      } catch (e) {
        clearTimeout(p.timer);
        this.pending.delete(id);
        reject(e as Error);
      }
    });
  }

  notify(method: string, params: unknown) {
    this.write({ jsonrpc: "2.0", method, params });
  }

  private onData(chunk: string) {
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      let msg: any;
      try { msg = JSON.parse(line); } catch { this.opts.onLog?.(`unparsable: ${line.slice(0, 200)}`); continue; }
      this.dispatch(msg);
    }
  }

  private dispatch(msg: any) {
    // Response to one of our requests.
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new AcpError(msg.error.message ?? "ACP error", msg.error.code, msg.error.data));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method === "session/update") {
      const sid = msg.params?.sessionId;
      const update = msg.params?.update;
      if (sid && update) this.listeners.get(sid)?.(update);
      return;
    }
    if (msg.method === "session/request_permission" && msg.id !== undefined) {
      const req = msg.params as AcpPermissionRequest;
      this.opts.onPermission(req).then(
        (optionId) => this.respond(msg.id, { outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } }),
        (err) => {
          this.opts.onLog?.(`permission handler failed: ${err?.message ?? err}`);
          const reject = req.options.find((o) => o.kind === "reject_once")?.optionId;
          this.respond(msg.id, { outcome: reject ? { outcome: "selected", optionId: reject } : { outcome: "cancelled" } });
        },
      );
      return;
    }
    if (msg.id !== undefined && msg.method) {
      // fs/*, terminal/* … — not advertised, so decline.
      try { this.write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `method not supported by pi-agy: ${msg.method}` } }); } catch {}
      return;
    }
    // Other notifications are ignored.
  }

  private respond(id: number | string, result: unknown) {
    try { this.write({ jsonrpc: "2.0", id, result }); } catch {}
  }

  /** Receive `session/update` notifications for one session (replaces an earlier listener). */
  listen(sessionId: string, fn: ((u: AcpUpdate) => void) | undefined) {
    if (fn) this.listeners.set(sessionId, fn);
    else this.listeners.delete(sessionId);
  }

  async newSession(cwd: string, appendSystemPrompt?: string, mcpServers: unknown[] = []): Promise<AcpNewSession> {
    await this.ensureStarted();
    const params: any = { cwd, mcpServers };
    if (appendSystemPrompt) params._meta = { antigravity: { systemPrompt: { append: appendSystemPrompt } } };
    const res = await this.request<AcpNewSession>("session/new", params);
    this.liveSessions.add(res.sessionId);
    return res;
  }

  /** Re-open a session from an earlier agy process. The agent replays history as updates; nobody listens yet. */
  async loadSession(sessionId: string, cwd: string, mcpServers: unknown[] = []): Promise<void> {
    await this.ensureStarted();
    await this.request("session/load", { sessionId, cwd, mcpServers }, { timeoutMs: 120_000 });
    this.liveSessions.add(sessionId);
  }

  async setModel(sessionId: string, modelId: string) {
    await this.request("session/set_model", { sessionId, modelId });
  }

  async setMode(sessionId: string, modeId: string) {
    await this.request("session/set_mode", { sessionId, modeId });
  }

  /** Runs one turn; resolves when the agent ends it. No timeout: cancel() ends it early. */
  prompt(sessionId: string, prompt: AcpContentBlock[]): Promise<AcpPromptResult> {
    return this.request<AcpPromptResult>("session/prompt", { sessionId, prompt }, { timeoutMs: 0 });
  }

  cancel(sessionId: string) {
    try { this.notify("session/cancel", { sessionId }); } catch {}
  }

  async closeSession(sessionId: string) {
    this.listeners.delete(sessionId);
    this.liveSessions.delete(sessionId);
    try { await this.request("session/close", { sessionId }, { timeoutMs: 10_000 }); } catch {}
  }
}

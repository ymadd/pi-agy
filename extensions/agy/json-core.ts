/**
 * agy-json core: run one pi turn through `agy -p --json-schema` so agy answers with pi tool calls
 * (`{ text, tool_calls: [{ name, arguments_json }] }`) instead of using its own tools.
 *
 * Pure logic plus the child-process driver. Runtime imports are limited to `node:*`; pi-ai is not needed here
 * so `node --test` can load this file without the pi packages installed.
 */
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Msg } from "./prompt.ts";

export interface JsonTool { name: string; description?: string; parameters?: unknown }

export interface AgyJsonConfig {
  /** agy `--mode` (plan keeps agy from editing on its own). */
  mode: string;
  /** "arg": prompt in `-p=<prompt>`; "stdin": one stream-json user line on stdin. */
  promptVia: "arg" | "stdin";
  /** Prompt size cap in UTF-8 bytes; defaults to 100_000 (arg) / 1_500_000 (stdin). */
  maxPromptBytes?: number;
  timeoutMs: number;
  extraArgs: string[];
}

export const AGY_JSON_DEFAULTS: AgyJsonConfig = { mode: "plan", promptVia: "arg", timeoutMs: 600_000, extraArgs: [] };

/** Effective prompt byte cap for a config. */
export function promptByteLimit(cfg: Pick<AgyJsonConfig, "promptVia" | "maxPromptBytes">): number {
  return cfg.maxPromptBytes ?? (cfg.promptVia === "stdin" ? 1_500_000 : 100_000);
}

// ---------------------------------------------------------------------------------------------------------------
// Schema and prompt

export function buildToolCallSchema(toolNames: string[]): Record<string, unknown> {
  const names = [...new Set(toolNames)];
  const nameSchema: Record<string, unknown> = { type: "string" };
  if (names.length) nameSchema.enum = names;
  const toolCalls: Record<string, unknown> = {
    type: "array",
    items: {
      type: "object",
      properties: { name: nameSchema, arguments_json: { type: "string" } },
      required: ["name", "arguments_json"],
    },
  };
  if (!names.length) toolCalls.maxItems = 0;
  return {
    type: "object",
    properties: { text: { type: "string" }, tool_calls: toolCalls },
    required: ["text", "tool_calls"],
  };
}

const ROLE_INSTRUCTIONS = `# How to answer (agy-json mode)
You are the model behind a pi coding-agent session. pi executes tools; you do not.
- Never use your own tools (file, terminal, browser, search, MCP or any other built-in tool) and never ask for permission (ask_permission and similar). Doing so stops the turn.
- Your whole reply is one JSON object matching the given schema: {"text": string, "tool_calls": [{"name": string, "arguments_json": string}]}.
- To use a tool, put an entry in tool_calls: "name" is one of the tools listed below and "arguments_json" is a JSON object encoded as a string (for example "{\\"path\\":\\"a.txt\\"}") that satisfies that tool's parameters schema. Keep "text" short (or empty) when calling tools. Several independent calls may go in one reply.
- When no tool is needed, set "tool_calls" to [] and put your final answer for the user in "text".
- Tool results are not returned within this reply: pi runs the calls and sends their results to you in the next turn as part of the transcript below.`;

const utf8Len = (s: string) => Buffer.byteLength(s, "utf8");

function contentText(content: Msg["content"]): string {
  if (typeof content === "string") return content;
  return content
    .map((b) => (b.type === "text" ? String(b.text ?? "") : b.type === "image" ? "[image]" : ""))
    .filter(Boolean)
    .join("\n");
}

function safeJson(v: unknown): string {
  try { return JSON.stringify(v ?? {}) ?? "{}"; } catch { return "{}"; }
}

/** One message rendered in full (thinking dropped, images as `[image]`, system messages excluded). */
function renderFull(m: Msg): string {
  if (m.role === "user") return `[user]\n${contentText(m.content)}`;
  if (m.role === "assistant") {
    const blocks = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
    const parts: string[] = [];
    for (const b of blocks) {
      if (b.type === "text" && b.text) parts.push(String(b.text));
      else if (b.type === "toolCall") parts.push(`[tool call id=${b.id ?? ""} name=${b.name ?? ""}]\n${safeJson(b.arguments)}`);
      else if (b.type === "image") parts.push("[image]");
    }
    if (!parts.length) return "";
    return `[assistant]\n${parts.join("\n")}`;
  }
  if (m.role === "toolResult") {
    return `[tool result toolCallId=${m.toolCallId ?? ""} toolName=${m.toolName ?? ""} isError=${m.isError ? "true" : "false"}]\n${contentText(m.content)}`;
  }
  return "";
}

/** Last `maxBytes` UTF-8 bytes of `s` (no broken leading character). */
function tailBytes(s: string, maxBytes: number): string {
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= maxBytes) return s;
  let start = buf.length - Math.max(0, maxBytes);
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString("utf8");
}

const OMITTED = "(earlier messages omitted)";
const MIN_LATEST_BYTES = 1000;

export function buildJsonPrompt(i: { system: string; tools: JsonTool[]; messages: Msg[]; maxBytes: number }): string {
  const toolLines = i.tools.length
    ? i.tools.map((t) => `## ${t.name}\n${(t.description ?? "").trim()}\nParameters (JSON Schema): ${safeJson(t.parameters ?? { type: "object" })}`).join("\n\n")
    : "(no tools are available in this turn: tool_calls must be [])";
  const head = [
    ROLE_INSTRUCTIONS,
    `# pi system prompt\n${i.system.trim() || "(none)"}`,
    `# Tools\n${toolLines}`,
  ].join("\n\n");
  const transcriptTitle = "# Conversation transcript (oldest first)";
  const footer = "Reply now with the JSON object for your next step.";
  const SEP = "\n\n";

  const rendered = i.messages.filter((m) => m.role !== "system").map(renderFull).filter(Boolean);
  const fixed = utf8Len(head) + utf8Len(SEP) + utf8Len(transcriptTitle) + utf8Len(SEP) + utf8Len(SEP) + utf8Len(footer);
  const room = i.maxBytes - fixed;
  const sepLen = utf8Len(SEP);
  const omittedLen = utf8Len(OMITTED) + sepLen;

  const total = rendered.reduce((n, r) => n + utf8Len(r), 0) + Math.max(0, rendered.length - 1) * sepLen;
  let body: string[];
  if (total <= room) {
    body = rendered;
  } else {
    // Newest first; the latest message is always kept (its tail when it alone is too large).
    const kept: string[] = [];
    let used = omittedLen;
    for (let k = rendered.length - 1; k >= 0; k--) {
      const r = rendered[k];
      const len = utf8Len(r) + (kept.length ? sepLen : 0);
      if (used + len <= room) { kept.push(r); used += len; continue; }
      if (!kept.length) kept.push(`…${tailBytes(r, Math.max(MIN_LATEST_BYTES, room - used - 3))}`);
      break;
    }
    kept.push(OMITTED);
    body = kept.reverse();
  }
  const transcript = body.length ? body.join(SEP) : "(empty)";
  return [head, transcriptTitle, transcript, footer].join(SEP);
}

export function buildAgyArgs(o: { model: string; schemaPath: string; mode: string; promptVia: "arg" | "stdin"; prompt: string; extraArgs?: string[] }): string[] {
  const args = [
    "--output-format", "stream-json",
    "--json-schema", o.schemaPath,
    "--mode", o.mode,
    "--model", o.model,
    "--disable-slash-commands",
    ...(o.extraArgs ?? []),
  ];
  if (o.promptVia === "stdin") args.push("--input-format", "stream-json");
  else args.push(`-p=${o.prompt}`);
  return args;
}

/** The stdin line for `--input-format stream-json`. */
export function stdinUserLine(prompt: string): string {
  return `${JSON.stringify({ event: "user", message: { role: "user", content: prompt } })}\n`;
}

// ---------------------------------------------------------------------------------------------------------------
// Streaming helpers

const SIMPLE_ESC: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

/** Decode a JSON string body (no quotes); stops before an incomplete escape at the end. */
function decodePartial(raw: string): string {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const c = raw[i];
    if (c !== "\\") { out += c; i++; continue; }
    if (i + 1 >= raw.length) break;
    const e = raw[i + 1];
    if (e === "u") {
      const hex = raw.slice(i + 2, i + 6);
      if (hex.length < 4 || !/^[0-9a-fA-F]{4}$/.test(hex)) break;
      const code = parseInt(hex, 16);
      if (code >= 0xd800 && code <= 0xdbff) {
        // High surrogate: wait for its pair.
        const lo = raw.slice(i + 6, i + 12);
        if (lo.length < 6) break;
        if (/^\\u[dD][c-fC-F][0-9a-fA-F]{2}$/.test(lo)) { out += String.fromCharCode(code, parseInt(lo.slice(2), 16)); i += 12; continue; }
        out += String.fromCharCode(code);
        i += 6;
        continue;
      }
      out += String.fromCharCode(code);
      i += 6;
      continue;
    }
    out += SIMPLE_ESC[e] ?? e;
    i += 2;
  }
  return out;
}

/** The settled part of the top-level `"text"` string value in an incomplete JSON document. */
export function partialTextField(jsonPrefix: string): string {
  const s = jsonPrefix;
  const stack: string[] = [];
  let expectingValue = false;
  let key: string | undefined;
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '"') {
      // Read the string body.
      let j = i + 1;
      while (j < s.length && s[j] !== '"') j += s[j] === "\\" ? 2 : 1;
      const closed = j < s.length;
      const body = s.slice(i + 1, Math.min(j, s.length));
      const atTop = stack.length === 1 && stack[0] === "{";
      if (atTop && expectingValue && key === "text") return decodePartial(body);
      if (!closed) return "";
      if (atTop && !expectingValue) key = decodePartial(body);
      i = j + 1;
      continue;
    }
    if (c === "{" || c === "[") { stack.push(c); expectingValue = false; i++; continue; }
    if (c === "}" || c === "]") { stack.pop(); i++; continue; }
    if (stack.length === 1 && stack[0] === "{") {
      if (c === ":") expectingValue = true;
      else if (c === ",") { expectingValue = false; key = undefined; }
    }
    i++;
  }
  return "";
}

const TOOL_KEYS = ["tool_call", "tool_use", "tool_name", "tool"] as const;

const nonEmpty = (v: unknown) =>
  v !== undefined && v !== null && v !== "" && v !== false && !(Array.isArray(v) && !v.length) && !(typeof v === "object" && !Array.isArray(v) && !Object.keys(v as object).length);

function labelOf(v: unknown, fallback: string): string {
  if (typeof v === "string") return v;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    for (const k of ["name", "tool_name", "toolName", "title", "type", "kind"]) if (typeof o[k] === "string" && o[k]) return o[k] as string;
  }
  return fallback;
}

const BENIGN_STEP_TYPES = new Set(["finish", "user_input", "agent_response", "planner_response", "thinking", "thought", "text_delta", "thinking_delta"]);

function findToolStep(v: unknown, depth: number, knownTools?: ReadonlySet<string>): string | undefined {
  if (depth > 5 || !v || typeof v !== "object") return undefined;
  if (Array.isArray(v)) {
    for (const x of v) { const hit = findToolStep(x, depth + 1, knownTools); if (hit) return hit; }
    return undefined;
  }
  const o = v as Record<string, unknown>;
  for (const k of TOOL_KEYS) if (nonEmpty(o[k])) return labelOf(o[k], k);
  for (const k of ["type", "kind", "step_type", "stepType"]) {
    const t = o[k];
    if (typeof t !== "string" || !t || BENIGN_STEP_TYPES.has(t)) continue;
    if (knownTools?.has(t) || (/tool|command|exec/i.test(t) && !/text|think|thought/i.test(t))) {
      const name = labelOf({ name: o.name ?? o.tool_name ?? o.title }, "");
      return name ? `${t}: ${name}` : t;
    }
  }
  for (const [k, x] of Object.entries(o)) {
    if (k === "text" || k === "delta" || k === "text_delta" || k === "thinking") continue;
    const hit = findToolStep(x, depth + 1, knownTools);
    if (hit) return hit;
  }
  return undefined;
}

/** A label when a stream event shows agy running one of its own tools; undefined otherwise. */
export function ownToolStep(event: unknown, knownTools?: ReadonlySet<string>): string | undefined {
  if (!event || typeof event !== "object" || Array.isArray(event)) return undefined;
  const e = event as Record<string, unknown>;
  if (e.event === "init" || e.event === "result" || e.event === "user") return undefined;
  const { event: _name, ...rest } = e;
  return findToolStep(rest, 0, knownTools);
}

/** Text delta carried by a `step_update` event, if any. */
export function stepTextDelta(event: unknown): string | undefined {
  if (!event || typeof event !== "object") return undefined;
  const e = event as Record<string, any>;
  if (e.event !== "step_update") return undefined;
  const pick = (o: any): string | undefined => {
    if (typeof o === "string") return o;
    if (!o || typeof o !== "object") return undefined;
    for (const k of ["text_delta", "delta", "text"]) {
      const v = o[k];
      if (typeof v === "string") return v;
      if (v && typeof v === "object") { const inner = pick(v); if (inner !== undefined) return inner; }
    }
    return undefined;
  };
  return pick(e.step_update) ?? pick(e.step) ?? pick(e);
}

// ---------------------------------------------------------------------------------------------------------------
// Structured output

export interface ParsedToolCall { name: string; argumentsJson: string; arguments: Record<string, unknown>; argumentsError?: string }

export class AgyJsonError extends Error {
  kind: "aborted" | "violation" | "agy" | "output" | "timeout" | "spawn";
  constructor(kind: AgyJsonError["kind"], message: string) {
    super(message);
    this.name = "AgyJsonError";
    this.kind = kind;
  }
}

const clipText = (s: string, n = 500) => (s.length > n ? `${s.slice(0, n)}…` : s);

export function parseStructured(value: unknown): { text: string; toolCalls: ParsedToolCall[] } {
  let v = value;
  if (typeof v === "string") {
    try { v = JSON.parse(v); } catch { throw new AgyJsonError("output", `agy structured output is not JSON: ${clipText(String(value))}`); }
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new AgyJsonError("output", `agy structured output is not an object: ${clipText(safeJson(v))}`);
  const o = v as Record<string, unknown>;
  if (!("text" in o) && !("tool_calls" in o)) throw new AgyJsonError("output", `agy structured output has neither text nor tool_calls: ${clipText(safeJson(o))}`);
  if (o.text !== undefined && o.text !== null && typeof o.text !== "string") throw new AgyJsonError("output", "agy structured output: text is not a string");
  const rawCalls = o.tool_calls ?? [];
  if (!Array.isArray(rawCalls)) throw new AgyJsonError("output", "agy structured output: tool_calls is not an array");
  const toolCalls: ParsedToolCall[] = [];
  for (const c of rawCalls) {
    if (!c || typeof c !== "object" || typeof (c as any).name !== "string" || !(c as any).name) {
      throw new AgyJsonError("output", `agy structured output: malformed tool call ${clipText(safeJson(c))}`);
    }
    const name = (c as any).name as string;
    const rawArgs = (c as any).arguments_json;
    const argumentsJson = typeof rawArgs === "string" ? rawArgs : rawArgs === undefined ? "" : safeJson(rawArgs);
    let parsed: unknown;
    let error: string | undefined;
    try { parsed = JSON.parse(argumentsJson); } catch (e) { error = `arguments_json is not valid JSON (${(e as Error).message}): ${argumentsJson}`; }
    if (!error && (!parsed || typeof parsed !== "object" || Array.isArray(parsed))) error = `arguments_json is not a JSON object: ${argumentsJson}`;
    toolCalls.push(error
      ? { name, argumentsJson, arguments: {}, argumentsError: error }
      : { name, argumentsJson, arguments: parsed as Record<string, unknown> });
  }
  return { text: typeof o.text === "string" ? o.text : "", toolCalls };
}

/** Structured output from a `result` event: `result.structured_output`, top-level `structured_output`, or a JSON `response`. */
function structuredFrom(ev: Record<string, any>): unknown {
  const r = ev.result && typeof ev.result === "object" ? ev.result : {};
  if (r.structured_output !== undefined && r.structured_output !== null) return r.structured_output;
  if (ev.structured_output !== undefined && ev.structured_output !== null) return ev.structured_output;
  const response = r.response ?? ev.response;
  if (typeof response === "string") {
    try { return JSON.parse(response); } catch {
      const m = /```(?:json)?\s*([\s\S]*?)```/.exec(response);
      if (m) { try { return JSON.parse(m[1]); } catch {} }
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Process driver

export interface AgyJsonTurnResult {
  text: string;
  toolCalls: ParsedToolCall[];
  /** Summed over all of agy's internal model calls for the run (token spend), except `context`. */
  usage: { input: number; output: number; thinking: number; cacheRead: number; total: number; context: number };
  numTurns?: number;
  conversationId?: string;
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/**
 * Context size of an `agy -p` run: the last model call's prompt (input + cache reads) plus its output.
 *
 * The result's usage is summed over every internal call (`num_turns`), and its `total_tokens` leaves out cache reads,
 * so neither is a context size. Each DONE `step_update` carries that one call's usage; the last one is the final
 * context. Falls back to the result's input + cache reads + output when no step reported usage.
 */
export function jsonContextTokens(lastStep: Record<string, unknown> | undefined, result: Record<string, unknown>): number {
  const s = lastStep && num(lastStep.input_tokens) + num(lastStep.cache_read_tokens) > 0 ? lastStep : result;
  return num(s.input_tokens) + num(s.cache_read_tokens) + num(s.output_tokens);
}
const RESULT_EXIT_GRACE_MS = 3000;
const KILL_GRACE_MS = 2000;

export async function runAgyJsonTurn(o: {
  command: string;
  cwd: string;
  model: string;
  prompt: string;
  toolNames: string[];
  config: AgyJsonConfig;
  signal?: AbortSignal;
  onText?(delta: string): void;
  onEvent?(e: unknown): void;
}): Promise<AgyJsonTurnResult> {
  if (o.signal?.aborted) throw new AgyJsonError("aborted", "Request was aborted");
  const dir = await mkdtemp(join(tmpdir(), "agy-json-"));
  try {
    const schemaPath = join(dir, "schema.json");
    await writeFile(schemaPath, JSON.stringify(buildToolCallSchema(o.toolNames)));
    if (o.signal?.aborted) throw new AgyJsonError("aborted", "Request was aborted");
    const args = buildAgyArgs({ model: o.model, schemaPath, mode: o.config.mode, promptVia: o.config.promptVia, prompt: o.prompt, extraArgs: o.config.extraArgs });
    return await drive(o, args);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

function drive(o: Parameters<typeof runAgyJsonTurn>[0], args: string[]): Promise<AgyJsonTurnResult> {
  return new Promise<AgyJsonTurnResult>((resolve, reject) => {
    let failure: AgyJsonError | undefined;
    let resultEv: Record<string, any> | undefined;
    let conversationId: string | undefined;
    let knownTools: Set<string> | undefined;
    let lastStepUsage: Record<string, unknown> | undefined;
    let raw = "";
    let sent = "";
    let stderr = "";
    let lineBuf = "";
    let settled = false;
    let exited = false;
    const timers: NodeJS.Timeout[] = [];

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(o.command, args, { cwd: o.cwd, stdio: ["pipe", "pipe", "pipe"] });
    } catch (e) {
      reject(new AgyJsonError("spawn", `could not start agy (${o.command}): ${(e as Error).message}`));
      return;
    }

    const cleanup = () => {
      for (const t of timers) clearTimeout(t);
      o.signal?.removeEventListener("abort", onAbort);
    };
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    const kill = () => {
      if (exited) return;
      try { child.kill("SIGTERM"); } catch {}
      const t = setTimeout(() => { if (!exited) { try { child.kill("SIGKILL"); } catch {} } }, KILL_GRACE_MS);
      timers.push(t);
    };
    const fail = (err: AgyJsonError) => {
      if (failure || settled) return;
      failure = err;
      kill();
    };
    function onAbort() { fail(new AgyJsonError("aborted", "Request was aborted")); }
    o.signal?.addEventListener("abort", onAbort, { once: true });
    timers.push(setTimeout(() => fail(new AgyJsonError("timeout", `agy did not finish within ${Math.round(o.config.timeoutMs / 1000)}s; the turn was stopped.`)), o.config.timeoutMs));

    const emitText = () => {
      const t = partialTextField(raw);
      if (t.length > sent.length && t.startsWith(sent)) {
        const delta = t.slice(sent.length);
        sent = t;
        try { o.onText?.(delta); } catch {}
      }
    };

    const handle = (line: string) => {
      if (!line.trim() || failure) return;
      let ev: unknown;
      try { ev = JSON.parse(line); } catch { return; }
      if (!ev || typeof ev !== "object" || Array.isArray(ev)) return;
      try { o.onEvent?.(ev); } catch {}
      const e = ev as Record<string, any>;
      if (e.event === "init" && Array.isArray(e.init?.tools)) {
        knownTools = new Set(e.init.tools.filter((t: unknown): t is string => typeof t === "string" && !BENIGN_STEP_TYPES.has(t)));
      }
      const own = ownToolStep(e, knownTools);
      if (own) { fail(new AgyJsonError("violation", `agy used its own tool (${own}) instead of returning tool_calls; the turn was stopped.`)); return; }
      if (typeof e.conversation_id === "string") conversationId = e.conversation_id;
      if (e.event === "step_update") {
        const su = e.step_update?.usage;
        if (su && typeof su === "object" && !Array.isArray(su)) lastStepUsage = su;
        const d = stepTextDelta(e);
        if (d) { raw += d; emitText(); }
      } else if (e.event === "result" || (e.event === undefined && ("structured_output" in e || "status" in e))) {
        resultEv = e;
        if (typeof e.result?.conversation_id === "string") conversationId = e.result.conversation_id;
        // agy should exit right after the result; do not wait forever if it lingers.
        timers.push(setTimeout(() => { if (!exited) kill(); }, RESULT_EXIT_GRACE_MS));
      }
    };

    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      lineBuf += chunk;
      let nl: number;
      while ((nl = lineBuf.indexOf("\n")) >= 0) {
        const line = lineBuf.slice(0, nl);
        lineBuf = lineBuf.slice(nl + 1);
        handle(line);
      }
    });
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4000); });
    child.stdin!.on("error", () => {});
    if (o.config.promptVia === "stdin") child.stdin!.end(stdinUserLine(o.prompt));
    else child.stdin!.end();

    child.on("error", (err: NodeJS.ErrnoException) => {
      if (child.pid === undefined || err.code === "ENOENT") {
        exited = true;
        settle(() => reject(new AgyJsonError("spawn", `could not start agy (${o.command}): ${err.message}`)));
      }
    });

    child.on("close", (code, sig) => {
      exited = true;
      if (lineBuf) { handle(lineBuf); lineBuf = ""; }
      settle(() => {
        if (failure) return reject(failure);
        if (!resultEv) {
          const tail = stderr.trim().slice(-500);
          return reject(new AgyJsonError("agy", `agy exited (${code ?? sig}) without a result${tail ? `: ${tail}` : ""}`));
        }
        const r: Record<string, any> = resultEv.result && typeof resultEv.result === "object" ? resultEv.result : resultEv;
        if (r.status === "ERROR") {
          const msg = typeof r.error === "string" ? r.error : r.error ? safeJson(r.error) : "unknown error";
          return reject(new AgyJsonError("agy", `agy error: ${msg}`));
        }
        let parsed: { text: string; toolCalls: ParsedToolCall[] };
        try {
          const structured = structuredFrom(resultEv);
          if (structured === undefined) throw new AgyJsonError("output", `agy returned no structured output${typeof r.response === "string" ? `: ${clipText(r.response)}` : ""}`);
          parsed = parseStructured(structured);
        } catch (e) {
          return reject(e instanceof AgyJsonError ? e : new AgyJsonError("output", (e as Error).message));
        }
        if (parsed.text.length > sent.length && parsed.text.startsWith(sent)) {
          const delta = parsed.text.slice(sent.length);
          sent = parsed.text;
          try { o.onText?.(delta); } catch {}
        }
        const u = r.usage ?? {};
        resolve({
          text: parsed.text,
          toolCalls: parsed.toolCalls,
          usage: {
            input: num(u.input_tokens),
            output: num(u.output_tokens),
            thinking: num(u.thinking_tokens),
            cacheRead: num(u.cache_read_tokens),
            total: num(u.total_tokens) || num(u.input_tokens) + num(u.output_tokens) + num(u.cache_read_tokens),
            context: jsonContextTokens(lastStepUsage, u),
          },
          ...(typeof r.num_turns === "number" ? { numTurns: r.num_turns } : {}),
          ...(conversationId ? { conversationId } : {}),
        });
      });
    });
  });
}

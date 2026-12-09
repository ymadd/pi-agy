/**
 * streamSimple for the `agy` provider: one pi request = one ACP prompt turn in Antigravity.
 *
 * agy runs its own tools; pi only shows what happens. Message chunks become text, thought chunks and agy's tool
 * steps become thinking, and the turn ends with a plain assistant message (never a pi tool call).
 */
import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AcpClient, AcpToolCall, AcpUpdate } from "./acp.ts";
import type { Binding } from "./bindings.ts";
import { resolveAgyModelId } from "./models.ts";
import { buildPrompt, type Msg } from "./prompt.ts";
import { protectedPathTouched } from "./permissions.ts";
import { acpContextUsed, applyAcpUsage } from "./usage.ts";

export type { Binding };

export interface AgyConfig {
  command: string;
  args: string[];
  /** ACP mode set on new sessions: default | accept-edits | auto | plan. */
  mode: string;
  /** agy model id prefix; the thinking level is appended (gemini-4-neon-high). */
  modelPrefix: string;
  defaultLevel: "low" | "medium" | "high" | "xhigh";
  /** Earlier conversation sent when agy starts a session mid-conversation (characters, from the end). */
  handoffChars: number;
  /** Refuse to start a turn when the 5-hour Gemini quota left is below this fraction (0 disables). */
  minFiveHourRemaining: number;
  /** Refuse to start a turn when the weekly Gemini quota left is below this fraction (0 disables). */
  minWeeklyRemaining: number;
}

export interface TurnInfo {
  ctx?: ExtensionContext;
  cwd: string;
  signal?: AbortSignal;
  /** True for read-only direct calls (e.g. Strata read modes): blocks file writes. */
  readOnly?: boolean;
  /** True for tool-less direct sub-LLM calls (e.g. RLM llm()/llm_batch() targeting agy): blocks all tool permissions. */
  noTools?: boolean;
  /** Permission requests refused this turn. */
  denials: string[];
}

export interface Runtime {
  client: AcpClient;
  config(): AgyConfig;
  /** Latest extension context and cwd for a pi session (`known` is false when `piSessionId` is missing or not a registered pi session). */
  contextFor(piSessionId: string | undefined): { ctx?: ExtensionContext; cwd: string; known: boolean };
  getBinding(piSessionId: string): Binding | undefined;
  setBinding(piSessionId: string, b: Binding | undefined): void;
  /** Active turns by agy session id; the permission handler reads them. */
  turns: Map<string, TurnInfo>;
  /** Throws when the quota guard says no. */
  beforeTurn(): Promise<void>;
  /** `mcpServers` for new/loaded agy sessions (the pi MCP bridge); empty when disabled. */
  mcpServers?(): Promise<unknown[]>;
  /** Signature of the active MCP bridge config; a mismatch rotates pre-existing agy bindings automatically. */
  bridgeSignature?(): string;
  afterTurn(): void;
  log(line: string): void;
}

/** Appends text/thinking to the assistant message, opening and closing content blocks as the kind changes. */
class Writer {
  private open: { kind: "text" | "thinking"; index: number } | undefined;
  private readonly stream: AssistantMessageEventStream;
  private readonly output: AssistantMessage;
  constructor(stream: AssistantMessageEventStream, output: AssistantMessage) { this.stream = stream; this.output = output; }

  private ensure(kind: "text" | "thinking") {
    if (this.open?.kind === kind) return this.open.index;
    this.close();
    const index = this.output.content.length;
    if (kind === "text") {
      this.output.content.push({ type: "text", text: "" });
      this.stream.push({ type: "text_start", contentIndex: index, partial: this.output });
    } else {
      this.output.content.push({ type: "thinking", thinking: "" });
      this.stream.push({ type: "thinking_start", contentIndex: index, partial: this.output });
    }
    this.open = { kind, index };
    return index;
  }

  text(delta: string) {
    if (!delta) return;
    const i = this.ensure("text");
    (this.output.content[i] as { text: string }).text += delta;
    this.stream.push({ type: "text_delta", contentIndex: i, delta, partial: this.output });
  }

  thinking(delta: string) {
    if (!delta) return;
    const i = this.ensure("thinking");
    (this.output.content[i] as { thinking: string }).thinking += delta;
    this.stream.push({ type: "thinking_delta", contentIndex: i, delta, partial: this.output });
  }

  close() {
    const o = this.open;
    if (!o) return;
    this.open = undefined;
    const block = this.output.content[o.index] as any;
    if (o.kind === "text") this.stream.push({ type: "text_end", contentIndex: o.index, content: block.text, partial: this.output });
    else this.stream.push({ type: "thinking_end", contentIndex: o.index, content: block.thinking, partial: this.output });
  }
}

const toolLabel = (tc: AcpToolCall) => {
  const name = tc.name ?? tc.kind ?? "tool";
  const title = tc.title && tc.title !== name ? tc.title : "";
  return title ? `${name}: ${title}` : name;
};

export function createAgyStream(rt: Runtime) {
  return function streamAgy(model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream {
    const stream = createAssistantMessageEventStream();
    const output: AssistantMessage = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "pending" as AssistantMessage["stopReason"],
      timestamp: Date.now(),
    };

    (async () => {
      const client = rt.client;
      const signal = options?.signal;
      const messages = context.messages as unknown as Msg[];
      const piSessionId = options?.sessionId;
      let ctx: ExtensionContext | undefined;
      let direct = true;
      let agySid: string | undefined;
      let started = false;
      let violation: string | undefined;
      let onAbort: (() => void) | undefined;
      try {
        if (signal?.aborted) throw new Error("aborted");
        const cfg = rt.config();
        const resolved = rt.contextFor(piSessionId);
        ctx = resolved.ctx;
        const cwd = resolved.cwd;
        // Missing or unregistered pi session id: a direct call from another extension (e.g. critique / cascade with a throwaway uuidv7).
        direct = !piSessionId || !resolved.known;
        const modelId = resolveAgyModelId(model.id, options?.reasoning as string | undefined, cfg);
        await rt.beforeTurn();
        await client.ensureStarted();
        let mcpServers: unknown[] = [];
        // Only for pi sessions: direct calls (e.g. llm_batch sub-calls routed to agy) get no bridge, so they cannot recurse.
        if (!direct) {
          try { mcpServers = (await rt.mcpServers?.()) ?? []; } catch (e) { rt.log(`mcp bridge unavailable: ${(e as Error).message}`); }
        }

        // Find or create the agy session.
        let binding = direct ? undefined : rt.getBinding(piSessionId!);
        let bound = false;
        const expectedBridgeSig = !direct ? rt.bridgeSignature?.() : undefined;
        if (binding && binding.cwd !== cwd) binding = undefined; // agy sessions are tied to their workspace
        if (binding && expectedBridgeSig !== undefined && binding.bridgeSig !== expectedBridgeSig) {
          rt.log(`mcp bridge changed (${binding.bridgeSig ?? "none"} → ${expectedBridgeSig}); starting a fresh agy session`);
          try {
            if (ctx?.hasUI) {
              ctx.ui.notify(
                `agy: pi MCP bridge updated (${expectedBridgeSig}) — starting a fresh Antigravity session with conversation handoff.`,
                "info",
              );
            }
          } catch {}
          binding = undefined;
        }
        if (binding) {
          if (!client.liveSessions.has(binding.agySessionId)) {
            try {
              await client.loadSession(binding.agySessionId, cwd, mcpServers);
              binding = { ...binding, modelId: undefined, ...(expectedBridgeSig !== undefined ? { bridgeSig: expectedBridgeSig } : {}) };
            } catch (e) {
              rt.log(`session/load ${binding.agySessionId} failed, starting a new session: ${(e as Error).message}`);
              binding = undefined;
            }
          }
          if (binding) { agySid = binding.agySessionId; bound = true; }
        }
        const append = direct ? getCurrentSystemPrompt(context.messages).trim() || undefined : undefined;
        const noTools = direct && /\bThis call is tool-less\b/i.test(append ?? "");
        const readOnly = noTools || (direct && /\bThis run is read-only\b/i.test(append ?? ""));
        if (!agySid) {
          const ns = await client.newSession(cwd, append, mcpServers);
          agySid = ns.sessionId;
          const targetMode = readOnly ? "plan" : cfg.mode;
          if (targetMode && ns.modes?.currentModeId !== targetMode) {
            try { await client.setMode(agySid, targetMode); } catch (e) { rt.log(`set_mode ${targetMode} failed: ${(e as Error).message}`); }
          }
          binding = {
            agySessionId: agySid,
            cwd,
            modelId: ns.models?.currentModelId,
            ...(expectedBridgeSig !== undefined ? { bridgeSig: expectedBridgeSig } : {}),
          };
        }
        if (binding!.modelId !== modelId) {
          await client.setModel(agySid, modelId);
          binding = { ...binding!, modelId };
        }
        if (!direct) rt.setBinding(piSessionId!, binding);

        const built = buildPrompt(messages, { provider: model.provider, bound, handoffChars: cfg.handoffChars });
        let payload: unknown = { sessionId: agySid, model: modelId, prompt: built.blocks };
        const replaced = await options?.onPayload?.(payload, model);
        if (replaced !== undefined) payload = replaced;
        const promptBlocks = (payload as any).prompt ?? built.blocks;

        const writer = new Writer(stream, output);
        const seen = new Map<string, { label: string; done: boolean }>();
        const setWorking = (msg?: string) => {
          try { if (!direct && ctx?.hasUI) ctx.ui.setWorkingMessage(msg); } catch {}
        };
        const syncWorking = () => {
          const active = [...seen.values()].reverse().find((e) => !e.done);
          setWorking(active ? `agy: ${active.label.slice(0, 80)}` : undefined);
        };
        const sid = agySid;
        // Context occupancy agy reports after each internal model call (`usage_update.used`); the prompt result's usage
        // is summed over all of a turn's internal calls, so it is not a context size.
        let contextUsed: number | undefined;
        client.listen(sid, (u: AcpUpdate) => {
          void options?.onProviderStreamEvent?.(u, model);
          switch (u.sessionUpdate) {
            case "usage_update":
              contextUsed = acpContextUsed(u) ?? contextUsed;
              break;
            case "agent_message_chunk":
              if (u.content?.type === "text") writer.text(u.content.text);
              break;
            case "agent_thought_chunk":
              if (u.content?.type === "text") writer.thinking(u.content.text);
              break;
            case "tool_call": {
              const tc = u as unknown as AcpToolCall;
              const label = toolLabel(tc);
              if (!seen.has(tc.toolCallId)) { seen.set(tc.toolCallId, { label, done: false }); writer.thinking(`\n▸ ${label}\n`); }
              syncWorking();
              const hit = protectedPathTouched(tc, cwd);
              if (hit && !violation) {
                violation = `agy touched the protected path ${hit}; the turn was stopped.`;
                client.cancel(sid);
              }
              break;
            }
            case "tool_call_update": {
              const tc = u as unknown as AcpToolCall;
              const entry = seen.get(tc.toolCallId);
              if (entry && !entry.done && (tc.status === "completed" || tc.status === "failed")) {
                entry.done = true;
                writer.thinking(`  ${tc.status === "failed" ? "✗ failed" : "✓ done"}: ${entry.label}\n`);
                syncWorking();
              }
              break;
            }
          }
        });
        const turn: TurnInfo = { ctx, cwd, signal, readOnly, noTools, denials: [] };
        rt.turns.set(sid, turn);
        onAbort = () => client.cancel(sid);
        signal?.addEventListener("abort", onAbort, { once: true });

        stream.push({ type: "start", partial: output });
        started = true;
        const result = await client.prompt(sid, promptBlocks);
        // agy tends to end the turn silently after a refused permission; say why instead of an empty reply.
        if (!output.content.some((b) => b.type === "text" && b.text.trim()) && !signal?.aborted && !violation) {
          writer.text(turn.denials.length
            ? `agy stopped after a blocked action:\n${turn.denials.map((d) => `- ${d}`).join("\n")}`
            : "(agy ended the turn without a reply)");
        }
        writer.close();

        applyAcpUsage(output.usage, result.usage, contextUsed);

        if (violation) throw new Error(violation);
        if (signal?.aborted || result.stopReason === "cancelled") {
          output.stopReason = "aborted";
          output.errorMessage = "Request was aborted";
          stream.push({ type: "error", reason: "aborted", error: output });
        } else if (result.stopReason === "refusal") {
          throw new Error("agy refused the request");
        } else {
          output.stopReason = result.stopReason === "max_tokens" || result.stopReason === "max_turn_requests" ? "length" : "stop";
          stream.push({ type: "done", reason: output.stopReason as "stop" | "length", message: output });
        }
        stream.end();
      } catch (error) {
        output.stopReason = (signal?.aborted && !violation ? "aborted" : "error") as AssistantMessage["stopReason"];
        output.errorMessage = error instanceof Error ? error.message : String(error);
        if (!started) { /* setup failed before start: terminate directly with error */ }
        stream.push({ type: "error", reason: output.stopReason as "aborted" | "error", error: output });
        stream.end();
      } finally {
        try { if (!direct && ctx?.hasUI) ctx.ui.setWorkingMessage(); } catch {}
        if (onAbort) signal?.removeEventListener("abort", onAbort);
        if (agySid) {
          client.listen(agySid, undefined);
          rt.turns.delete(agySid);
          if (direct) void client.closeSession(agySid);
        }
        try { rt.afterTurn(); } catch {}
      }
    })();

    return stream;
  };
}

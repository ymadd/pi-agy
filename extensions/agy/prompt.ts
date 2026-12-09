/**
 * Turn pi's transcript into the next ACP prompt.
 *
 * agy keeps its own conversation, so pi sends only what agy has not seen:
 *   - bound session, only user messages since agy's last reply → those messages as they are;
 *   - bound session, but another model spoke in between → that stretch as a transcript, then the request;
 *   - new session (first use, or switched to agy mid-conversation) → the earlier conversation, capped to
 *     `handoffChars` from the end, as context, then the request.
 * pi's own system prompt and tool declarations are never sent: agy works with its own tools and instructions.
 * Direct calls (no pi session id: other extensions using agy as a processing model) pass their system prompt through
 * ACP's `systemPrompt.append` instead.
 */
import type { AcpContentBlock } from "./acp.ts";

type Block = { type: string; [k: string]: any };
export type Msg = { role: string; content: string | Block[]; provider?: string; toolName?: string; [k: string]: any };

const TOOL_ARGS_CHARS = 300;
const TOOL_RESULT_CHARS = 1500;

function textOf(content: Msg["content"]): string {
  if (typeof content === "string") return content;
  return content.filter((b) => b.type === "text").map((b) => b.text as string).join("\n");
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** One message as transcript text (images become placeholders, thinking is dropped). */
export function renderMessage(m: Msg): string {
  if (m.role === "user") {
    const parts = typeof m.content === "string" ? [m.content] : m.content.map((b) => (b.type === "text" ? b.text : b.type === "image" ? "[image]" : ""));
    return `[user]\n${parts.filter(Boolean).join("\n")}`;
  }
  if (m.role === "assistant") {
    const blocks = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
    const parts = blocks.map((b) => {
      if (b.type === "text") return b.text;
      if (b.type === "toolCall") return `[called ${b.name}(${clip(JSON.stringify(b.arguments ?? {}), TOOL_ARGS_CHARS)})]`;
      return "";
    });
    return `[assistant${m.provider ? ` · ${m.provider}` : ""}]\n${parts.filter(Boolean).join("\n")}`;
  }
  if (m.role === "toolResult") return `[result of ${m.toolName ?? "tool"}${m.isError ? " (error)" : ""}]\n${clip(textOf(m.content), TOOL_RESULT_CHARS)}`;
  return "";
}

/** Messages rendered newest-first until `limit` characters, returned oldest-first. */
export function renderCapped(messages: Msg[], limit: number): string {
  const out: string[] = [];
  let used = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const r = renderMessage(messages[i]);
    if (!r) continue;
    if (used + r.length > limit) {
      const room = limit - used;
      if (room > 200) out.push(`…${r.slice(r.length - room)}`);
      out.push("(earlier messages omitted)");
      break;
    }
    out.push(r);
    used += r.length + 2;
  }
  return out.reverse().join("\n\n");
}

function userBlocks(messages: Msg[]): AcpContentBlock[] {
  const blocks: AcpContentBlock[] = [];
  for (const m of messages) {
    if (typeof m.content === "string") { if (m.content) blocks.push({ type: "text", text: m.content }); continue; }
    for (const b of m.content) {
      if (b.type === "text" && b.text) blocks.push({ type: "text", text: b.text });
      else if (b.type === "image" && b.data) blocks.push({ type: "image", mimeType: b.mimeType, data: b.data });
    }
  }
  return blocks;
}

export interface BuildOptions {
  /** Provider id of agy's own replies in the transcript. */
  provider: string;
  /** True when this pi session already has an agy session that has seen the conversation up to its last reply. */
  bound: boolean;
  handoffChars: number;
}

export interface BuiltPrompt { blocks: AcpContentBlock[]; handedOff: boolean }

export function buildPrompt(messages: Msg[], opts: BuildOptions): BuiltPrompt {
  const convo = messages.filter((m) => m.role !== "system");
  let firstTrailingUser = convo.length;
  while (firstTrailingUser > 0 && convo[firstTrailingUser - 1].role === "user") firstTrailingUser--;
  const request = convo.slice(firstTrailingUser);
  let lastAgy = -1;
  for (let i = convo.length - 1; i >= 0; i--) if (convo[i].role === "assistant" && convo[i].provider === opts.provider) { lastAgy = i; break; }

  // Context agy has not seen: since its last reply when bound, otherwise everything before the request.
  const unseenStart = opts.bound && lastAgy >= 0 ? lastAgy + 1 : 0;
  const unseen = convo.slice(unseenStart, firstTrailingUser);

  const blocks: AcpContentBlock[] = [];
  let handedOff = false;
  if (unseen.length) {
    const tag = opts.bound && lastAgy >= 0 ? "conversation_since_your_last_reply" : "previous_conversation";
    const note = tag === "previous_conversation"
      ? "Earlier conversation in the user's pi session (another assistant may have answered). Use it as context; your task is the request after it."
      : "While you were not selected, the user's pi session continued with another assistant. Use it as context.";
    blocks.push({ type: "text", text: `<${tag}>\n${note}\n\n${renderCapped(unseen, opts.handoffChars)}\n</${tag}>` });
    handedOff = true;
  }
  const req = userBlocks(request);
  if (req.length) blocks.push(...req);
  else blocks.push({ type: "text", text: "Continue." });
  return { blocks, handedOff };
}

export type AgyLevel = "low" | "medium" | "high" | "xhigh";
const LEVELS = ["low", "medium", "high", "xhigh"] as const;

export function agyLevel(reasoning: string | undefined, fallback: AgyLevel): AgyLevel {
  if (!reasoning || reasoning === "off") return fallback;
  if ((LEVELS as readonly string[]).includes(reasoning)) return reasoning as AgyLevel;
  if (reasoning === "minimal") return "low";
  if (reasoning === "max") return "xhigh";
  return fallback;
}


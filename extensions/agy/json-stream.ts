/**
 * streamSimple for the `agy-json` API: one pi request = one `agy -p --json-schema` run.
 *
 * agy answers with `{ text, tool_calls }` and pi executes the tool calls like any other provider's. Every turn is a
 * fresh agy conversation carrying the whole transcript (no `--conversation`), so parallel fleet / swarm runs are safe
 * and the agy-acp bindings are never touched.
 */
import { randomUUID } from "node:crypto";
import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type ToolCall,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { AGY_JSON_DEFAULTS, buildJsonPrompt, promptByteLimit, runAgyJsonTurn, type AgyJsonConfig } from "./json-core.ts";
import { resolveAgyModelId } from "./models.ts";
import type { Msg } from "./prompt.ts";
import type { Runtime } from "./stream.ts";

export type { AgyJsonConfig } from "./json-core.ts";

export interface JsonRuntime extends Pick<Runtime, "config" | "contextFor" | "beforeTurn" | "afterTurn" | "log"> {
  jsonConfig?(): Partial<AgyJsonConfig>;
}

export function createAgyJsonStream(rt: JsonRuntime) {
  return function streamAgyJson(model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream {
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
      const signal = options?.signal;
      let textIndex: number | undefined;
      const openText = () => {
        if (textIndex !== undefined) return textIndex;
        textIndex = output.content.length;
        output.content.push({ type: "text", text: "" });
        stream.push({ type: "text_start", contentIndex: textIndex, partial: output });
        return textIndex;
      };
      const writeText = (delta: string) => {
        if (!delta) return;
        const i = openText();
        (output.content[i] as { text: string }).text += delta;
        stream.push({ type: "text_delta", contentIndex: i, delta, partial: output });
      };
      const closeText = (finalText?: string) => {
        if (textIndex === undefined) return;
        const block = output.content[textIndex] as { text: string };
        if (finalText !== undefined && finalText && block.text !== finalText) block.text = finalText;
        stream.push({ type: "text_end", contentIndex: textIndex, content: block.text, partial: output });
      };
      try {
        if (signal?.aborted) throw new Error("aborted");
        await rt.beforeTurn();
        const cfg = rt.config();
        const jcfg: AgyJsonConfig = { ...AGY_JSON_DEFAULTS, ...(rt.jsonConfig?.() ?? {}) };
        const tools = getCurrentTools(context.messages);
        const system = getCurrentSystemPrompt(context.messages);
        const modelId = resolveAgyModelId(model.id, options?.reasoning as string | undefined, cfg);
        const { cwd } = rt.contextFor(options?.sessionId);
        const prompt = buildJsonPrompt({
          system,
          tools: tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
          messages: context.messages as unknown as Msg[],
          maxBytes: promptByteLimit(jcfg),
        });

        stream.push({ type: "start", partial: output });
        const result = await runAgyJsonTurn({
          command: cfg.command,
          cwd,
          model: modelId,
          prompt,
          toolNames: tools.map((t) => t.name),
          config: jcfg,
          signal,
          onText: writeText,
          onEvent: (e) => { void options?.onProviderStreamEvent?.(e, model); },
        });
        if (result.numTurns !== undefined && result.numTurns > 1) rt.log(`agy-json: agy reported ${result.numTurns} turns`);

        if (!result.text.trim() && !result.toolCalls.length && textIndex === undefined) writeText("(agy returned an empty reply)");
        closeText(result.text);

        for (const tc of result.toolCalls) {
          const index = output.content.length;
          const toolCall: ToolCall = {
            type: "toolCall",
            id: `agy_${randomUUID()}`,
            name: tc.name,
            arguments: tc.arguments as ToolCall["arguments"],
            ...(tc.argumentsError ? { argumentsError: tc.argumentsError } : {}),
          };
          output.content.push(toolCall);
          stream.push({ type: "toolcall_start", contentIndex: index, partial: output });
          stream.push({ type: "toolcall_delta", contentIndex: index, delta: tc.argumentsJson, partial: output });
          stream.push({ type: "toolcall_end", contentIndex: index, toolCall, partial: output });
        }

        output.usage.input = result.usage.input;
        output.usage.output = result.usage.output;
        output.usage.cacheRead = result.usage.cacheRead;
        (output.usage as any).reasoning = result.usage.thinking;
        // pi reads totalTokens as the context size; the other fields are summed over agy's internal calls.
        output.usage.totalTokens = result.usage.context || result.usage.total || output.usage.input + output.usage.cacheRead + output.usage.output;

        output.stopReason = result.toolCalls.length ? "toolUse" : "stop";
        stream.push({ type: "done", reason: output.stopReason as "toolUse" | "stop", message: output });
        stream.end();
      } catch (error) {
        output.stopReason = (signal?.aborted ? "aborted" : "error") as AssistantMessage["stopReason"];
        output.errorMessage = output.stopReason === "aborted" ? "Request was aborted" : error instanceof Error ? error.message : String(error);
        stream.push({ type: "error", reason: output.stopReason as "aborted" | "error", error: output });
        stream.end();
      } finally {
        rt.afterTurn();
      }
    })();

    return stream;
  };
}

// agy/json-core: schema, prompt, partial parsing, tool_calls conversion and the process driver against a fake agy.
// The real agy CLI is never started: every run uses a node script written to a tmp directory.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  AGY_JSON_DEFAULTS,
  AgyJsonError,
  buildAgyArgs,
  buildJsonPrompt,
  buildToolCallSchema,
  ownToolStep,
  parseStructured,
  jsonContextTokens,
  partialTextField,
  runAgyJsonTurn,
  type AgyJsonConfig,
} from "../extensions/agy/json-core.ts";

const root = mkdtempSync(join(tmpdir(), "agy-json-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

const FAKE = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const MODE = process.env.__MODE__;
const LOG = __LOG__;
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const argv = process.argv.slice(2);
fs.writeFileSync(path.join(LOG, "argv.json"), JSON.stringify(argv));
fs.writeFileSync(path.join(LOG, "pid"), String(process.pid));
const si = argv.indexOf("--json-schema");
if (si >= 0) { fs.writeFileSync(path.join(LOG, "schema-path"), argv[si + 1]); fs.copyFileSync(argv[si + 1], path.join(LOG, "schema.json")); }
const usage = { input_tokens: 12000, output_tokens: 40, thinking_tokens: 7, cache_read_tokens: 100, total_tokens: 12147 };
const result = (extra) => out({ event: "result", result: { conversation_id: "conv-1", status: "SUCCESS", response: "", num_turns: 1, usage, ...extra } });
const init = () => out({ event: "init", conversation_id: "conv-1", init: { cwd: process.cwd(), tools: ["view_file", "run_command"] } });
const structured = { text: "Hello \"world\"\nline2", tool_calls: [] };
const streamDeltas = (s, n) => { for (let i = 0; i < s.length; i += n) out({ event: "step_update", step_update: { type: "text_delta", text_delta: s.slice(i, i + n) } }); };
switch (MODE) {
  case "ok": {
    init();
    const s = JSON.stringify(structured);
    streamDeltas(s, 5);
    process.stdout.write("this is not json\n");
    result({ structured_output: structured, num_turns: 2 });
    break;
  }
  case "tools": {
    init();
    result({ structured_output: { text: "", tool_calls: [
      { name: "read", arguments_json: "{\"path\":\"f.txt\"}" },
      { name: "bash", arguments_json: "not json" },
      { name: "nope", arguments_json: "[1,2]" },
    ] } });
    break;
  }
  case "response": { init(); result({ response: JSON.stringify({ text: "from response", tool_calls: [] }) }); break; }
  case "badshape": { init(); result({ response: "plain words" }); break; }
  case "error": { init(); out({ event: "result", result: { conversation_id: "conv-1", status: "ERROR", error: "quota exhausted", num_turns: 0, usage } }); process.exit(1); }
  case "noresult": { init(); process.stderr.write("x".repeat(800) + "fatal: boom"); process.exit(3); }
  case "hang": { process.on("SIGTERM", () => {}); init(); setInterval(() => {}, 1000); break; }
  case "tool": { init(); out({ event: "step_update", step_update: { type: "tool_call", tool_call: { name: "run_command", args: { CommandLine: "ls" } } } }); setInterval(() => {}, 1000); break; }
  case "real_tool": { init(); out({ event: "step_update", step_update: { step_index: 0, state: "DONE", step_type: "user_input" } }); out({ event: "step_update", step_update: { step_index: 1, state: "RUNNING", step_type: "view_file" } }); setInterval(() => {}, 1000); break; }
  case "real_ok": {
    out({ event: "init", conversation_id: "conv-real", init: { cwd: process.cwd(), tools: ["finish", "view_file", "run_command"] } });
    out({ event: "step_update", step_update: { conversation_id: "conv-real", step_index: 0, state: "DONE", step_type: "user_input" } });
    out({ event: "step_update", step_update: { conversation_id: "conv-real", step_index: 1, state: "DONE", step_type: "agent_response", text_delta: JSON.stringify({ text: "5", tool_calls: [] }) + "\n" } });
    out({ event: "step_update", step_update: { conversation_id: "conv-real", step_index: 2, state: "DONE", step_type: "finish" } });
    result({ conversation_id: "conv-real", structured_output: { text: "5", tool_calls: [] }, num_turns: 1 });
    break;
  }
  case "multistep": {
    // Real agy 1.5.27 shape: each DONE model step carries its own usage; the result sums them and its total_tokens
    // leaves out cache reads.
    init();
    out({ event: "step_update", step_update: { step_index: 1, state: "DONE", step_type: "agent_response", text_delta: "\n", usage: { input_tokens: 11584, output_tokens: 33, thinking_tokens: 31, cache_read_tokens: 0, total_tokens: 11617 } } });
    out({ event: "step_update", step_update: { step_index: 2, state: "DONE", step_type: "finish" } });
    out({ event: "step_update", step_update: { step_index: 3, state: "DONE", step_type: "agent_response", text_delta: JSON.stringify({ text: "hi", tool_calls: [] }) + "\n", usage: { input_tokens: 2337, output_tokens: 96, thinking_tokens: 74, cache_read_tokens: 9382, total_tokens: 2433 } } });
    out({ event: "result", result: { conversation_id: "conv-1", status: "SUCCESS", num_turns: 2, structured_output: { text: "hi", tool_calls: [] }, usage: { input_tokens: 13921, output_tokens: 129, thinking_tokens: 105, cache_read_tokens: 9382, total_tokens: 14050 } } });
    break;
  }
  case "stdin": {
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => { buf += c; });
    process.stdin.on("end", () => {
      fs.writeFileSync(path.join(LOG, "stdin.txt"), buf);
      const msg = JSON.parse(buf.trim().split("\n")[0]);
      init();
      result({ structured_output: { text: "echo:" + msg.message.content, tool_calls: [] } });
    });
    break;
  }
}
`;

let n = 0;
function fake(mode: string) {
  const dir = mkdtempSync(join(root, `fake-${n++}-`));
  const file = join(dir, "agy");
  writeFileSync(file, FAKE.replace("process.env.__MODE__", JSON.stringify(mode)).replace("__LOG__", JSON.stringify(dir)));
  chmodSync(file, 0o755);
  return { command: file, dir, read: (f: string) => readFileSync(join(dir, f), "utf8") };
}

const cfg = (over: Partial<AgyJsonConfig> = {}): AgyJsonConfig => ({ ...AGY_JSON_DEFAULTS, timeoutMs: 10_000, ...over });

function run(f: ReturnType<typeof fake>, over: Partial<Parameters<typeof runAgyJsonTurn>[0]> = {}) {
  return runAgyJsonTurn({ command: f.command, cwd: f.dir, model: "gemini-4-neon-low", prompt: "PROMPT", toolNames: ["read", "bash"], config: cfg(), ...over });
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function rejectsKind(p: Promise<unknown>, kind: AgyJsonError["kind"], re?: RegExp) {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof AgyJsonError, String(e));
    assert.equal(e.kind, kind, e.message);
    if (re) assert.match(e.message, re);
    return true;
  });
}

// ---------------------------------------------------------------------------------------------------------------

test("schema: enum of tool names; no tools → maxItems 0 without enum", () => {
  assert.deepEqual(buildToolCallSchema(["read", "bash"]), {
    type: "object",
    properties: {
      text: { type: "string" },
      tool_calls: {
        type: "array",
        items: { type: "object", properties: { name: { type: "string", enum: ["read", "bash"] }, arguments_json: { type: "string" } }, required: ["name", "arguments_json"] },
      },
    },
    required: ["text", "tool_calls"],
  });
  const empty = buildToolCallSchema([]) as any;
  assert.equal(empty.properties.tool_calls.maxItems, 0);
  assert.equal(empty.properties.tool_calls.items.properties.name.enum, undefined);
});

test("buildAgyArgs: arg and stdin variants", () => {
  const base = ["--output-format", "stream-json", "--json-schema", "/t/s.json", "--mode", "plan", "--model", "m", "--disable-slash-commands", "--x"];
  assert.deepEqual(buildAgyArgs({ model: "m", schemaPath: "/t/s.json", mode: "plan", promptVia: "arg", prompt: "hi there", extraArgs: ["--x"] }), [...base, "-p=hi there"]);
  assert.deepEqual(buildAgyArgs({ model: "m", schemaPath: "/t/s.json", mode: "plan", promptVia: "stdin", prompt: "hi", extraArgs: ["--x"] }), [...base, "--input-format", "stream-json"]);
});

test("prompt: tool definitions, full tool calls and results, no system message, thinking dropped", () => {
  const params = { type: "object", properties: { path: { type: "string", description: "file path" } }, required: ["path"] };
  const big = "R".repeat(3000) + "END_OF_RESULT";
  const bigArgs = { content: "A".repeat(2000) + "END_OF_ARGS" };
  const p = buildJsonPrompt({
    system: "PI SYSTEM PROMPT",
    tools: [{ name: "read", description: "Read a file", parameters: params }],
    messages: [
      { role: "system", content: "SYSTEM MESSAGE IN TRANSCRIPT" },
      { role: "user", content: [{ type: "text", text: "look" }, { type: "image", mimeType: "image/png", data: "AAAA" }] },
      { role: "assistant", content: [{ type: "thinking", thinking: "SECRET THOUGHTS" }, { type: "toolCall", id: "call_42", name: "write", arguments: bigArgs }] },
      { role: "toolResult", toolCallId: "call_42", toolName: "write", isError: true, content: [{ type: "text", text: big }] },
    ] as any,
    maxBytes: 100_000,
  });
  assert.match(p, /ask_permission/);
  assert.match(p, /PI SYSTEM PROMPT/);
  assert.ok(p.includes(JSON.stringify(params)));
  assert.match(p, /Read a file/);
  assert.match(p, /\[image\]/);
  assert.match(p, /call_42/);
  assert.ok(p.includes(JSON.stringify(bigArgs)));
  assert.ok(p.includes(big));
  assert.match(p, /toolCallId=call_42 toolName=write isError=true/);
  assert.doesNotMatch(p, /SYSTEM MESSAGE IN TRANSCRIPT/);
  assert.doesNotMatch(p, /SECRET THOUGHTS/);
  assert.doesNotMatch(p, /\(earlier messages omitted\)/);
});

test("prompt: byte cap drops oldest messages, keeps header and latest", () => {
  const msgs = [0, 1, 2, 3, 4].map((k) => ({ role: "user", content: `MSG${k} ` + "é".repeat(1000) }));
  const p = buildJsonPrompt({ system: "SYS", tools: [{ name: "read", description: "D", parameters: {} }], messages: msgs as any, maxBytes: 9000 });
  assert.ok(Buffer.byteLength(p) <= 9000, String(Buffer.byteLength(p)));
  assert.match(p, /ask_permission/);
  assert.match(p, /SYS/);
  assert.match(p, /## read/);
  assert.match(p, /\(earlier messages omitted\)/);
  assert.match(p, /MSG4/);
  assert.doesNotMatch(p, /MSG0/);
  assert.ok(p.indexOf("(earlier messages omitted)") < p.indexOf("MSG4"));

  // A latest message larger than the budget keeps its tail.
  const huge = buildJsonPrompt({ system: "SYS", tools: [], messages: [{ role: "user", content: "HEAD" + "x".repeat(50_000) + "TAIL" }] as any, maxBytes: 8000 });
  assert.match(huge, /TAIL/);
  assert.doesNotMatch(huge, /HEAD/);
  assert.match(huge, /SYS/);
});

test("partialTextField: escapes and truncated input", () => {
  assert.equal(partialTextField('{"text":"Hel'), "Hel");
  assert.equal(partialTextField('{"text":"a\\nb\\"c\\\\d'), 'a\nb"c\\d');
  assert.equal(partialTextField('{"text":"ab\\'), "ab");
  assert.equal(partialTextField('{"text":"ab\\u00'), "ab");
  assert.equal(partialTextField('{"text":"ab\\u00e9x'), "abéx");
  assert.equal(partialTextField('{"text":"\\ud83d'), "");
  assert.equal(partialTextField('{"text":"\\ud83d\\ude00!'), "😀!");
  assert.equal(partialTextField('{"tool_calls":[{"name":"text","arguments_json":"{\\"text\\":\\"no\\"}"}],"text":"yes"}'), "yes");
  assert.equal(partialTextField('{"tool_calls":[{"text":"nested'), "");
  assert.equal(partialTextField('{"text":"done","tool_calls":['), "done");
  assert.equal(partialTextField('{"te'), "");
  assert.equal(partialTextField(""), "");
});

test("parseStructured: tool calls, bad arguments_json, text only, bad shape", () => {
  const r = parseStructured({ text: "", tool_calls: [{ name: "read", arguments_json: '{"path":"f.txt"}' }, { name: "bash", arguments_json: "{oops" }, { name: "unknown_tool", arguments_json: '"str"' }] });
  assert.deepEqual(r.toolCalls[0], { name: "read", argumentsJson: '{"path":"f.txt"}', arguments: { path: "f.txt" } });
  assert.deepEqual(r.toolCalls[1].arguments, {});
  assert.match(r.toolCalls[1].argumentsError!, /\{oops/);
  assert.equal(r.toolCalls[2].name, "unknown_tool");
  assert.match(r.toolCalls[2].argumentsError!, /not a JSON object: "str"/);
  assert.deepEqual(parseStructured('{"text":"only text","tool_calls":[]}'), { text: "only text", toolCalls: [] });
  assert.throws(() => parseStructured("nope"), (e: any) => e.kind === "output");
  assert.throws(() => parseStructured({ text: "x", tool_calls: "bad" }), (e: any) => e.kind === "output");
});

test("ownToolStep: tool steps are flagged, text steps are not", () => {
  const known = new Set(["view_file", "grep_search", "run_command"]);
  assert.equal(ownToolStep({ event: "step_update", step_update: { type: "text_delta", text_delta: "{\"tool\":1}" } }, known), undefined);
  assert.equal(ownToolStep({ event: "step_update", step_update: { type: "thinking_delta", delta: "hmm" } }, known), undefined);
  assert.equal(ownToolStep({ event: "step_update", step_update: { step_type: "user_input", state: "DONE" } }, known), undefined);
  assert.equal(ownToolStep({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "{\"text\":\"5\",\"tool_calls\":[]}\n" } }, known), undefined);
  assert.equal(ownToolStep({ event: "step_update", step_update: { step_type: "finish", state: "DONE" } }, new Set(["finish", "view_file"])), undefined);
  assert.equal(ownToolStep({ event: "init", init: { tools: ["run_command"] } }, known), undefined);
  assert.equal(ownToolStep({ event: "step_update", step_update: { step_type: "view_file", state: "DONE" } }, known), "view_file");
  assert.equal(ownToolStep({ event: "step_update", step_update: { tool_call: { name: "run_command" } } }), "run_command");
  assert.equal(ownToolStep({ event: "step_update", step_update: { tool_name: "view_file" } }), "view_file");
  assert.match(ownToolStep({ event: "step_update", step_update: { step: { type: "RUN_COMMAND", name: "ls" } } })!, /RUN_COMMAND/);
});

// ---------------------------------------------------------------------------------------------------------------

test("run: streamed text increments without duplication, usage, conversation id, num_turns, schema file removed", async () => {
  const f = fake("ok");
  const deltas: string[] = [];
  const events: any[] = [];
  const r = await run(f, { onText: (d) => deltas.push(d), onEvent: (e) => events.push(e) });
  assert.equal(r.text, 'Hello "world"\nline2');
  assert.ok(deltas.length > 1, `expected several deltas, got ${deltas.length}`);
  assert.equal(deltas.join(""), r.text);
  assert.deepEqual(r.toolCalls, []);
  // no step reported usage: the context falls back to the result's input + cache reads + output
  assert.deepEqual(r.usage, { input: 12000, output: 40, thinking: 7, cacheRead: 100, total: 12147, context: 12140 });
  assert.equal(r.conversationId, "conv-1");
  assert.equal(r.numTurns, 2);
  assert.ok(events.every((e) => e && typeof e === "object" && e.event), "broken lines are not passed on");
  const argv = JSON.parse(f.read("argv.json"));
  assert.equal(argv.at(-1), "-p=PROMPT");
  assert.ok(argv.includes("--disable-slash-commands"));
  assert.deepEqual(JSON.parse(f.read("schema.json")).properties.tool_calls.items.properties.name.enum, ["read", "bash"]);
  assert.equal(existsSync(f.read("schema-path")), false, "temp schema file is deleted");
});

test("run: usage.context is the last model step's context, not the per-run sum", async () => {
  const r = await run(fake("multistep"));
  assert.equal(r.text, "hi");
  assert.deepEqual(r.usage, { input: 13921, output: 129, thinking: 105, cacheRead: 9382, total: 14050, context: 2337 + 9382 + 96 });
});

test("jsonContextTokens: last step wins; steps without input fall back to the result", () => {
  const res = { input_tokens: 900, cache_read_tokens: 50, output_tokens: 10 };
  assert.equal(jsonContextTokens({ input_tokens: 100, cache_read_tokens: 200, output_tokens: 5 }, res), 305);
  assert.equal(jsonContextTokens(undefined, res), 960);
  assert.equal(jsonContextTokens({ input_tokens: 0, output_tokens: 0 }, res), 960);
  assert.equal(jsonContextTokens(undefined, {}), 0);
});

test("run: tool calls are converted", async () => {
  const r = await run(fake("tools"));
  assert.equal(r.text, "");
  assert.equal(r.toolCalls.length, 3);
  assert.deepEqual(r.toolCalls[0].arguments, { path: "f.txt" });
  assert.match(r.toolCalls[1].argumentsError!, /not json/);
  assert.equal(r.toolCalls[2].name, "nope");
  assert.ok(r.toolCalls[2].argumentsError);
});

test("run: structured output from a JSON response; non-JSON response → output error", async () => {
  const r = await run(fake("response"));
  assert.equal(r.text, "from response");
  await rejectsKind(run(fake("badshape")), "output");
});

test("run: status ERROR → agy error with the message", async () => {
  await rejectsKind(run(fake("error")), "agy", /quota exhausted/);
});

test("run: exit without result → agy error with stderr tail and exit code", async () => {
  await rejectsKind(run(fake("noresult")), "agy", /\(3\)[\s\S]*fatal: boom/);
});

test("run: missing command → spawn error", async () => {
  await rejectsKind(runAgyJsonTurn({ command: join(root, "does-not-exist"), cwd: root, model: "m", prompt: "p", toolNames: [], config: cfg() }), "spawn");
});

test("run: abort kills the child (SIGKILL after an ignored SIGTERM)", async () => {
  const f = fake("hang");
  const ac = new AbortController();
  const p = run(f, { signal: ac.signal, onEvent: (e: any) => { if (e.event === "init") ac.abort(); } });
  await rejectsKind(p, "aborted");
  assert.equal(alive(Number(f.read("pid"))), false, "child is gone");
  assert.equal(existsSync(f.read("schema-path")), false);
});

test("run: already aborted → never spawns", async () => {
  const f = fake("ok");
  const ac = new AbortController();
  ac.abort();
  await rejectsKind(run(f, { signal: ac.signal }), "aborted");
  assert.equal(existsSync(join(f.dir, "argv.json")), false);
});

test("run: agy's own tool step → violation, child killed", async () => {
  const f = fake("tool");
  await rejectsKind(run(f), "violation", /agy used its own tool \(run_command\) instead of returning tool_calls; the turn was stopped\./);
  assert.equal(alive(Number(f.read("pid"))), false);

  const rf = fake("real_tool");
  await rejectsKind(run(rf), "violation", /agy used its own tool \(view_file\) instead of returning tool_calls; the turn was stopped\./);
  assert.equal(alive(Number(rf.read("pid"))), false);
});

test("run: real agy NDJSON sequence (user_input → agent_response → finish → result) succeeds cleanly", async () => {
  const deltas: string[] = [];
  const r = await run(fake("real_ok"), { onText: (d) => deltas.push(d) });
  assert.equal(r.text, "5");
  assert.deepEqual(deltas, ["5"]);
  assert.deepEqual(r.toolCalls, []);
  assert.equal(r.conversationId, "conv-real");
});

test("run: timeout", async () => {
  const f = fake("hang");
  await rejectsKind(run(f, { config: cfg({ timeoutMs: 300 }) }), "timeout");
  assert.equal(alive(Number(f.read("pid"))), false);
});

test("run: stdin prompt arrives as one stream-json user line", async () => {
  const f = fake("stdin");
  const prompt = "multi\nline \"prompt\" é";
  const r = await run(f, { prompt, config: cfg({ promptVia: "stdin" }) });
  assert.equal(r.text, `echo:${prompt}`);
  assert.deepEqual(JSON.parse(f.read("stdin.txt").trim()), { event: "user", message: { role: "user", content: prompt } });
  const argv = JSON.parse(f.read("argv.json"));
  assert.deepEqual(argv.slice(-2), ["--input-format", "stream-json"]);
  assert.ok(!argv.some((a: string) => a.startsWith("-p")));
});

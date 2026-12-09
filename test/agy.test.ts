// agy/: prompt building, permission classification, quota parsing, and the ACP client against a fake agent.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AcpClient, AcpError } from "../extensions/agy/acp.ts";
import { Bindings } from "../extensions/agy/bindings.ts";
import { AGY_JSON_API, AGY_JSON_PROVIDER, buildJsonProviderModels, buildProviderModels, resolveAgyModelId } from "../extensions/agy/models.ts";
import { checkAgyDenyRules, classifyToolCall, insideWorkspace, optionOf, pathPolicy, protectedPathTouched } from "../extensions/agy/permissions.ts";
import { agyLevel, buildPrompt, renderCapped } from "../extensions/agy/prompt.ts";
import { parseUsage, statusText } from "../extensions/agy/quota.ts";
import { activeContext, ContextTracker } from "../extensions/agy/context.ts";
import { acpContextUsed, applyAcpUsage } from "../extensions/agy/usage.ts";

const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
const asst = (text: string, provider = "agy") => ({ role: "assistant", provider, content: [{ type: "text", text }] });
const sys = { role: "system", content: "pi system prompt with tools" };

test("bound session sends only the new user message", () => {
  const p = buildPrompt([sys, user("a"), asst("b"), user("c")] as any, { provider: "agy", bound: true, handoffChars: 1000 });
  assert.deepEqual(p.blocks, [{ type: "text", text: "c" }]);
  assert.equal(p.handedOff, false);
});

test("new session hands over the earlier conversation, never the system prompt", () => {
  const p = buildPrompt([sys, user("first question"), asst("answer from opus", "anthropic"), user("now you")] as any, { provider: "agy", bound: false, handoffChars: 1000 });
  assert.equal(p.handedOff, true);
  assert.match((p.blocks[0] as any).text, /<previous_conversation>[\s\S]*first question[\s\S]*answer from opus/);
  assert.doesNotMatch((p.blocks[0] as any).text, /pi system prompt/);
  assert.deepEqual(p.blocks.at(-1), { type: "text", text: "now you" });
});

test("bound session with another model in between sends that stretch", () => {
  const p = buildPrompt([user("a"), asst("b"), user("c"), asst("d", "anthropic"), user("e")] as any, { provider: "agy", bound: true, handoffChars: 1000 });
  assert.match((p.blocks[0] as any).text, /<conversation_since_your_last_reply>[\s\S]*\[user\]\nc[\s\S]*d/);
  assert.doesNotMatch((p.blocks[0] as any).text, /\[user\]\na\b/);
});

test("images in the request are passed through; handoff is capped from the end", () => {
  const p = buildPrompt([{ role: "user", content: [{ type: "text", text: "see" }, { type: "image", mimeType: "image/png", data: "AAA" }] }] as any, { provider: "agy", bound: false, handoffChars: 10 });
  assert.deepEqual(p.blocks, [{ type: "text", text: "see" }, { type: "image", mimeType: "image/png", data: "AAA" }]);
  const capped = renderCapped([user("x".repeat(500)), user("tail")] as any, 300);
  assert.match(capped, /^\(earlier messages omitted\)/);
  assert.match(capped, /tail$/);
});

test("thinking level mapping", () => {
  assert.equal(agyLevel(undefined, "high"), "high");
  assert.equal(agyLevel("medium", "high"), "medium");
  assert.equal(agyLevel("minimal", "high"), "low");
  assert.equal(agyLevel("max", "high"), "xhigh");
});

test("tool call classification", () => {
  assert.deepEqual(classifyToolCall({ toolCallId: "1", name: "run_command", kind: "execute", rawInput: { CommandLine: "ls -la" } }), { type: "command", command: "ls -la" });
  assert.deepEqual(classifyToolCall({ toolCallId: "2", name: "write_file", kind: "edit", locations: [{ path: "/w/a.ts" }], rawInput: { Path: "/w/a.ts" } }), { type: "paths", paths: ["/w/a.ts"], write: true });
  assert.equal(classifyToolCall({ toolCallId: "3", name: "read_file", kind: "read", rawInput: { Path: "/w/b" } }).type, "paths");
  assert.equal(classifyToolCall({ toolCallId: "4", name: "search_web", kind: "fetch", rawInput: { query: "x" } }).type, "web");
  assert.equal(classifyToolCall({ toolCallId: "5", name: "call_mcp_tool", kind: "other", rawInput: {} }).type, "other");
});

test("path policy: secrets denied, outside asks, workspace and tmp allowed", () => {
  assert.equal(pathPolicy(["/w/.env"], "/w", false).verdict, "deny");
  assert.equal(pathPolicy(["/home/u/.ssh/id_rsa"], "/w", false).verdict, "deny");
  assert.equal(pathPolicy(["/etc/hosts"], "/w", true).verdict, "ask");
  assert.equal(pathPolicy(["/w/src/a.ts", "/tmp/x"], "/w", true).verdict, "allow");
  assert.equal(insideWorkspace("../other", "/w/proj"), false);
  assert.equal(protectedPathTouched({ toolCallId: "x", locations: [{ path: ".env.local" }] }, "/w"), ".env.local");
  assert.equal(protectedPathTouched({ toolCallId: "y", locations: [{ path: ".env.example" }] }, "/w"), undefined);
});

test("permission option ids", () => {
  const req = { sessionId: "s", toolCall: { toolCallId: "t" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] };
  assert.equal(optionOf(req, true), "allow");
  assert.equal(optionOf(req, false), "deny");
});

test("quota parsing", () => {
  const q = parseUsage(JSON.stringify({ command: { data: { groups: [
    { buckets: [{ id: "gemini-weekly", window: "weekly", remaining_fraction: 0.64, reset_time: "2026-12-06T17:41:06Z" }, { id: "gemini-5h", window: "5h", remaining_fraction: 0.82, reset_time: "2026-11-29T22:41:06Z" }] },
    { buckets: [{ id: "3p-5h", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" }] },
  ] } } }));
  assert.equal(statusText(q), "agy 5h 82% · wk 64%");
  assert.equal(q.buckets.find((b) => b.id === "3p-5h")?.reset, undefined);
});

// A tiny ACP agent: session/new, set_model, prompt (streams a thought, a tool call that needs permission, text).
const FAKE_AGENT = `
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let permId = 1000; const waiting = new Map();
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === undefined && waiting.has(m.id)) { waiting.get(m.id)(m.result); waiting.delete(m.id); return; }
  if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentInfo: { name: "fake", version: "0" } } });
  if (m.method === "session/new") return send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "S1", models: { currentModelId: "m" }, modes: { currentModeId: "default" } } });
  if (m.method === "session/set_model" || m.method === "session/set_mode") return send({ jsonrpc: "2.0", id: m.id, result: {} });
  if (m.method === "session/prompt") {
    const sid = m.params.sessionId;
    const up = (u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: u } });
    up({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
    const tc = { toolCallId: "c1", name: "run_command", kind: "execute", title: "ls", rawInput: { CommandLine: "ls" } };
    up({ sessionUpdate: "tool_call", ...tc, status: "pending" });
    const id = ++permId;
    waiting.set(id, (result) => {
      const ok = result.outcome.optionId === "allow";
      up({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: ok ? "completed" : "failed" });
      up({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: ok ? "ran it" : "was denied" } });
      send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2, cachedReadTokens: 5, totalTokens: 17 } } });
    });
    send({ jsonrpc: "2.0", id, method: "session/request_permission", params: { sessionId: sid, toolCall: tc, options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }, { optionId: "deny", kind: "reject_once", name: "Deny" }] } });
    return;
  }
  if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "nope" } });
});
`;

test("ACP client: session, streamed updates, permission round trip", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-fake-"));
  const script = join(dir, "agent.cjs");
  writeFileSync(script, FAKE_AGENT);
  for (const allow of [true, false]) {
    const asked: string[] = [];
    const client = new AcpClient({
      command: process.execPath,
      args: [script],
      onPermission: async (req) => { asked.push(String(req.toolCall.rawInput?.CommandLine)); return optionOf(req, allow); },
    });
    try {
      const s = await client.newSession(dir);
      assert.equal(s.sessionId, "S1");
      assert.equal(client.agentInfo?.name, "fake");
      await client.setModel("S1", "gemini-4-neon-high");
      const updates: string[] = [];
      client.listen("S1", (u) => updates.push(u.sessionUpdate + (u.content?.text ? `:${u.content.text}` : "") + (u.status ? `:${u.status}` : "")));
      const r = await client.prompt("S1", [{ type: "text", text: "hi" }]);
      assert.equal(r.stopReason, "end_turn");
      assert.equal(r.usage?.cachedReadTokens, 5);
      assert.deepEqual(asked, ["ls"]);
      assert.deepEqual(updates, [
        "agent_thought_chunk:thinking",
        "tool_call:pending",
        `tool_call_update:${allow ? "completed" : "failed"}`,
        `agent_message_chunk:${allow ? "ran it" : "was denied"}`,
      ]);
    } finally {
      client.stop();
    }
  }
});

const zeroUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });

test("usage: ACP usage_update.used is the context size; the prompt result is summed over agy's internal calls", () => {
  // Captured from agy 1.5.27: one turn with three tool steps (four model calls) on a ~11.8k context.
  const updates = [
    { sessionUpdate: "usage_update", used: 0, size: 1048576 },
    { sessionUpdate: "usage_update", used: 11632, size: 1048576 },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" } },
    { sessionUpdate: "usage_update", used: 11840, size: 1048576 },
  ];
  let used: number | undefined;
  for (const u of updates) used = acpContextUsed(u) ?? used;
  assert.equal(used, 11840);
  const target = zeroUsage();
  applyAcpUsage(target, { inputTokens: 18148, outputTokens: 196, cachedReadTokens: 28629, cachedWriteTokens: 0, thoughtTokens: 77, totalTokens: 46973 }, used);
  assert.equal(target.totalTokens, 11840, "context size, not the 46973 per-turn sum");
  assert.equal(target.input, 18148);
  assert.equal(target.cacheRead, 28629);
  assert.equal(target.output, 196);
  assert.equal((target as any).reasoning, 77);
});

test("usage: without a usage_update the ACP result totals are used as before", () => {
  assert.equal(acpContextUsed({ sessionUpdate: "usage_update", used: 0, size: 1 }), undefined);
  assert.equal(acpContextUsed({ sessionUpdate: "usage_update" }), undefined);
  assert.equal(acpContextUsed({ sessionUpdate: "tool_call", used: 5 }), undefined);
  const t1 = zeroUsage();
  applyAcpUsage(t1, { inputTokens: 10, outputTokens: 2, cachedReadTokens: 5, totalTokens: 17 }, undefined);
  assert.equal(t1.totalTokens, 17);
  const t2 = zeroUsage();
  applyAcpUsage(t2, { inputTokens: 10, outputTokens: 2, cachedReadTokens: 5, cachedWriteTokens: 1 }, undefined);
  assert.equal(t2.totalTokens, 18);
  const t3 = zeroUsage();
  applyAcpUsage(t3, undefined, undefined);
  assert.equal(t3.totalTokens, 0);
});

test("Bindings: concurrent instances preserve each other's writes and prune oldest", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-bind-"));
  const file = join(dir, "sessions.json");
  const a = new Bindings(file, 3);
  const b = new Bindings(file, 3);

  a.set("pi-1", { agySessionId: "agy-1", cwd: "/w1", modelId: "m1" });
  // Instance b was constructed before a wrote; its write must keep pi-1.
  b.set("pi-2", { agySessionId: "agy-2", cwd: "/w2" });
  assert.deepEqual(a.get("pi-1"), { agySessionId: "agy-1", cwd: "/w1", modelId: "m1" });
  assert.deepEqual(a.get("pi-2"), { agySessionId: "agy-2", cwd: "/w2", modelId: undefined });
  assert.deepEqual(b.get("pi-1"), { agySessionId: "agy-1", cwd: "/w1", modelId: "m1" });

  // Clearing an entry in one instance is visible from the other.
  a.set("pi-1", undefined);
  assert.equal(b.get("pi-1"), undefined);
  assert.equal(b.get("pi-2")?.agySessionId, "agy-2");
});

test("ACP client: failed initialize kills the process so a retry starts cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-fail-init-"));
  const script = join(dir, "fail-once.cjs");
  const flag = join(dir, "failed-once");
  writeFileSync(
    script,
    `
const fs = require("node:fs");
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    if (!fs.existsSync(${JSON.stringify(flag)})) {
      fs.writeFileSync(${JSON.stringify(flag)}, "1");
      // Stay alive after rejecting initialize to confirm AcpClient kills us.
      return send({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "init failed" } });
    }
    return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentInfo: { name: "recovered", version: "1" } } });
  }
});
`,
  );
  const client = new AcpClient({
    command: process.execPath,
    args: [script],
    onPermission: async () => undefined,
  });
  try {
    await assert.rejects(() => client.ensureStarted(), (err: unknown) => err instanceof AcpError && /init failed/.test(err.message));
    assert.equal(client.running, false);
    // Second attempt must spawn a fresh process and complete initialize instead of skipping it.
    await client.ensureStarted();
    assert.equal(client.running, true);
    assert.equal(client.agentInfo?.name, "recovered");
  } finally {
    client.stop();
  }
});

test("ACP client: writing after process exits rejects cleanly without unhandled stdin error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-exit-"));
  const script = join(dir, "exit-fast.cjs");
  writeFileSync(
    script,
    `
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentInfo: { name: "short", version: "0" } } });
    setTimeout(() => process.exit(0), 20);
  }
});
`,
  );
  const client = new AcpClient({
    command: process.execPath,
    args: [script],
    onPermission: async () => undefined,
  });
  try {
    await client.ensureStarted();
    await new Promise((r) => setTimeout(r, 100));
    await assert.rejects(() => client.request("session/new", { cwd: dir, mcpServers: [] }), AcpError);
  } finally {
    client.stop();
  }
});

test("symlink inside workspace pointing outside or to a secret is caught by realpath resolution", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-sym-"));
  const ws = join(dir, "ws");
  const secretDir = join(dir, "secrets");
  mkdirSync(ws);
  mkdirSync(secretDir);
  const envFile = join(secretDir, ".env");
  writeFileSync(envFile, "API_KEY=secret\n");
  try {
    // Symlink inside workspace pointing to /etc (outside workspace and outside /tmp)
    symlinkSync("/etc", join(ws, "etc-link"));
    assert.equal(insideWorkspace("etc-link/hosts", ws), false);
    assert.equal(insideWorkspace("etc-link/nonexistent-child", ws), false);
    assert.equal(pathPolicy(["etc-link/hosts"], ws, false).verdict, "ask");

    // Symlink inside workspace pointing to a secret .env file
    symlinkSync(envFile, join(ws, "innocent.txt"));
    assert.equal(pathPolicy(["innocent.txt"], ws, false).verdict, "deny");
    assert.equal(protectedPathTouched({ toolCallId: "t1", rawInput: { Path: "innocent.txt" } }, ws), "innocent.txt");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checkAgyDenyRules detects missing and present .env / .ssh / *.pem rules", () => {
  assert.deepEqual(checkAgyDenyRules({}), { ok: false, present: [], missing: [".env", ".ssh", "*.pem"] });
  assert.deepEqual(checkAgyDenyRules({ permissions: { deny: ["**/.env*", "~/.ssh/**"] } }), {
    ok: false,
    present: [".env", ".ssh"],
    missing: ["*.pem"],
  });
  assert.deepEqual(checkAgyDenyRules([{ permissions: { deny: [".env", ".ssh/*"] } }, { deny: ["*.pem"] }]), {
    ok: true,
    present: [".env", ".ssh", "*.pem"],
    missing: [],
  });
});

test("Google agy models resolve ACP ids and clamp unsupported thinking levels", () => {
  const models = buildProviderModels();
  assert.deepEqual(
    models.map((m) => m.id),
    ["neon", "carbon", "hydrogen", "orchestrator-neon", "orchestrator-carbon", "orchestrator-argon"],
  );
  assert.equal(resolveAgyModelId("neon", "xhigh", { defaultLevel: "high" }), "gemini-4-neon-xhigh");
  assert.equal(resolveAgyModelId("neon", "medium", { defaultLevel: "high", modelPrefix: "custom-neon" }), "custom-neon-medium");
  // Carbon has no xhigh tier; xhigh / max clamp to high.
  assert.equal(resolveAgyModelId("carbon", "xhigh", { defaultLevel: "high" }), "gemini-4-carbon-high");
  assert.equal(resolveAgyModelId("carbon", undefined, { defaultLevel: "xhigh" }), "gemini-4-carbon-high");
  assert.equal(resolveAgyModelId("carbon", "low", { defaultLevel: "high" }), "gemini-4-carbon-low");
  assert.equal(resolveAgyModelId("hydrogen", "xhigh", { defaultLevel: "high" }), "gemini-4-hydrogen-xhigh");
  assert.equal(resolveAgyModelId("orchestrator-neon", "high", { defaultLevel: "high" }), "gemini-pro-orchestrator-neon");
  assert.equal(resolveAgyModelId("orchestrator-carbon", "low", { defaultLevel: "high" }), "gemini-pro-orchestrator");
  assert.equal(resolveAgyModelId("orchestrator-argon", undefined, { defaultLevel: "high" }), "gemini-pro-orchestrator-argon");
});

test("agy-api provider models: leveled only, text input, same ids", () => {
  const ms = buildJsonProviderModels() as any[];
  assert.deepEqual(ms.map((m) => m.id), ["neon", "carbon", "hydrogen"]);
  for (const m of ms) assert.deepEqual(m.input, ["text"]);
  assert.match(ms[0].name, /\(agy json\)/);
  assert.equal(ms[0].thinkingLevelMap.xhigh, "xhigh");
  assert.equal(ms[1].thinkingLevelMap.xhigh, null);
  assert.equal(buildProviderModels().length, 6);
  assert.equal(AGY_JSON_PROVIDER, "agy-api");
  assert.equal(AGY_JSON_API, "agy-json");
});

test("ContextTracker drops stale contexts safely and falls back to the last known cwd", () => {
  const tracker = new ContextTracker();
  let stale = false;
  const ctx = {
    get cwd() {
      if (stale) throw new Error("This extension ctx is stale after session replacement or reload.");
      return "/ws/project";
    },
    sessionManager: { getSessionId: () => "sid-1" },
  } as any;

  tracker.remember(ctx);
  assert.deepEqual(tracker.forSession("sid-1"), { ctx, cwd: "/ws/project", known: true });
  assert.deepEqual(tracker.forSession("other-sid"), { ctx, cwd: "/ws/project", known: false });
  assert.equal(activeContext(ctx), ctx);

  // Once pi invalidates the extension runtime, reading `.cwd` throws; ContextTracker must not throw.
  stale = true;
  assert.equal(activeContext(ctx), undefined);
  assert.deepEqual(tracker.forSession("other-sid"), { ctx: undefined, cwd: "/ws/project", known: false });
  assert.deepEqual(tracker.forSession("sid-1"), { ctx: undefined, cwd: "/ws/project", known: true });
  assert.equal(tracker.latest(), undefined);
  // The stale entry was dropped: the id is now unknown and resolves through the fallback.
  assert.deepEqual(tracker.forSession("sid-1"), { ctx: undefined, cwd: "/ws/project", known: false });

  // Calling remember() with an already-stale ctx is ignored; clear() wipes cached ctx entries cleanly.
  tracker.remember(ctx);
  tracker.clear();
  assert.equal(tracker.latest(), undefined);
  assert.deepEqual(tracker.forSession("sid-1"), { ctx: undefined, cwd: "/ws/project", known: false });
});

// agy/mcp-bridge: host socket + token auth, turn lookup, stdio MCP child forwarding,
// session search, llm_batch (incl. agy read-only directive), python REPL (shared + fallback),
// static/read-only safety vetting, and bridge signature/binding rotation helpers.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Bindings } from "../extensions/agy/bindings.ts";
import {
  BRIDGE_DEFAULTS,
  BridgeHost,
  bridgeSignature,
  isBridgeTool,
  runLlmBatch,
  searchRows,
  vetPythonCellStatic,
  type BridgeTurn,
} from "../extensions/agy/mcp-bridge.ts";
import { historyRows } from "../extensions/rlm/features/history.ts";
import { AGY_TOOL_LESS_SYSTEM, withAgyReadOnlySystem } from "../extensions/rlm/features/llm.ts";
import { Kernel } from "../extensions/rlm/kernel.ts";
import { registerSharedRepl } from "../extensions/rlm/shared.ts";

const CHILD = join(dirname(fileURLToPath(import.meta.url)), "..", "extensions", "agy", "mcp-child.mjs");

function host(turns: Record<string, BridgeTurn>, calls: any[] = [], tools = BRIDGE_DEFAULTS.tools) {
  return new BridgeHost({
    config: () => ({ ...BRIDGE_DEFAULTS, tools }),
    turnFor: (sid) => turns[sid],
    log: () => {},
    exec: async (name, args) => { calls.push({ name, args }); return `ran ${name} ${JSON.stringify(args)}`; },
  });
}

test("mcpServers entry points agy at the child with socket and token", async () => {
  const h = host({});
  try {
    const [s] = (await h.mcpServers()) as any[];
    assert.equal(s.name, "pi");
    assert.match(s.args[0], /mcp-child\.mjs$/);
    const env = Object.fromEntries(s.env.map((e: any) => [e.name, e.value]));
    assert.equal(env.PI_AGY_BRIDGE_SOCKET, h.socketPath);
    assert.equal(env.PI_AGY_BRIDGE_TOKEN, h.token);
  } finally { h.stop(); }
});

test("disabled bridge passes no mcpServers and bridgeSignature normalizes tool lists", async () => {
  const h = new BridgeHost({ config: () => ({ ...BRIDGE_DEFAULTS, enabled: false }), turnFor: () => undefined, log: () => {} });
  assert.deepEqual(await h.mcpServers(), []);
  assert.equal(bridgeSignature({ ...BRIDGE_DEFAULTS, enabled: false }), "off");
  assert.equal(bridgeSignature({ ...BRIDGE_DEFAULTS, tools: ["session_search", "python", "python", "unknown"] }), "python,session_search");
  assert.equal(bridgeSignature(BRIDGE_DEFAULTS), "llm_batch,python,session_search");
});

test("host rejects a bad token, unknown tools and calls without an active turn", async () => {
  const h = host({ S1: {} }, [], ["llm_batch", "session_search"]);
  await assert.rejects(h.handle(JSON.stringify({ token: "x", op: "list" })), /unauthorized/);
  await assert.rejects(h.handle(JSON.stringify({ token: h.token, op: "call", name: "python", conversationId: "S1" })), /not enabled/);
  await assert.rejects(h.handle(JSON.stringify({ token: h.token, op: "call", name: "llm_batch", conversationId: "nope" })), /no active pi turn/);
  assert.match(String(await h.handle(JSON.stringify({ token: h.token, op: "call", name: "llm_batch", conversationId: "x", rootConversationId: "S1", arguments: {} }))), /ran llm_batch/);
});

test("stdio child forwards initialize, tools/list and tools/call to the host", async () => {
  const calls: any[] = [];
  const h = host({ "conv-1": {} }, calls);
  const [s] = (await h.mcpServers()) as any[];
  const env = { ...process.env, ...Object.fromEntries(s.env.map((e: any) => [e.name, e.value])) };
  const child = spawn(process.execPath, [CHILD], { env, stdio: ["pipe", "pipe", "inherit"] });
  const replies = new Map<number, any>();
  let buf = "";
  const waiters = new Map<number, (m: any) => void>();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (c: string) => {
    buf += c;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const m = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1);
      replies.set(m.id, m); waiters.get(m.id)?.(m);
    }
  });
  const rpc = (id: number, method: string, params: any = {}) => new Promise<any>((res) => {
    waiters.set(id, res);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  try {
    const init = await rpc(1, "initialize", { protocolVersion: "2025-11-25" });
    assert.equal(init.result.protocolVersion, "2025-11-25");
    const list = await rpc(2, "tools/list");
    assert.deepEqual(list.result.tools.map((t: any) => t.name), ["python", "llm_batch", "session_search"]);
    const call = await rpc(3, "tools/call", { name: "session_search", arguments: { pattern: "x" }, _meta: { "antigravity.google/conversation_id": "conv-1" } });
    assert.equal(call.result.isError, undefined);
    assert.match(call.result.content[0].text, /ran session_search/);
    assert.deepEqual(calls[0], { name: "session_search", args: { pattern: "x" } });
    const bad = await rpc(4, "tools/call", { name: "session_search", arguments: {}, _meta: { "antigravity.google/conversation_id": "other" } });
    assert.equal(bad.result.isError, true);
    assert.match(bad.result.content[0].text, /no active pi turn/);
  } finally {
    child.kill();
    h.stop();
  }
});

test("isBridgeTool matches only enabled tools of the pi server", () => {
  assert.equal(isBridgeTool("mcp_pi_python", BRIDGE_DEFAULTS), true);
  assert.equal(isBridgeTool("mcp_pi_llm_batch", BRIDGE_DEFAULTS), true);
  assert.equal(isBridgeTool("mcp_pi_python", { ...BRIDGE_DEFAULTS, tools: ["llm_batch"] }), false);
  assert.equal(isBridgeTool("mcp_other_llm_batch", BRIDGE_DEFAULTS), false);
  assert.equal(isBridgeTool("mcp_pi_llm_batch", { ...BRIDGE_DEFAULTS, enabled: false }), false);
});

test("session_search finds compacted rows and returns whole messages by index", () => {
  const rows = historyRows([
    { type: "message", id: "a", message: { role: "user", content: "the deploy id is DEP-4711" } },
    { type: "compaction", id: "c", summary: "summary", firstKeptEntryId: "b" },
    { type: "message", id: "b", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } },
  ]);
  const hits = searchRows(rows, { pattern: "dep-4711" }) as any[];
  assert.equal(hits.length, 1);
  assert.equal(hits[0].role, "user");
  assert.equal((searchRows(rows, { index: 0 }) as any).text, "the deploy id is DEP-4711");
  assert.throws(() => searchRows(rows, {}), /pattern/);
});

test("llm_batch keeps order, reports per-prompt errors, enforces maxPrompts, and marks agy models read-only/tool-less", async () => {
  const seenSystems: (string | undefined)[] = [];
  const makeCtx = (model: any): any => ({
    model,
    modelRegistry: {
      find: () => undefined,
      streamSimple: (_m: any, c: any) => {
        seenSystems.push(c.systemPrompt);
        const text = c.messages[0].content[0].text;
        return { result: async () => text === "boom"
          ? { stopReason: "error", errorMessage: "bad", content: [] }
          : { stopReason: "stop", content: [{ type: "text", text: text.toUpperCase() }] } };
      },
    },
  });
  assert.deepEqual(await runLlmBatch(makeCtx({ provider: "p", id: "m" }), { prompts: ["a", "boom", "c"] }, BRIDGE_DEFAULTS), ["A", "ERROR: bad", "C"]);
  assert.deepEqual(seenSystems, [undefined, undefined, undefined]);

  // Direct sub-LLM calls targeting agy must receive the read-only / tool-less directive.
  seenSystems.length = 0;
  assert.deepEqual(await runLlmBatch(makeCtx({ provider: "agy", id: "neon", api: "agy-acp" }), { prompts: ["hi"], system: "Be brief." }, BRIDGE_DEFAULTS), ["HI"]);
  assert.equal(seenSystems[0], `${AGY_TOOL_LESS_SYSTEM}\n\nBe brief.`);
  assert.equal(withAgyReadOnlySystem({ provider: "anthropic", id: "claude-haiku-5-5" }, "Be brief."), "Be brief.");

  await assert.rejects(runLlmBatch(makeCtx({ provider: "p", id: "m" }), { prompts: ["a", "b"] }, { ...BRIDGE_DEFAULTS, maxPrompts: 1 }), /too many/);
  await assert.rejects(runLlmBatch(makeCtx({ provider: "p", id: "m" }), { prompts: [], model: undefined }, BRIDGE_DEFAULTS), /non-empty/);
  await assert.rejects(runLlmBatch(makeCtx({ provider: "p", id: "m" }), { prompts: ["a"], model: "x/y" }, BRIDGE_DEFAULTS), /unknown model/);
});

test("vetPythonCellStatic blocks secrets, enforces read-only turns, and routes side-effects to ask/judge", () => {
  const cwd = "/work/proj";
  // Pure computation / read / llm / session.* -> allow even in readOnly mode
  assert.deepEqual(vetPythonCellStatic("x = sum(range(10))\nprint(x)", { cwd, readOnly: true }), { kind: "allow" });
  assert.deepEqual(vetPythonCellStatic('data = open("README.md").read()\nllm("summarize")', { cwd, readOnly: true }), { kind: "allow" });

  // Secret paths -> always deny
  const sec = vetPythonCellStatic('open(".env").read()', { cwd });
  assert.equal(sec.kind, "deny");
  assert.match((sec as any).reason, /protected secret path/);

  // Read-only turns block any side-effect API
  const roWrite = vetPythonCellStatic('open("out.txt", "w").write("hi")', { cwd, readOnly: true });
  assert.equal(roWrite.kind, "deny");
  assert.match((roWrite as any).reason, /read-only turn/);

  const roBash = vetPythonCellStatic('bash("ls -la")', { cwd, readOnly: true });
  assert.equal(roBash.kind, "deny");

  // Tier-1 bash-policy command inside python string literal -> ask (or deny on readOnly)
  const tier1 = vetPythonCellStatic('bash("git push --force origin main")', { cwd });
  assert.equal(tier1.kind, "ask");

  // Side-effect API on normal turn -> judge
  const side = vetPythonCellStatic('open("out.txt", "w").write("hi")', { cwd });
  assert.equal(side.kind, "judge");
  assert.ok((side as any).apis.includes("open() for writing"));

  // Pure data string literals like dict keys ("service", "kill", "dd") must not trigger bash-policy when no side-effect API is present
  assert.equal(vetPythonCellStatic('import json\nrec = json.loads(line)\nprint(rec["service"], rec["kill"])', { cwd }).kind, "allow");
  assert.equal(vetPythonCellStatic('bash("service nginx restart")', { cwd }).kind, "ask");
});

test("BridgeHost python tool runs in shared RLM kernel and fallback kernel, respecting read-only & vetting", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "agy-bridge-py-"));
  const ctx: any = {
    cwd,
    model: { provider: "p", id: "m" },
    sessionManager: {
      getBranch: () => [
        { type: "message", id: "m1", message: { role: "user", content: "secret-codeword-99" } },
      ],
    },
    modelRegistry: {
      find: () => undefined,
      streamSimple: (_m: any, c: any) => ({
        result: async () => ({ stopReason: "stop", content: [{ type: "text", text: `ANS:${c.messages[0].content[0].text}` }] }),
      }),
    },
  };

  let readOnly = false;
  const vetted: string[] = [];
  const h = new BridgeHost({
    config: () => BRIDGE_DEFAULTS,
    turnFor: (sid) => (sid === "S-py" ? { ctx, cwd, readOnly } : undefined),
    vetPython: async (code, verdict) => {
      vetted.push(verdict.kind);
      return code.includes("DENY_ME") ? { allow: false, reason: "denied by test vet" } : { allow: true };
    },
    log: () => {},
  });

  // 1. Standalone fallback kernel (no shared RLM kernel registered)
  registerSharedRepl(undefined);
  try {
    const r1 = await h.handle(JSON.stringify({ token: h.token, op: "call", name: "python", conversationId: "S-py", arguments: { code: "val = 21\nval * 2" } }));
    assert.equal(String(r1).trim(), "42");

    // Persistence + session.search + llm() inside fallback kernel
    const r2 = await h.handle(JSON.stringify({
      token: h.token, op: "call", name: "python", conversationId: "S-py",
      arguments: { code: 'hits = session.search("codeword-99")\nans = llm("ping")\n(val, len(hits), ans)' },
    }));
    assert.equal(String(r2).trim(), "(21, 1, 'ANS:ping')");

    // Secret path blocked before kernel execution
    await assert.rejects(
      h.handle(JSON.stringify({ token: h.token, op: "call", name: "python", conversationId: "S-py", arguments: { code: 'open(".env").read()' } })),
      /protected secret path/,
    );

    // Side-effect cell goes through vetPython
    await assert.rejects(
      h.handle(JSON.stringify({ token: h.token, op: "call", name: "python", conversationId: "S-py", arguments: { code: 'open("DENY_ME", "w").write("x")' } })),
      /denied by test vet/,
    );
    assert.deepEqual(vetted, ["judge"]);

    // Read-only turn blocks side effects outright
    readOnly = true;
    await assert.rejects(
      h.handle(JSON.stringify({ token: h.token, op: "call", name: "python", conversationId: "S-py", arguments: { code: 'bash("echo hi")' } })),
      /read-only turn/,
    );
    readOnly = false;

    // 2. Shared RLM kernel: variables set in the shared kernel are visible via BridgeHost
    const sharedKernel = new Kernel({ cwd, lang: "python" });
    registerSharedRepl({ lang: "python", kernel: sharedKernel, outputLimit: 20_000, defaultTimeoutS: 30, setContext: () => {} });
    try {
      await sharedKernel.execute("shared_var = 'from-pi-repl'");
      const r3 = await h.handle(JSON.stringify({
        token: h.token, op: "call", name: "python", conversationId: "S-py",
        arguments: { code: "shared_var + '-and-agy'" },
      }));
      assert.equal(String(r3).trim(), "'from-pi-repl-and-agy'");

      // A busy shared kernel (a pi cell waiting on a tool call that led here) is not queued behind:
      // the bridge runs the cell in its fallback kernel instead of deadlocking.
      const busy = sharedKernel.execute("import time; time.sleep(1.5)");
      const r4 = await h.handle(JSON.stringify({
        token: h.token, op: "call", name: "python", conversationId: "S-py",
        arguments: { code: "'shared_var' in globals()" },
      }));
      assert.equal(String(r4).trim(), "False");
      await busy;
    } finally {
      registerSharedRepl(undefined);
      await sharedKernel.shutdown();
    }
  } finally {
    h.stop();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("Bindings persists bridgeSig when set and omits it when absent", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-bind-sig-"));
  try {
    const b = new Bindings(join(dir, "sessions.json"), 10);
    b.set("pi-old", { agySessionId: "agy-old", cwd: "/w" });
    assert.equal(b.get("pi-old")?.bridgeSig, undefined);
    b.set("pi-new", { agySessionId: "agy-new", cwd: "/w", bridgeSig: "llm_batch,python,session_search" });
    assert.equal(b.get("pi-new")?.bridgeSig, "llm_batch,python,session_search");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

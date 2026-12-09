// Stdio MCP server that agy spawns (ACP `session/new` → `mcpServers`). It owns no tools itself: every
// `tools/list` / `tools/call` is forwarded to the pi process over the unix socket named in PI_AGY_BRIDGE_SOCKET
// (one JSON line per connection, authenticated by PI_AGY_BRIDGE_TOKEN). Plain JS so node runs it without a loader.
import { createConnection } from "node:net";

const SOCKET = process.env.PI_AGY_BRIDGE_SOCKET;
const TOKEN = process.env.PI_AGY_BRIDGE_TOKEN;
const CALL_TIMEOUT_MS = Number(process.env.PI_AGY_BRIDGE_TIMEOUT_MS) || 15 * 60_000;

const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");

/** One request to the pi host; resolves to its `result` or rejects with its `error`. */
export function hostRequest(body, { socket = SOCKET, token = TOKEN, timeoutMs = CALL_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    if (!socket || !token) return reject(new Error("pi bridge is not configured (missing socket or token)"));
    const conn = createConnection(socket);
    let buf = "";
    let done = false;
    const finish = (fn, v) => { if (done) return; done = true; clearTimeout(timer); conn.destroy(); fn(v); };
    const timer = setTimeout(() => finish(reject, new Error("pi bridge timed out")), timeoutMs);
    conn.setEncoding("utf8");
    conn.on("connect", () => conn.write(JSON.stringify({ ...body, token }) + "\n"));
    conn.on("data", (c) => {
      buf += c;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      let msg;
      try { msg = JSON.parse(buf.slice(0, nl)); } catch { return finish(reject, new Error("pi bridge sent invalid JSON")); }
      if (msg.error) finish(reject, new Error(String(msg.error)));
      else finish(resolve, msg.result);
    });
    conn.on("error", (e) => finish(reject, new Error(`pi bridge unreachable: ${e.message}`)));
    conn.on("close", () => finish(reject, new Error("pi bridge closed the connection")));
  });
}

async function handle(m) {
  const reply = (result) => send({ jsonrpc: "2.0", id: m.id, result });
  const fail = (code, message) => send({ jsonrpc: "2.0", id: m.id, error: { code, message } });
  switch (m.method) {
    case "initialize":
      return reply({
        protocolVersion: m.params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "pi-bridge", version: "0.1.0" },
        instructions: "Tools that run inside the user's pi session (the agent harness that started you).",
      });
    case "ping":
    case "server/discover":
      return reply({});
    case "tools/list":
      try { return reply({ tools: await hostRequest({ op: "list" }) }); } catch (e) { return fail(-32603, e.message); }
    case "tools/call": {
      const meta = m.params?._meta ?? {};
      const conversationId = meta["antigravity.google/conversation_id"] ?? meta["antigravity.google/root_conversation_id"];
      try {
        const text = await hostRequest({ op: "call", conversationId, rootConversationId: meta["antigravity.google/root_conversation_id"], name: m.params?.name, arguments: m.params?.arguments ?? {} });
        return reply({ content: [{ type: "text", text: String(text) }] });
      } catch (e) {
        return reply({ content: [{ type: "text", text: `Error: ${e.message}` }], isError: true });
      }
    }
    default:
      if (m.id !== undefined) fail(-32601, `method not found: ${m.method}`);
  }
}

if (process.env.PI_AGY_BRIDGE_SOCKET) {
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c) => {
    buf += c;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      void handle(m);
    }
  });
  process.stdin.on("end", () => process.exit(0));
}

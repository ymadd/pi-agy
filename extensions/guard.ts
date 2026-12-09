/**
 * guard: block file tools on secret paths.
 * - read/write/edit: block secrets (.env*, *.pem, *.key, ~/.ssh/, Pi's auth.json)
 * - python/js (extensions/rlm REPL cells): block cells whose string literals name a secret path
 * bash is gated by jev-permission-gate.ts (lib/bash-policy.ts), which also asks before touching these paths.
 * edit: also understands mitsupi's unified-edit payload ({ text } with `[path]` headers or `*** Update File: path`
 *   patch lines); every target path is checked, and a payload whose targets cannot be found is blocked (fail closed).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isSecretPath, REPL_TOOLS, secretPathsInCode } from "./lib/code-policy.ts";

export { isSecretPath, secretPathsInCode };

// Target paths of a file tool call: `path` for the built-in tools, plus every file named in a unified-edit `text` payload.
export const targetPaths = (input: Record<string, unknown>): string[] => {
  const paths: string[] = [];
  if (typeof input.path === "string") paths.push(input.path);
  if (typeof input.text === "string") {
    for (const raw of input.text.replace(/\r\n?/g, "\n").split("\n")) {
      const line = raw.trim();
      const header = line.match(/^\[(.+)\]$/);
      const patch = line.match(/^\*\*\* (?:Add File|Delete File|Update File|Move to): (.+)$/);
      const p = (header?.[1] ?? patch?.[1])?.trim();
      if (p) paths.push(p);
    }
  }
  return paths;
};

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async (event, ctx) => {
    if (REPL_TOOLS.has(event.toolName)) {
      const secret = secretPathsInCode(String((event.input as any)?.code ?? ""))[0];
      if (!secret) return undefined;
      if (ctx.hasUI) ctx.ui.notify(`guard: blocked ${event.toolName} cell touching ${secret}`, "warning");
      return { block: true, reason: `guard: ${secret} is a protected secret path` };
    }
    if (event.toolName === "read" || event.toolName === "write" || event.toolName === "edit") {
      const paths = targetPaths(event.input as Record<string, unknown>);
      if (paths.length === 0) {
        return { block: true, reason: `guard: could not determine the target file of this ${event.toolName} call (fail closed)` };
      }
      const secret = paths.find(isSecretPath);
      if (!secret) return undefined;
      if (ctx.hasUI) ctx.ui.notify(`guard: blocked ${event.toolName} on ${secret}`, "warning");
      return { block: true, reason: `guard: ${secret} is a protected secret path` };
    }
    return undefined;
  });
}

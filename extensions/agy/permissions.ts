/**
 * Permission policy for tool calls Antigravity asks about over ACP (`session/request_permission`).
 *
 *   execute (run_command)   → jev-gate: tier-1 rules ask, routine commands run, the rest goes to Jev; the
 *                             "allow this exact command for the session" list is shared with jev-permission-gate.
 *   read / edit / delete …  → secret paths (guard.ts) are refused; paths outside the workspace and temp dirs ask;
 *                             everything else is allowed.
 *   anything else           → web reads (search, fetch) are allowed, the rest (MCP, browser, …) asks.
 *   no UI                   → whatever would ask is refused.
 *
 * Tool calls that never ask (agy reads and writes inside its workspace without permission) are checked afterwards
 * by `protectedPathTouched()`: the stream cancels the turn when agy touches a secret path.
 */
import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isSecretPath } from "../guard.ts";
import type { AcpPermissionRequest, AcpToolCall } from "./acp.ts";

export type Request =
  | { type: "command"; command: string }
  | { type: "paths"; paths: string[]; write: boolean }
  | { type: "web"; what: string }
  | { type: "other"; what: string };

const PATH_KEYS = ["Path", "path", "AbsolutePath", "TargetFile", "File", "file", "SourcePath", "DestinationPath", "DirectoryPath", "SearchPath", "Cwd"];
const WRITE_KINDS = new Set(["edit", "delete", "move"]);
const READ_KINDS = new Set(["read", "search"]);
const WEB_TOOLS = /^(search_web|read_url_content|read_url|web_search|web_fetch)$/;

/** Every file path a tool call names, from `locations` and the usual raw-input keys. */
export function toolPaths(tc: AcpToolCall): string[] {
  const out = new Set<string>();
  for (const loc of tc.locations ?? []) if (typeof loc?.path === "string" && loc.path) out.add(loc.path);
  const raw = tc.rawInput ?? {};
  for (const k of PATH_KEYS) {
    const v = (raw as any)[k];
    if (typeof v === "string" && v.trim()) out.add(v.trim());
  }
  return [...out];
}

export function classifyToolCall(tc: AcpToolCall): Request {
  const raw = tc.rawInput ?? {};
  const name = tc.name ?? "";
  if (tc.kind === "execute" || name === "run_command" || typeof (raw as any).CommandLine === "string") {
    const command = String((raw as any).CommandLine ?? (raw as any).command ?? tc.title ?? "").trim();
    return { type: "command", command };
  }
  if (WEB_TOOLS.test(name) || tc.kind === "fetch") return { type: "web", what: tc.title ?? name };
  const paths = toolPaths(tc);
  if (paths.length > 0 && (WRITE_KINDS.has(tc.kind ?? "") || READ_KINDS.has(tc.kind ?? "") || /file|dir|edit|write|read|view/i.test(name))) {
    return { type: "paths", paths, write: WRITE_KINDS.has(tc.kind ?? "") || /write|edit|replace|delete|move|sed/i.test(name) };
  }
  return { type: "other", what: tc.title ? `${name || tc.kind || "tool"}: ${tc.title}` : name || tc.kind || "unknown tool" };
}

/**
 * Resolve `p` against `cwd` and follow symlinks on the deepest existing ancestor so that a symlink inside the
 * workspace pointing outside (or to a secret file) cannot bypass workspace / secret checks.
 */
export function resolveReal(p: string, cwd: string): string {
  const abs = path.resolve(cwd, p);
  const tail: string[] = [];
  let cur = abs;
  while (true) {
    try {
      const real = realpathSync(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function realOrResolved(p: string): string {
  const abs = path.resolve(p);
  try { return realpathSync(abs); } catch { return abs; }
}

/** True when `p` (resolved against cwd, following symlinks) lies inside the workspace or a temp dir. */
export function insideWorkspace(p: string, cwd: string): boolean {
  const real = resolveReal(p, cwd);
  const roots = [realOrResolved(cwd), realOrResolved(os.tmpdir()), realOrResolved("/tmp"), realOrResolved("/var/tmp")];
  return roots.some((r) => real === r || real.startsWith(r.endsWith(path.sep) ? r : r + path.sep));
}

export type PathVerdict = { verdict: "allow" } | { verdict: "deny"; why: string } | { verdict: "ask"; why: string };

function isSecretAny(p: string, cwd: string): boolean {
  return isSecretPath(p) || isSecretPath(path.resolve(cwd, p)) || isSecretPath(resolveReal(p, cwd));
}

export function pathPolicy(paths: string[], cwd: string, write: boolean): PathVerdict {
  const secret = paths.find((p) => isSecretAny(p, cwd));
  if (secret) return { verdict: "deny", why: `${secret} is a protected secret path` };
  const outside = paths.filter((p) => !insideWorkspace(p, cwd));
  if (outside.length) return { verdict: "ask", why: `${write ? "writes" : "reads"} outside the workspace: ${outside.join(", ")}` };
  return { verdict: "allow" };
}

/** A secret path a tool call touched (for calls agy runs without asking), or undefined. */
export function protectedPathTouched(tc: AcpToolCall, cwd: string): string | undefined {
  return toolPaths(tc).find((p) => isSecretAny(p, cwd));
}

const REQUIRED_DENY_PATTERNS: { label: string; re: RegExp }[] = [
  { label: ".env", re: /(?:^|[^a-zA-Z0-9])\.env(?:\b|\*|$)/ },
  { label: ".ssh", re: /(?:^|[^a-zA-Z0-9])\.ssh(?:\b|\/|\*|$)/ },
  { label: "*.pem", re: /\.pem(?:\b|\*|$)/ },
];

/** Inspect an agy settings object for deny rules covering `.env`, `.ssh`, and `*.pem`. */
export function checkAgyDenyRules(settings: unknown): { ok: boolean; present: string[]; missing: string[] } {
  const entries: string[] = [];
  const collect = (v: unknown, underDeny: boolean) => {
    if (typeof v === "string") { if (underDeny) entries.push(v); return; }
    if (Array.isArray(v)) { for (const x of v) collect(x, underDeny); return; }
    if (v && typeof v === "object") {
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        const isDenyKey = /deny|block|ignore|exclude/i.test(k);
        collect(val, underDeny || isDenyKey);
      }
    }
  };
  collect(settings, false);
  const present: string[] = [];
  const missing: string[] = [];
  for (const req of REQUIRED_DENY_PATTERNS) {
    if (entries.some((e) => req.re.test(e))) present.push(req.label);
    else missing.push(req.label);
  }
  return { ok: missing.length === 0, present, missing };
}

export const optionOf = (req: AcpPermissionRequest, allow: boolean) =>
  (req.options.find((o) => o.kind === (allow ? "allow_once" : "reject_once")) ??
    req.options.find((o) => (allow ? o.kind.startsWith("allow") : o.kind.startsWith("reject"))))?.optionId;

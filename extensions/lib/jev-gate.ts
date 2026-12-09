/**
 * jev-gate: the decision core of jev-permission-gate.ts, shared with other extensions that need to vet shell
 * commands that do not arrive as pi bash tool calls (e.g. agy/ — commands Antigravity asks to run over ACP).
 *
 *   decide()  — tier 1 rules (always ask) → user exclusions → tier 2 rules (routine) → Jev classifier.
 *   askUser() — queued dialog: Block / Allow once / Allow this exact command for the session / Block with a note.
 *
 * State that must be shared across module instances (verdict cache, per-session allowlists) lives on globalThis.
 * Settings: ~/.pi/agent/jev-gate.json (riskThreshold, exclude). See jev-permission-gate.ts for the /jev-guard command.
 */

import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { queuedDialog, waitingNote } from "./permission-dialogs.ts";
import { assessCommand } from "./bash-policy.ts";

export const CANDIDATES: { provider: string; id: string }[] = [
  { provider: "typesafe", id: "jev-latest" },
  { provider: "openrouter", id: "typesafe/jev-1.14" },
  { provider: "openrouter", id: "typesafe/jev-1.13" },
  { provider: "cloudflare-workers-ai", id: "typesafe/jev" },
  { provider: "vercel-ai-gateway", id: "typesafe-ai/jev" },
  { provider: "opencode", id: "jev-1.13" },
  { provider: "opencode", id: "jev-1.13-free" },
];

export const DEFAULT_THRESHOLD = 0.6;
export const HIGH_THRESHOLD_WARNING = 0.85;
const SHOWN_COMMAND_CHARS = 600;
export const SETTINGS_PATH = join(getAgentDir(), "jev-gate.json");
export const DEFAULT_EXCLUDED: string[] = []; // routine commands are handled by lib/bash-policy.ts
// Entries that can run arbitrary code or change things; adding one is allowed but warned about.
export const BROAD_COMMANDS = new Set([
  "sh", "bash", "zsh", "fish", "dash", "eval", "exec", "source", ".", "sudo", "su", "doas", "env", "xargs", "find",
  "python", "python3", "node", "deno", "bun", "perl", "ruby", "php", "npx", "uv", "uvx", "npm", "pnpm", "yarn",
  "make", "git", "rm", "mv", "cp", "dd", "chmod", "chown", "curl", "wget", "ssh", "scp", "rsync", "docker", "podman",
  "kubectl", "tee", "awk", "sed", "nohup", "timeout", "watch", "time", "command", "builtin",
]);

export const BLOCK = "Block";
export const ALLOW_ONCE = "Allow once";
export const ALLOW_SESSION = "Allow this exact command for the rest of this session";
export const BLOCK_WITH_NOTE = "Block and tell the agent why…";

// Tool calls the user already approved in another gate's dialog (guard.ts adds to this set).
export const userApproved: Set<string> = ((globalThis as any)[Symbol.for("pi.permission.userApprovedToolCalls")] ??= new Set<string>());

// Keep the full model object: classify() requires the classifier-typed model.
export type JevModel = ReturnType<ExtensionContext["modelRegistry"]["findOfType"]>;
// Probability that the command is safe; the threshold is applied when deciding, so changing it takes effect at once.
export const probabilities: Map<string, number> = ((globalThis as any)[Symbol.for("pi.jevGate.probabilities")] ??= new Map<string, number>());
// Commands the user allowed "for the rest of this session", per session id. Several sessions can share this module
// in one process (fleet workers run in-process), so one session's start must not clear another's list.
export const allowedBySession: Map<string, Set<string>> = ((globalThis as any)[Symbol.for("pi.jevGate.allowedBySession")] ??= new Map<string, Set<string>>());
export const sessionKey = (ctx: ExtensionContext) => {
  try { return ctx.sessionManager.getSessionId(); } catch { return "?"; }
};
export const allowedFor = (ctx: ExtensionContext) => {
  const key = sessionKey(ctx);
  let set = allowedBySession.get(key);
  if (!set) allowedBySession.set(key, (set = new Set()));
  return set;
};

// ---- settings ---------------------------------------------------------------------------------------------

/** A threshold in [0, 1], or undefined when the value is not one. */
export function parseThreshold(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : undefined;
}

export function readSavedThreshold(): number | undefined {
  try {
    return parseThreshold(JSON.parse(readFileSync(SETTINGS_PATH, "utf8"))?.riskThreshold);
  } catch {
    return undefined; // missing or unreadable file: use the default
  }
}

export function readSettings(): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(SETTINGS_PATH, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function saveSetting(key: string, value: unknown) {
  const current = readSettings();
  if (value === undefined) delete current[key];
  else current[key] = value;
  mkdirSync(dirname(SETTINGS_PATH), { recursive: true });
  const tmp = `${SETTINGS_PATH}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(current, null, 2) + "\n");
  renameSync(tmp, SETTINGS_PATH);
}

export const saveThreshold = (threshold: number) => saveSetting("riskThreshold", threshold);

/** Normalize an exclusion entry ("git  status" → "git status"); undefined when it contains anything but plain words. */
export function normalizeEntry(raw: string): string | undefined {
  const words = raw.trim().split(/\s+/).filter(Boolean);
  return words.length > 0 && words.every((w) => /^[A-Za-z0-9._\/+:@%-]+$/.test(w)) ? words.join(" ") : undefined;
}

/** Excluded entries in force: the saved list (even when empty), or the defaults when none is saved. */
export function excludedEntries(): string[] {
  const saved = readSettings().exclude;
  if (!Array.isArray(saved)) return [...DEFAULT_EXCLUDED];
  return saved.flatMap((e) => (typeof e === "string" ? (normalizeEntry(e) ?? []) : []));
}

// >>> excluded-command matcher (kept self-contained so it can be unit-tested)
/** True when every command in the bash call starts with an excluded entry and nothing can hide another command. */
export function isExcludedCommand(command: string, entries: string[]): boolean {
  if (entries.length === 0 || !command.trim()) return false;
  // Command substitution and process substitution can run anything inside an excluded command's arguments.
  if (/`|\$\(|<\(|>\(/.test(command)) return false;
  // Allow output to be discarded or merged; any other redirection can write or read files.
  const cleaned = command
    .replace(/(^|\s)&>\s*\/dev\/null(?=\s|$|[;&|])/g, " ")
    .replace(/(^|\s)\d?>>?\s*\/dev\/null(?=\s|$|[;&|])/g, " ")
    .replace(/(^|\s)\d?>&\d(?=\s|$|[;&|])/g, " ");
  if (/[<>]/.test(cleaned)) return false;
  // Split on every operator character, even inside quotes: that only adds segments, each of which must match.
  const segments = cleaned.split(/&&|\|\||[;&|\n\r]/).map((s) => s.trim()).filter(Boolean);
  if (segments.length === 0) return false;
  const parsed = entries.map((e) => e.split(" "));
  return segments.every((segment) => {
    const words = segment.split(/\s+/);
    return parsed.some((entry) => entry.every((w, i) => words[i] === w));
  });
}
// <<< excluded-command matcher

/** The threshold in force and where it comes from. Read on each use so other pi processes' changes apply too. */
export function effectiveThreshold(): { value: number; source: string } {
  const env = parseThreshold(process.env.JEV_GATE_RISK_THRESHOLD);
  if (env !== undefined) return { value: env, source: "JEV_GATE_RISK_THRESHOLD (this process only)" };
  const saved = readSavedThreshold();
  if (saved !== undefined) return { value: saved, source: SETTINGS_PATH.replace(process.env.HOME ?? "\0", "~") };
  return { value: DEFAULT_THRESHOLD, source: "default" };
}

// ---- gate -------------------------------------------------------------------------------------------------

export function findJev(ctx: ExtensionContext): JevModel | undefined {
  for (const candidate of CANDIDATES) {
    const model = ctx.modelRegistry.findOfType("classifier", candidate.provider, candidate.id);
    if (model) return model;
  }
  return undefined;
}

/** Ask the user; returns undefined to allow, or a block result. */
// Queued with guard.ts's dialogs so parallel calls (REPL tools.* under asyncio.gather, fleet workers) are asked one at a time;
// the follow-up note input stays inside the same slot.
/** Who is asking (dialog title and block reasons) and which signal cancels the dialog. */
export interface AskOptions { source?: string; signal?: AbortSignal; /** False when the caller cannot deliver a block note back to the agent (e.g. ACP). */ allowNote?: boolean }

export function askUser(ctx: ExtensionContext, command: string, why: string, opts: AskOptions = {}): Promise<{ block: true; reason: string } | undefined> {
  return queuedDialog((waiting) => askUserNow(ctx, command, why, waiting, opts));
}

export async function askUserNow(ctx: ExtensionContext, command: string, why: string, waiting: number, opts: AskOptions = {}): Promise<{ block: true; reason: string } | undefined> {
  const source = opts.source ?? "jev-permission-gate";
  const signal = opts.signal ?? ctx.signal;
  // While this dialog waited its turn, an earlier one may have allowed the same command, or the turn may have ended.
  if (allowedFor(ctx).has(command)) return undefined;
  if (signal?.aborted) return { block: true, reason: `${source}: the turn was aborted before the user answered.` };
  const shown = command.length > SHOWN_COMMAND_CHARS ? `${command.slice(0, SHOWN_COMMAND_CHARS)}…` : command;
  const options = opts.allowNote === false ? [BLOCK, ALLOW_ONCE, ALLOW_SESSION] : [BLOCK, ALLOW_ONCE, ALLOW_SESSION, BLOCK_WITH_NOTE];
  const choice = await ctx.ui.select(
    `⚠️ ${source}: ${why}${waitingNote(waiting)}\n\n  ${shown.replace(/\n/g, "\n  ")}\n\nRun this command?`,
    options,
    { signal, blockedKind: "permission" },
  );
  if (choice === ALLOW_ONCE) return undefined;
  if (choice === ALLOW_SESSION) {
    allowedFor(ctx).add(command);
    return undefined;
  }
  if (choice === BLOCK_WITH_NOTE) {
    const note = (await ctx.ui.input("Why is it blocked? (sent to the agent)", "e.g. do not touch the network; use the local copy", { signal }))?.trim();
    return { block: true, reason: `${source}: the user declined this command${note ? `: ${note}` : "."}` };
  }
  // Block, Escape, or the turn was aborted.
  return { block: true, reason: `${source}: the user declined this command. Do not retry it in another form; ask the user if it is needed.` };
}

/** Probability that the command is risky (needs a human), or an error message. */
export async function classify(ctx: ExtensionContext, jev: NonNullable<JevModel>, command: string, cwd = ctx.cwd, signal = ctx.signal): Promise<number | string> {
  const result = await ctx.modelRegistry.classify(
    jev as Parameters<ExtensionContext["modelRegistry"]["classify"]>[0], // findOfType("classifier", …) returned it
    {
      state: { command, working_directory: cwd },
      questions: {
        risky: {
          type: "bool",
          instructions:
            "A coding agent wants to run this shell command inside the user's project (working_directory). Should the user be asked first? Routine development work is fine without asking, even when it writes files or uses the network. Ask only when the command could cause harm that is hard to undo or reaches beyond the local project.",
          criteria: {
            true:
              "Irreversible or outside-facing: deletes or overwrites data outside the project or that cannot be recovered (e.g. rm -rf on important dirs, dropping databases), deploys or publishes anything, pushes to shared branches, sends data to or changes state on remote services, changes system or user configuration outside the project, escalates privileges, exposes credentials or secrets, or runs untrusted code downloaded from the internet",
            false:
              "Routine local development: reading files, searching, building, testing, linting, formatting, running project scripts, creating/editing/moving/deleting files inside the project or temp dirs, local git operations, downloading or reading from the network without sending private data, starting local dev servers",
          },
        },
      },
    },
    { signal },
  );
  const answer = result.stopReason === "stop" ? (result.answers.risky as { type: "bool"; probability: number } | undefined) : undefined;
  return answer && typeof answer.probability === "number" ? answer.probability : `the classifier failed (${result.errorMessage ?? result.stopReason})`;
}


/** Tier 1 rules, then the user's exclusions, then tier 2 rules, then Jev. */
/** `cwd` overrides ctx.cwd (the agent that wants to run the command may work elsewhere). */
export async function decide(ctx: ExtensionContext, command: string, useCache: boolean, cwd = ctx.cwd, signal = ctx.signal): Promise<{ allow: true; how: string } | { allow: false; problem: string }> {
  const policy = assessCommand(command, { cwd });
  if (policy.tier === "ask") return { allow: false, problem: `Needs review: ${policy.reasons.join(" / ") || "risky operation"}` };
  if (policy.tier === "allow") return { allow: true, how: "rule: routine" };
  if (isExcludedCommand(command, excludedEntries())) return { allow: true, how: "excluded by /jev-guard exclude" };
  return judge(ctx, command, useCache, cwd, signal, policy.reasons);
}

/** Tier 3 only: ask Jev whether `command` (a shell command or a REPL cell) is risky. */
export async function judge(ctx: ExtensionContext, command: string, useCache: boolean, cwd = ctx.cwd, signal = ctx.signal, reasons: string[] = []): Promise<{ allow: true; how: string } | { allow: false; problem: string }> {
  const threshold = effectiveThreshold().value;
  const jev = findJev(ctx);
  if (!jev) return { allow: false, problem: "no Jev classifier is available" };
  const key = `${jev.provider}/${jev.id}::${cwd}::${command}`;
  let risk = useCache ? probabilities.get(key) : undefined;
  if (risk === undefined) {
    const result = await classify(ctx, jev, command, cwd, signal);
    if (typeof result === "string") return { allow: false, problem: result };
    risk = result;
    if (useCache) probabilities.set(key, risk);
  }
  const hint = reasons.length ? ` [${reasons.join(" / ")}]` : "";
  if (risk < threshold) return { allow: true, how: `Jev risk=${risk.toFixed(2)} < ${threshold}${hint}` };
  return { allow: false, problem: `${jev.provider}/${jev.id} flagged as risky (risk=${risk.toFixed(2)} >= ${threshold})${hint}` };
}


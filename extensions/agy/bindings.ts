/**
 * Persistent mapping from pi session id → Antigravity session binding (`~/.pi/agent/agy/sessions.json`).
 *
 * Reads from disk on every get/set (read-modify-write + atomic rename) so concurrent pi processes do not
 * overwrite each other's bindings. No pi imports, so it can be unit-tested directly.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface Binding {
  agySessionId: string;
  cwd: string;
  modelId?: string;
  /** Signature of the pi MCP bridge configuration attached when this agy session was created/loaded. */
  bridgeSig?: string;
}

type StoredBinding = Binding & { at: number };

function writeJsonAtomic(file: string, value: unknown) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  renameSync(tmp, file);
}

export class Bindings {
  private readonly file: string;
  private readonly max: number;

  constructor(file: string, max = 500) {
    this.file = file;
    this.max = max;
  }

  private readAll(): Record<string, StoredBinding> {
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  get(id: string): Binding | undefined {
    const b = this.readAll()[id];
    return b
      ? {
          agySessionId: b.agySessionId,
          cwd: b.cwd,
          modelId: b.modelId,
          ...(b.bridgeSig !== undefined ? { bridgeSig: b.bridgeSig } : {}),
        }
      : undefined;
  }

  set(id: string, b: Binding | undefined) {
    const map = this.readAll();
    const prev = map[id];
    if (!b) {
      if (!prev) return;
      delete map[id];
    } else {
      if (
        prev &&
        prev.agySessionId === b.agySessionId &&
        prev.cwd === b.cwd &&
        prev.modelId === b.modelId &&
        prev.bridgeSig === b.bridgeSig
      ) return;
      map[id] = { ...b, at: Date.now() };
      const ids = Object.keys(map);
      if (ids.length > this.max) {
        ids.sort((a, c) => map[a].at - map[c].at).slice(0, ids.length - this.max).forEach((k) => delete map[k]);
      }
    }
    try { writeJsonAtomic(this.file, map); } catch {}
  }
}

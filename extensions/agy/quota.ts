/**
 * Antigravity quota via `agy -p /usage --output-format json` (a slash command: no model call, no quota used).
 */
import { execFile } from "node:child_process";

export interface Bucket { id: string; window: string; remaining: number; reset?: string }
export interface Quota { fetchedAt: number; buckets: Bucket[] }

export function parseUsage(json: string): Quota {
  const data = JSON.parse(json);
  const groups = data?.command?.data?.groups;
  if (!Array.isArray(groups)) throw new Error("unexpected /usage output");
  const buckets: Bucket[] = [];
  for (const g of groups) for (const b of g?.buckets ?? []) {
    if (typeof b?.id !== "string" || typeof b?.remaining_fraction !== "number") continue;
    const reset = typeof b.reset_time === "string" && !b.reset_time.startsWith("1970") ? b.reset_time : undefined;
    buckets.push({ id: b.id, window: String(b.window ?? ""), remaining: b.remaining_fraction, reset });
  }
  return { fetchedAt: Date.now(), buckets };
}

export const bucket = (q: Quota | undefined, id: string) => q?.buckets.find((b) => b.id === id);

const pct = (n: number) => `${Math.round(n * 100)}%`;

/** Footer text, e.g. "agy 5h 82% · wk 64%". */
export function statusText(q: Quota | undefined): string | undefined {
  const h = bucket(q, "gemini-5h");
  const w = bucket(q, "gemini-weekly");
  if (!h && !w) return undefined;
  return `agy ${h ? `5h ${pct(h.remaining)}` : ""}${h && w ? " · " : ""}${w ? `wk ${pct(w.remaining)}` : ""}`;
}

export function describe(q: Quota): string {
  const when = (s?: string) => (s ? new Date(s).toLocaleString() : "—");
  const row = (id: string, label: string) => {
    const b = bucket(q, id);
    return b ? `${label.padEnd(22)} ${pct(b.remaining).padStart(4)} left   resets ${when(b.reset)}` : undefined;
  };
  return [
    row("gemini-5h", "Gemini · 5 hours"),
    row("gemini-weekly", "Gemini · week"),
    row("3p-5h", "Claude/GPT · 5 hours"),
    row("3p-weekly", "Claude/GPT · week"),
  ].filter(Boolean).join("\n");
}

export class QuotaCache {
  private value?: Quota;
  private inflight?: Promise<Quota>;
  private readonly command: () => string;
  constructor(command: () => string) { this.command = command; }

  get last() { return this.value; }
  invalidate() { if (this.value) this.value = { ...this.value, fetchedAt: 0 }; }

  get(maxAgeMs = 120_000): Promise<Quota> {
    if (this.value && Date.now() - this.value.fetchedAt < maxAgeMs) return Promise.resolve(this.value);
    if (this.inflight) return this.inflight;
    this.inflight = new Promise<Quota>((resolve, reject) => {
      execFile(this.command(), ["-p", "/usage", "--output-format", "json"], { timeout: 30_000, maxBuffer: 1 << 20, cwd: process.env.HOME }, (err, stdout) => {
        if (err) return reject(err);
        try { resolve((this.value = parseUsage(stdout))); } catch (e) { reject(e); }
      }).stdin?.end();
    }).finally(() => { this.inflight = undefined; });
    return this.inflight;
  }
}

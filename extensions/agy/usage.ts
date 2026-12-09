/**
 * Usage mapping for the `agy` (ACP) provider. No pi runtime imports, so it can be unit-tested.
 */
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AcpUpdate, AcpUsage } from "./acp.ts";

/** `used` of an ACP `usage_update` (agy's current context occupancy), or undefined for other/empty updates. */
export function acpContextUsed(u: AcpUpdate): number | undefined {
  if (u.sessionUpdate !== "usage_update") return undefined;
  return typeof u.used === "number" && Number.isFinite(u.used) && u.used > 0 ? u.used : undefined;
}

/**
 * Map an ACP prompt result's usage into pi's usage.
 *
 * agy runs its own tool loop, so one ACP turn is many model calls and `result.usage` is their SUM (each call re-reads
 * the whole context, mostly as cache reads): a 12k-token context can report 47k after four tool steps, and long
 * turns report several times the 1M window. pi reads `totalTokens` as the context size (context % and
 * auto-compaction), so it gets the real occupancy from the last `usage_update.used` of the turn instead. The other
 * fields keep agy's summed per-turn figures (actual token spend). Without a usage_update, fall back to the old sum.
 */
export function applyAcpUsage(target: AssistantMessage["usage"], u: AcpUsage | undefined, contextUsed: number | undefined) {
  const v = u ?? {};
  target.input = v.inputTokens ?? 0;
  target.cacheRead = v.cachedReadTokens ?? 0;
  target.cacheWrite = v.cachedWriteTokens ?? 0;
  target.output = v.outputTokens ?? 0;
  if (v.thoughtTokens !== undefined) (target as any).reasoning = v.thoughtTokens;
  target.totalTokens = contextUsed ?? v.totalTokens ?? target.input + target.cacheRead + target.cacheWrite + target.output;
}

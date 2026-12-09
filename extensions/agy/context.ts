/**
 * Tracks captured ExtensionContext instances safely across session replacements.
 *
 * Pi invalidates an extension instance's ExtensionContext objects on session
 * replacement (new / resume / fork) or reload; any property access on a stale
 * ctx throws. ContextTracker probes `.cwd` before returning a ctx, falls back
 * to the last known plain-string cwd, and clears all entries on shutdown.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface ResolvedContext {
  ctx?: ExtensionContext;
  cwd: string;
  known: boolean;
}

/** Return `ctx` only if it is still active (its `.cwd` getter does not throw). */
export function activeContext(ctx: ExtensionContext | undefined): ExtensionContext | undefined {
  if (!ctx) return undefined;
  try {
    void ctx.cwd;
    return ctx;
  } catch {
    return undefined;
  }
}

export class ContextTracker {
  private contexts = new Map<string, { ctx: ExtensionContext; cwd: string }>();
  private lastCtx: ExtensionContext | undefined;
  private lastCwd: string | undefined;

  remember(ctx: ExtensionContext): void {
    try {
      const cwd = ctx.cwd;
      this.lastCtx = ctx;
      this.lastCwd = cwd;
      this.contexts.set(ctx.sessionManager.getSessionId(), { ctx, cwd });
    } catch {
      // Stale ctx; ignore.
    }
  }

  latest(): ExtensionContext | undefined {
    const live = activeContext(this.lastCtx);
    if (!live) this.lastCtx = undefined;
    return live;
  }

  forSession(id?: string): ResolvedContext {
    const hit = id ? this.contexts.get(id) : undefined;
    if (hit) {
      const live = activeContext(hit.ctx);
      if (live) return { ctx: live, cwd: hit.cwd, known: true };
      this.contexts.delete(id!);
      return { ctx: undefined, cwd: hit.cwd, known: true };
    }
    const live = this.latest();
    const cwd = live ? live.cwd : (this.lastCwd ?? process.cwd());
    return { ctx: live, cwd, known: false };
  }

  clear(): void {
    this.contexts.clear();
    this.lastCtx = undefined;
  }
}

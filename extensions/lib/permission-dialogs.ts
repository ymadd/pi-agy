/**
 * One-at-a-time permission dialogs shared by guard.ts and jev-permission-gate.ts.
 *
 * Parallel tool calls (REPL tools.* calls under asyncio.gather or Promise.all, fleet workers) can ask for approval at the same moment. The TUI
 * stacks such dialogs, so an answer meant for one could land on another that popped up on top. This queue shows
 * them in request order, one at a time, and tells each dialog how many others are waiting.
 *
 * State lives on globalThis: the same file may be loaded as separate module instances by different sessions in one
 * process. Do not call this from code that already runs inside a queued dialog (it would wait for itself) — the fleet
 * approval relay therefore does not use it; the gates inside the workers already do.
 */
interface Queue { tail: Promise<unknown>; pending: number }

const queue: Queue = ((globalThis as any)[Symbol.for("pi.permission.dialogQueue")] ??= { tail: Promise.resolve(), pending: 0 });

/** Run `show` when every earlier dialog has finished. `waiting` = dialogs queued behind this one when it opens. */
export function queuedDialog<T>(show: (waiting: number) => Promise<T>): Promise<T> {
  queue.pending++;
  const run = async () => {
    try {
      return await show(queue.pending - 1);
    } finally {
      queue.pending--;
    }
  };
  const result = queue.tail.then(run, run);
  queue.tail = result.catch(() => undefined);
  return result;
}

/** Title suffix such as "  (2 more waiting)". */
export const waitingNote = (waiting: number) => (waiting > 0 ? `  (${waiting} more waiting)` : "");

/**
 * Undo for clearing (and turning an app off): the change shows at once, "Cleared N notifications · Undo" stays for
 * six seconds, then it is made final (the clear is sent). It is made final at once when the menu closes, when the
 * page goes away (`pagehide`) or when another change starts; Undo puts it back unsent. One change waits at a time.
 * Pure (timers are given), for the menu, the sheet, the page and their tests.
 */

export interface UndoableChange {
  /** What the bar says ("Cleared 3 notifications from Notes"). */
  message: string;
  /** Make it final (send the clear). Called once, unless the change is undone. */
  commit: () => void;
  /** Put it back (show the cards again). Called once, instead of `commit`. */
  revert: () => void;
}

export interface UndoTimers {
  set: (fn: () => void, ms: number) => unknown;
  clear: (handle: unknown) => void;
}

export interface UndoQueue {
  /** Start a change: the one waiting is made final first. */
  push(change: UndoableChange): void;
  /** Put the waiting change back. Returns whether there was one. */
  undo(): boolean;
  /** Make the waiting change final now (the menu closed, the page goes away). */
  flush(): void;
  /** The change waiting for its six seconds, if any. */
  readonly pending: UndoableChange | null;
  /** Called whenever the waiting change changes (to show or hide the bar). */
  subscribe(listener: () => void): () => void;
}

/** How long Undo is offered. */
export const UNDO_MS = 6000;

const browserTimers: UndoTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function createUndoQueue({ delayMs = UNDO_MS, timers = browserTimers }: { delayMs?: number; timers?: UndoTimers } = {}): UndoQueue {
  let pending: UndoableChange | null = null;
  let timer: unknown = null;
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());

  const settle = (how: "commit" | "revert") => {
    const change = pending;
    if (!change) return false;
    pending = null;
    if (timer !== null) timers.clear(timer);
    timer = null;
    if (how === "commit") change.commit();
    else change.revert();
    return true;
  };

  return {
    push(change) {
      settle("commit");
      pending = change;
      timer = timers.set(() => {
        timer = null;
        if (settle("commit")) notify();
      }, delayMs);
      notify();
    },
    undo() {
      const had = settle("revert");
      if (had) notify();
      return had;
    },
    flush() {
      if (settle("commit")) notify();
    },
    get pending() {
      return pending;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

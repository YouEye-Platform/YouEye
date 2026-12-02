/**
 * Restarts that an app asks for itself: a `restart:` step of its setup file (a connection's connect file, its sign-in
 * setup). While one runs the main container is Stopped for a moment and then starting, and that is not a crash: the
 * prober takes no failure from it and the app reconciler neither starts nor restarts the app on its own, so it counts
 * nothing toward "keeps crashing" (three connect files of a bundle in a row paused automatic starts). The app stays
 * marked for `INTENDED_RESTART_GRACE_MS` after the restart, while it comes up and before a probe could pass.
 *
 * In memory, per process: after a Control Panel restart nothing is marked, as nothing runs.
 */

export const INTENDED_RESTART_GRACE_MS = 2 * 60_000;

interface Marked { running: number; endedAt?: number }

// Next may bundle this module more than once: one registry for the whole process.
const registryKey = Symbol.for('youeye.intended-restarts');
const registryGlobal = globalThis as typeof globalThis & { [registryKey]?: Map<string, Marked> };
const registry = registryGlobal[registryKey] ??= new Map<string, Marked>();

/** Run `work` (the restart) with `appId` marked as restarting on purpose. */
export async function withIntendedRestart<T>(appId: string, work: () => Promise<T>, now: () => number = Date.now): Promise<T> {
  const marked = registry.get(appId) ?? { running: 0 };
  marked.running += 1;
  registry.set(appId, marked);
  try {
    return await work();
  } finally {
    marked.running -= 1;
    marked.endedAt = now();
  }
}

/** An intended restart of `appId` runs now, or ended less than `INTENDED_RESTART_GRACE_MS` ago. */
export function isIntendedRestart(appId: string, now: number = Date.now()): boolean {
  const marked = registry.get(appId);
  if (!marked) return false;
  if (marked.running > 0) return true;
  if (marked.endedAt !== undefined && now - marked.endedAt < INTENDED_RESTART_GRACE_MS) return true;
  registry.delete(appId);
  return false;
}

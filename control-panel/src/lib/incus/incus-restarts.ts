/**
 * Incus's own restarts of crashed containers (`boot.autorestart`), as its lifecycle events report them: an
 * `instance-restarted` with no requestor (default-route-watch.ts follows the event stream). A restart someone asked
 * for (the Control Panel's restart routes, Spine, the CLI) names its client and is not one. The watchdog takes them
 * each tick and counts them for its crash-loop rule (health/monitor.ts).
 *
 * In memory, per process; one registry for the whole process (Next may bundle this module more than once).
 */

/** Restarts older than this are of no use to the crash-loop rule (its window is 5 minutes). */
const KEEP_MS = 10 * 60_000;
/** At most this many are kept per container (Incus itself stops after 10 a minute). */
const KEEP_COUNT = 30;

const registryKey = Symbol.for('youeye.incus-restarts');
const registryGlobal = globalThis as typeof globalThis & { [registryKey]?: Map<string, number[]> };
const registry = registryGlobal[registryKey] ??= new Map<string, number[]>();

/** Note that Incus restarted `name` by itself at `at`. */
export function noteIncusRestart(name: string, at: number = Date.now()): void {
  const kept = (registry.get(name) ?? []).filter(t => at - t < KEEP_MS);
  kept.push(at);
  registry.set(name, kept.slice(-KEEP_COUNT));
}

/** The restarts of `name` noted since the last call, oldest first; they are then forgotten. */
export function takeIncusRestarts(name: string, now: number = Date.now()): number[] {
  const kept = (registry.get(name) ?? []).filter(t => now - t < KEEP_MS);
  registry.delete(name);
  return kept;
}

/** Forget every container no longer listed (removed meanwhile). */
export function retainIncusRestarts(names: Set<string>): void {
  for (const name of registry.keys()) if (!names.has(name)) registry.delete(name);
}

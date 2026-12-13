/**
 * One operation at a time on a system container (Caddy, Pi-hole, PostgreSQL) in this Control Panel: a System update's
 * rebuild (a click or the night's), Pi-hole's time zone move, a backup or a restore (a core backup and a full restore
 * hold all three; an app's backup PostgreSQL while it dumps the app's database; an app-only restore all three).
 * The platform lifecycle they hold is shared, so it does not keep them apart. One holder per process, also when Next
 * bundles this module more than once. Each takes it after its lifecycles, never the other way round.
 *
 * Re-entrant within one operation: work that already holds a container (a full restore, whose app restores back each
 * app up first) runs inner work on it at once instead of waiting for itself. Only while that hold lasts: a timer or a
 * promise created inside it and still running after the release waits like anyone else.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

const key = Symbol.for('youeye.system-container-locks');
const contextKey = Symbol.for('youeye.system-container-locks.context');
const holder = globalThis as typeof globalThis & {
  [key]?: Map<string, Promise<void>>;
  [contextKey]?: AsyncLocalStorage<ReadonlyMap<string, Hold>>;
};
/** One operation's hold of one container; `active` ends with the hold. */
type Hold = { active: boolean };
const held = (): Map<string, Promise<void>> => (holder[key] ??= new Map());
const context = (): AsyncLocalStorage<ReadonlyMap<string, Hold>> => (holder[contextKey] ??= new AsyncLocalStorage());

/** A caller that would not wait found the container held (`withSystemContainerLock`'s `wait: false`). */
export class SystemContainerBusyError extends Error {
  readonly code = 'system-container-busy';
  constructor(containerName: string) {
    super(`${containerName} is held by a backup, a restore or another update; try again in a moment`);
    this.name = 'SystemContainerBusyError';
  }
}

/**
 * Runs `work` once no other operation holds `containerName`, holding it meanwhile. With `wait: false` it throws
 * SystemContainerBusyError instead of waiting (the check and the taking are one step).
 */
export async function withSystemContainerLock<T>(containerName: string, work: () => T | Promise<T>,
  options: { wait?: boolean } = {}): Promise<T> {
  const mine = context().getStore();
  if (mine?.get(containerName)?.active) return work();
  const locks = held();
  if (options.wait === false && locks.has(containerName)) throw new SystemContainerBusyError(containerName);
  for (let current = locks.get(containerName); current; current = locks.get(containerName)) await current;
  let release!: () => void;
  locks.set(containerName, new Promise<void>((done) => { release = done; }));
  const hold: Hold = { active: true };
  try {
    return await context().run(new Map([...(mine ?? []), [containerName, hold]]), work);
  } finally {
    hold.active = false;
    locks.delete(containerName);
    release();
  }
}

/** Some operation of this process holds `containerName` now. */
export function systemContainerBusy(containerName: string): boolean {
  return held().has(containerName);
}

/**
 * Runs `work` holding every container of `containerNames`, taken one at a time in name order (so two callers that hold
 * several never wait on each other in a circle).
 */
export async function withSystemContainerLocks<T>(containerNames: readonly string[], work: () => T | Promise<T>): Promise<T> {
  const names = [...new Set(containerNames)].sort();
  const hold = (index: number): Promise<T> => index === names.length
    ? Promise.resolve().then(work)
    : withSystemContainerLock(names[index], () => hold(index + 1));
  return hold(0);
}

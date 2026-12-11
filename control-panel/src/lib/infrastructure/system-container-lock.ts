/**
 * One operation at a time on a system container (Caddy, Pi-hole, PostgreSQL) in this Control Panel: a System update's
 * rebuild, Pi-hole's time zone move, a backup reading Pi-hole's config. The platform lifecycle they hold is shared, so
 * it does not keep them apart. One holder per process, also when Next bundles this module more than once.
 */

const key = Symbol.for('youeye.system-container-locks');
const holder = globalThis as typeof globalThis & { [key]?: Map<string, Promise<void>> };
const held = (): Map<string, Promise<void>> => (holder[key] ??= new Map());

/** Runs `work` once no other operation holds `containerName`, holding it meanwhile. */
export async function withSystemContainerLock<T>(containerName: string, work: () => T | Promise<T>): Promise<T> {
  const locks = held();
  for (let current = locks.get(containerName); current; current = locks.get(containerName)) await current;
  let release!: () => void;
  locks.set(containerName, new Promise<void>((done) => { release = done; }));
  try {
    return await work();
  } finally {
    locks.delete(containerName);
    release();
  }
}

/** Some operation of this process holds `containerName` now. */
export function systemContainerBusy(containerName: string): boolean {
  return held().has(containerName);
}

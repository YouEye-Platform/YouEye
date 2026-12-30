/**
 * One read at a time, its answer kept for `ms`: for a page that asks every few seconds. A read that failed is not kept.
 * `key` names it across the route bundles Next may load a module in, so they share the read.
 */
interface Kept { at: number; value: Promise<unknown> }
const keptKey = Symbol.for('youeye.remembered-reads');
const state = globalThis as typeof globalThis & { [keptKey]?: Map<string, Kept> };
const kept = state[keptKey] ??= new Map<string, Kept>();

export function remember<T>(key: string, ms: number, read: () => Promise<T>, now: () => number = () => performance.now()): (fresh?: boolean) => Promise<T> {
  return (fresh = false) => {
    const last = kept.get(key);
    if (last && !fresh && now() - last.at < ms) return last.value as Promise<T>;
    const mine: Kept = { at: now(), value: read() };
    kept.set(key, mine);
    mine.value.catch(() => { if (kept.get(key) === mine) kept.delete(key); });
    return mine.value as Promise<T>;
  };
}

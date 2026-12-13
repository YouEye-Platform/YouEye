// Reduce Motion: the system setting, plus an override for tests and for an in-app switch.
// With it on, every movement becomes a short fade and nothing wiggles (see animate.ts, spring.ts and flip.ts).

const QUERY = "(prefers-reduced-motion: reduce)";

let override: boolean | null = null;
let query: MediaQueryList | null | undefined;
const listeners = new Set<() => void>();

function mediaQuery(): MediaQueryList | null {
  if (query === undefined) {
    query = typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(QUERY) : null;
    query?.addEventListener?.("change", notify);
  }
  return query;
}

function notify() {
  for (const listener of [...listeners]) listener();
}

/** True when motion should be reduced: the override when one is set, else the system setting (false on a server). */
export function prefersReducedMotion(): boolean {
  return override ?? mediaQuery()?.matches ?? false;
}

/** Forces Reduce Motion on (true) or off (false); null goes back to the system setting. */
export function setReducedMotion(value: boolean | null): void {
  if (override === value) return;
  override = value;
  notify();
}

/** Calls `listener` whenever the answer of `prefersReducedMotion()` may have changed; returns the unsubscribe. */
export function subscribeReducedMotion(listener: () => void): () => void {
  mediaQuery();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

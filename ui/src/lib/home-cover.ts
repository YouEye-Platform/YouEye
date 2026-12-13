/**
 * Whether something covers the home completely (an app opened over it, a full-height sheet), so the
 * live wallpaper underneath draws nothing until the home shows again. Whoever covers the home calls
 * `coverHome()` and the release function it returns when it goes.
 */

let covers = 0;
const listeners = new Set<(covered: boolean) => void>();

const emit = () => {
  for (const fn of listeners) fn(covers > 0);
};

export function coverHome(): () => void {
  covers += 1;
  if (covers === 1) emit();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    covers = Math.max(0, covers - 1);
    if (covers === 0) emit();
  };
}

export const isHomeCovered = () => covers > 0;

export function subscribeHomeCover(fn: (covered: boolean) => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

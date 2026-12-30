import type { KeyboardEvent } from "react";

/** The tab a key leads to from the one at `index`: the arrow keys go round, Home and End to the ends. Null: not such a key. */
export function tabFromKey(event: KeyboardEvent, index: number, count: number): number | null {
  if (event.altKey || event.ctrlKey || event.metaKey) return null;
  const next = { Home: 0, End: count - 1, ArrowRight: (index + 1) % count, ArrowLeft: (index + count - 1) % count }[event.key];
  if (next === undefined) return null;
  event.preventDefault();
  return next;
}

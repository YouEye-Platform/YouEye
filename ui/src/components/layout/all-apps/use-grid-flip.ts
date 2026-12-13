/**
 * FLIP for All apps (on @youeye/motion's measure and play): call `capture()` right before a change; after React
 * commits it, every tile moves from where it was drawn to its new place, and an app that went into a folder flies
 * into the folder's small icon (or out of it). Tiles are matched by their icons, so a tile moves icon to icon.
 * `overrides` gives a start for a key (a dropped app starts where its lifted copy was let go); `after` runs once
 * the movement has started (to take the lifted copy away in the same frame).
 */

import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";
import { measure, play, type FlipRects } from "@youeye/motion";

const SELECTOR = "[data-flip-key]:not([data-placeholder])";
const keyOf = (el: Element) => el.getAttribute("data-flip-key");
/** A tile is measured by its icon; a folder's small icon by itself. */
const rectOf = (el: Element) => (el.hasAttribute("data-mini") ? el : el.querySelector("[data-plate]") ?? el).getBoundingClientRect();
const MAX_AGE_MS = 1000;

interface Pending { before: FlipRects; overrides: Map<string, DOMRect>; after: Array<() => void>; at: number }

export function useGridFlip(rootRef: RefObject<HTMLElement | null>) {
  const pending = useRef<Pending | null>(null);

  const capture = useCallback((overrides?: Map<string, DOMRect>, after?: () => void) => {
    const root = rootRef.current;
    if (pending.current && performance.now() - pending.current.at < MAX_AGE_MS) {
      // A second change before the first was drawn: keep the first start points.
      for (const [key, rect] of overrides ?? []) pending.current.overrides.set(key, rect);
      if (after) pending.current.after.push(after);
      return;
    }
    pending.current = {
      before: root ? measure(root.querySelectorAll(SELECTOR), keyOf, rectOf) : new Map(),
      overrides: new Map(overrides ?? []),
      after: after ? [after] : [],
      at: performance.now(),
    };
  }, [rootRef]);

  useLayoutEffect(() => {
    const now = pending.current;
    if (!now) return;
    pending.current = null;
    const root = rootRef.current;
    if (root && performance.now() - now.at < MAX_AGE_MS) {
      const tiles: FlipRects = new Map();
      for (const [key, rect] of now.before) if (!key.startsWith("m:") && !now.overrides.has(key)) tiles.set(key, rect);
      play(tiles, root.querySelectorAll(SELECTOR), keyOf, {
        rectOf,
        fromOf: (key) => {
          const override = now.overrides.get(key);
          if (override) return override;
          const id = key.slice(2);
          // Into a folder: the small icon starts where the app's tile was. Out of one: the tile starts at its small icon.
          if (key.startsWith("m:")) return now.before.has(key) ? undefined : now.before.get(`a:${id}`);
          if (key.startsWith("a:")) return now.before.get(`m:${id}`);
          return undefined;
        },
      });
    }
    for (const done of now.after) done();
  });

  return capture;
}

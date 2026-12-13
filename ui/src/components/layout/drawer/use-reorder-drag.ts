"use client";

/**
 * Reordering the drawer by pointer in Edit: the pressed icon lifts onto its own layer and follows the pointer, its
 * place stays empty, and once the pointer rests over another place for a moment the others make room (FLIP). Let go
 * and the icon flies from where it was dropped into its place; Escape (or losing the pointer) puts the order back.
 * Mouse and pen drag at once; a finger holds first (moving early scrolls the drawer).
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import {
  animate, createPointerDrag, Dwell, DWELL, keyFromAttribute, liftLayer, moveItem, play, reorderIndex,
  type LiftLayer, type PointerDrag, type RectLike,
} from "@youeye/motion";
import type { Flip } from "@youeye/motion/react";

/** The icon of a tile or row: what FLIP measures and moves by. */
export function iconRect(el: Element): DOMRect {
  return (el.querySelector("[data-drawer-icon]") ?? el).getBoundingClientRect();
}

/** Where a tile sits in the grid's layout, without the transform of a FLIP still playing. */
function slotRect(tile: HTMLElement, grid: HTMLElement): RectLike {
  const box = grid.getBoundingClientRect();
  return { left: box.left + tile.offsetLeft, top: box.top + tile.offsetTop, width: tile.offsetWidth, height: tile.offsetHeight };
}

const LIFT_CLASS = "drop-shadow-[0_18px_22px_rgba(16,32,44,0.32)]";

interface Session {
  drag: PointerDrag;
  key: string;
  lift: LiftLayer | null;
  start: string[];
  order: string[];
  dwell: Dwell<number>;
}

export function useReorderDrag({ gridRef, scrollerRef, keys, enabled, flip, onPreview, onDrop }: {
  /** The grid; its tiles carry `data-drawer-item` and `data-flip-key`, in `keys` order. */
  gridRef: RefObject<HTMLElement | null>;
  scrollerRef: RefObject<HTMLElement | null>;
  keys: string[];
  enabled: boolean;
  flip: Flip;
  /** Show this order now (while dragging, or back to the start when cancelled). */
  onPreview: (keys: string[]) => void;
  /** The drag of `key` ended here; save when it differs from `start`. */
  onDrop: (keys: string[], start: string[], key: string) => void;
}) {
  const [dragKey, setDragKey] = useState<string | null>(null);
  const session = useRef<Session | null>(null);
  const dropped = useRef<{ key: string; rect: DOMRect; lift: LiftLayer } | null>(null);
  const keysRef = useRef(keys);
  const handlers = useRef({ onPreview, onDrop, flip });
  useLayoutEffect(() => {
    keysRef.current = keys;
    handlers.current = { onPreview, onDrop, flip };
  });

  const tileOf = useCallback((key: string) => {
    const grid = gridRef.current;
    return grid ? Array.from(grid.querySelectorAll<HTMLElement>("[data-drawer-item]")).find((el) => el.dataset.flipKey === key) ?? null : null;
  }, [gridRef]);

  /** The dropped icon flies from where it was let go into its place; then its lifted copy goes. */
  const land = useCallback(() => {
    const drop = dropped.current;
    if (!drop) return;
    dropped.current = null;
    const tile = tileOf(drop.key);
    if (tile) play(new Map([[drop.key, drop.rect]]), [tile], keyFromAttribute(), { name: "reflow", rectOf: iconRect });
    drop.lift.remove();
  }, [tileOf]);

  const onPointerDown = useCallback((event: ReactPointerEvent, key: string) => {
    if (!enabled || event.button !== 0) return;
    if (session.current && session.current.drag.state !== "ended") return; // one drag at a time
    land();
    const dwell = new Dwell<number>({
      delay: DWELL.reorder,
      onFire: (to) => {
        const s = session.current;
        if (!s) return;
        const from = s.order.indexOf(s.key);
        if (from < 0 || from === to) return;
        s.order = moveItem(s.order, from, to);
        handlers.current.flip.capture();
        handlers.current.onPreview(s.order);
      },
    });
    const s: Session = { drag: null as unknown as PointerDrag, key, lift: null, start: keysRef.current, order: keysRef.current, dwell };
    session.current = s;
    s.drag = createPointerDrag(event.nativeEvent, {
      scroller: () => scrollerRef.current,
      onHold: () => {
        animate(tileOf(key)?.querySelector("[data-drawer-icon]"), [{ transform: "scale(1)" }, { transform: "scale(1.08)" }, { transform: "scale(1)" }], "lift");
        navigator.vibrate?.(8);
      },
      onStart: (point) => {
        const icon = tileOf(key)?.querySelector<HTMLElement>("[data-drawer-icon]");
        if (icon) {
          s.lift = liftLayer(icon, { x: point.startX, y: point.startY, scale: 1.12, className: LIFT_CLASS });
          s.lift.move(point.x, point.y);
        }
        document.documentElement.style.cursor = "grabbing";
        setDragKey(key);
      },
      onMove: (point) => {
        s.lift?.move(point.x, point.y);
        const grid = gridRef.current;
        if (!grid) return;
        const tiles = Array.from(grid.querySelectorAll<HTMLElement>("[data-drawer-item]"));
        const from = s.order.indexOf(key);
        const to = reorderIndex(tiles.map((tile) => slotRect(tile, grid)), point, from, { reach: 1.3 });
        dwell.update(to === from ? null : to);
      },
      onEnd: (end) => {
        dwell.cancel();
        document.documentElement.style.cursor = "";
        if (end.cancelled && s.order.join() !== s.start.join()) {
          s.order = s.start;
          handlers.current.flip.capture();
          handlers.current.onPreview(s.start);
        }
        if (s.lift) {
          const drop = { key, rect: s.lift.rect(), lift: s.lift };
          dropped.current = drop;
          // Normally the render that shows the tile again lands it; a press and release too quick to render
          // anything changes no state, so land it on the next frame instead.
          requestAnimationFrame(() => { if (dropped.current === drop) land(); });
        }
        setDragKey(null);
        if (!end.cancelled) handlers.current.onDrop(s.order, s.start, key);
      },
    });
  }, [enabled, gridRef, land, scrollerRef, tileOf]);

  // Once the tile shows again (its place no longer empty), the dropped icon lands in it.
  useLayoutEffect(() => {
    if (!dragKey) land();
  }, [dragKey, land]);

  // Leaving Edit or closing the drawer ends a drag as cancelled.
  useEffect(() => {
    if (enabled) return;
    session.current?.drag.cancel();
  }, [enabled]);
  useEffect(() => () => {
    session.current?.drag.cancel();
    dropped.current?.lift.remove();
    document.documentElement.style.cursor = "";
  }, []);

  const isDragging = useCallback(() => session.current?.drag.state === "dragging", []);

  return { dragKey, onPointerDown, isDragging };
}

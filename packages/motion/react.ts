// @youeye/motion for React: FLIP around a state change, Reduce Motion as a hook, and a sheet that follows the finger.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { fade, finished } from "./animate";
import { measure, play, type FlipOptions, type FlipRects } from "./flip";
import { releaseVelocity, type PointerSample } from "./gesture";
import { prefersReducedMotion, subscribeReducedMotion } from "./reduced";
import { caughtDragStarts, listDragStarts, SHEET_SLOP, sheetCloses, sheetDim, sheetOffset } from "./sheet";
import { spring, type SpringHandle } from "./spring";

export interface UseFlipOptions extends FlipOptions {
  /** Which elements under the root move (default: every element with the key attribute). */
  selector?: string;
  /** The attribute that holds each element's stable key (default `data-flip-key`). */
  keyAttr?: string;
  /** A capture not followed by a commit within this long (ms) is dropped (default 1000). */
  maxAgeMs?: number;
}

export interface Flip {
  /** Measures every keyed element under the root; call it right before the state change. */
  capture(): void;
  /**
   * Plays what was captured now. Rarely needed: the hook plays it itself after this component commits. Call it from
   * a layout effect elsewhere when the change commits in a component that does not re-render this one.
   */
  play(): void;
}

/**
 * FLIP for React. Call `capture()` right before a state change (in the event handler, before `setState`); after
 * React commits, every keyed element under `rootRef` moves from where it was drawn to its new place, in this
 * component's layout effect (before the browser paints). So use the hook in the component that owns the state, or
 * one that re-renders with it.
 *
 * Give each moving element a stable key that does not depend on where it is (`data-flip-key={app.id}`), also when
 * it moves to another container under the same root (the grid, a folder's tile, an open folder).
 */
export function useFlip(rootRef: RefObject<Element | null>, options: UseFlipOptions = {}): Flip {
  const latest = useRef(options);
  const pending = useRef<{ rects: FlipRects; at: number } | null>(null);

  useLayoutEffect(() => { latest.current = options; });

  const capture = useCallback(() => {
    const root = rootRef.current;
    if (!root) return;
    const { selector, keyAttr = "data-flip-key", rectOf } = latest.current;
    pending.current = {
      rects: measure(root.querySelectorAll(selector ?? `[${keyAttr}]`), (el) => el.getAttribute(keyAttr), rectOf),
      at: performance.now(),
    };
  }, [rootRef]);

  const playNow = useCallback(() => {
    const snapshot = pending.current;
    pending.current = null;
    const root = rootRef.current;
    if (!snapshot || !root) return;
    const { selector, keyAttr = "data-flip-key", maxAgeMs = 1000, name, rectOf, fromOf } = latest.current;
    if (performance.now() - snapshot.at > maxAgeMs) return;
    play(snapshot.rects, root.querySelectorAll(selector ?? `[${keyAttr}]`), (el) => el.getAttribute(keyAttr), { name, rectOf, fromOf });
  }, [rootRef]);

  // After every commit of this component: play what was captured before it.
  useLayoutEffect(() => {
    if (pending.current) playNow();
  });

  return useMemo(() => ({ capture, play: playNow }), [capture, playNow]);
}

/** Whether motion is reduced (the system setting or `setReducedMotion`); false while rendering on the server. */
export function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(subscribeReducedMotion, prefersReducedMotion, () => false);
}

export interface SheetMotionOptions {
  /** Whether the sheet should be open. When it turns false the sheet slides away first, then `present` turns false. */
  open: boolean;
  /** Asks the owner to close the sheet (a drag let go past a third, or a flick); the owner then sets `open` false. */
  onClose: () => void;
  /** The sheet itself (it moves with `transform`). */
  panelRef: RefObject<HTMLElement | null>;
  /** The backdrop: its opacity follows the sheet's position. */
  backdropRef?: RefObject<HTMLElement | null>;
  /** The handle and title: a drag there always moves the sheet (pointer events; buttons in it keep their clicks). */
  grabRef: RefObject<HTMLElement | null>;
  /** The sheet's scrolling list: a touch drag down from its top moves the sheet. Leave out for a body that is a
   *  frame (it drags from its handle and title only). */
  listRef?: RefObject<HTMLElement | null>;
  /** Extra travel below the sheet (px) so it leaves the screen entirely (its gap to the bottom edge). Default 16. */
  gap?: number;
}

/**
 * A sheet from the bottom that follows the finger (`@youeye/motion` sheet rules): it rises with the sheet spring and
 * the backdrop's dimming follows its position; a drag down from its handle or title follows 1:1 (resisting upwards);
 * a touch drag from its list does the same while the list is at its top; let go past a third or with a flick and it
 * closes at the finger's speed, else it springs back; a new touch catches it mid-way. With Reduce Motion it fades.
 * A touch that something in the list takes first (it cancels the `touchmove`, as a held icon being moved does) never
 * moves the sheet.
 * Returns whether to render the sheet (true while it is open and while it slides away).
 */
export function useSheetMotion({ open, onClose, panelRef, backdropRef, grabRef, listRef, gap = 16 }: SheetMotionOptions): { present: boolean } {
  const [present, setPresent] = useState(open);
  const state = useRef<{ y: number; travel: number; anim: SpringHandle | null; closing: boolean; velocity: number }>(
    { y: 0, travel: 0, anim: null, closing: false, velocity: 0 },
  );
  /** The Reduce Motion close fades (they hold their end): cancelled when the sheet opens again during them. */
  const closeFades = useRef<(Animation | null)[]>([]);
  const onCloseRef = useRef(onClose);
  useLayoutEffect(() => { onCloseRef.current = onClose; });

  if (open && !present) setPresent(true);

  const paint = useCallback((y: number) => {
    const s = state.current;
    s.y = y;
    const panel = panelRef.current;
    if (panel) panel.style.transform = Math.abs(y) < 0.01 ? "" : `translateY(${y}px)`;
    const backdrop = backdropRef?.current;
    if (backdrop) backdrop.style.opacity = String(sheetDim(y, s.travel));
  }, [panelRef, backdropRef]);

  const measureTravel = useCallback(() => {
    const panel = panelRef.current;
    const s = state.current;
    if (panel) s.travel = panel.offsetHeight + gap;
    return s.travel;
  }, [panelRef, gap]);

  const stop = () => {
    const s = state.current;
    if (s.anim) { s.anim.stop(); s.anim = null; }
  };

  const springTo = useCallback((to: number, velocity: number, onDone?: () => void) => {
    const s = state.current;
    if (s.anim) s.anim.stop();
    s.anim = null;
    // With Reduce Motion the spring settles at once (calling onDone before it returns): nothing is left running.
    let settled = false;
    let handle: SpringHandle | null = null;
    handle = spring({
      from: s.y, to, velocity, name: "sheet", onUpdate: paint,
      onDone: () => { settled = true; if (handle && s.anim === handle) s.anim = null; onDone?.(); },
    });
    if (!settled) s.anim = handle;
  }, [paint]);

  // Opening: from below the screen to its resting place; with Reduce Motion a fade.
  useLayoutEffect(() => {
    if (!open || !present) return;
    const s = state.current;
    s.closing = false;
    s.velocity = 0;
    for (const a of closeFades.current) a?.cancel();
    closeFades.current = [];
    const travel = measureTravel();
    if (prefersReducedMotion()) {
      paint(0);
      fade(panelRef.current, 0, 1);
      fade(backdropRef?.current, 0, 1);
      return;
    }
    paint(s.anim ? s.y : travel);
    springTo(0, 0);
  }, [open, present, measureTravel, paint, springTo, panelRef, backdropRef]);

  // Closing (Close, Escape, the backdrop, a drag let go, or the owner): slide away from where it is, at the
  // finger's speed when a drag closed it, then stop rendering.
  useLayoutEffect(() => {
    if (open || !present) return;
    const s = state.current;
    if (s.closing) return;
    s.closing = true;
    const gone = () => { s.closing = false; s.velocity = 0; setPresent(false); };
    if (prefersReducedMotion()) {
      stop();
      const a = fade(panelRef.current, 1, 0, { fill: "forwards" });
      closeFades.current = [a, fade(backdropRef?.current, Number(backdropRef?.current?.style.opacity || 1), 0, { fill: "forwards" })];
      finished(a, () => { if (s.closing) gone(); });
      return;
    }
    // Measured again: the sheet may have grown since it opened (a list that loaded, a frame that sized itself).
    springTo(measureTravel(), s.velocity, gone);
  }, [open, present, measureTravel, springTo, panelRef, backdropRef]);

  useEffect(() => () => stop(), []);

  // Dragging by the handle or the title (pointer events: touch, pen and mouse).
  useEffect(() => {
    const grab = grabRef.current;
    if (!present || !grab) return;
    let drag: { id: number; startY: number; base: number; moved: boolean; samples: PointerSample[] } | null = null;
    // The handle is the sheet's: a touch on it never pans the page (which would cancel the drag).
    const touchAction = grab.style.touchAction;
    grab.style.touchAction = "none";
    const down = (e: PointerEvent) => {
      if (e.button !== 0 || state.current.closing || (e.target as Element).closest("button, a, input, select, textarea")) return;
      stop();
      measureTravel();
      drag = { id: e.pointerId, startY: e.clientY, base: state.current.y, moved: false, samples: [[performance.now(), e.clientX, e.clientY]] };
      try { grab.setPointerCapture(e.pointerId); } catch { /* gone already */ }
    };
    const move = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.id) return;
      // Closed meanwhile (Escape, or its owner): the close spring has it now.
      if (state.current.closing) { drag = null; return; }
      if (!drag.moved && Math.abs(e.clientY - drag.startY) <= SHEET_SLOP) return;
      drag.moved = true;
      drag.samples.push([performance.now(), e.clientX, e.clientY]);
      if (drag.samples.length > 16) drag.samples.shift();
      paint(sheetOffset(drag.base, e.clientY - drag.startY));
    };
    const up = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.id) return;
      const { samples, moved } = drag;
      drag = null;
      // A tap that caught it on its way: it goes on to its resting place.
      if (!moved) { resume(); return; }
      release(e.type === "pointercancel" ? 0 : releaseVelocity(samples).vy);
    };
    grab.addEventListener("pointerdown", down);
    grab.addEventListener("pointermove", move);
    grab.addEventListener("pointerup", up);
    grab.addEventListener("pointercancel", up);
    return () => {
      grab.style.touchAction = touchAction;
      grab.removeEventListener("pointerdown", down);
      grab.removeEventListener("pointermove", move);
      grab.removeEventListener("pointerup", up);
      grab.removeEventListener("pointercancel", up);
    };
    // release reads only refs
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [present, grabRef, paint]);

  // Dragging from the list (touch only: a list at its top, the finger moving down; else the list scrolls).
  useEffect(() => {
    const list = listRef?.current;
    if (!present || !list) return;
    let touch: {
      x: number; y: number; startScrollTop: number; base: number; caught: boolean; dragging: boolean | null; samples: PointerSample[];
    } | null = null;
    /** The touch is not the sheet's after all: a sheet it caught on its way goes on to its resting place. */
    const giveUp = () => {
      const was = touch;
      if (!was) return;
      was.dragging = false;
      if (was.caught) resume();
    };
    const start = (e: TouchEvent) => {
      if (e.touches.length !== 1 || state.current.closing) { touch = null; return; }
      const t = e.touches[0];
      // A sheet still moving is caught where it is: a move then carries it on from there, a tap lets it go on.
      const caught = state.current.anim !== null && Math.abs(state.current.y) > 1;
      if (caught) stop();
      measureTravel();
      touch = {
        x: t.clientX, y: t.clientY, startScrollTop: list.scrollTop, base: state.current.y, caught, dragging: null,
        samples: [[performance.now(), t.clientX, t.clientY]],
      };
    };
    const move = (e: TouchEvent) => {
      if (!touch || e.touches.length !== 1) return;
      // Closed meanwhile (Escape, or its owner): the close spring has it now.
      if (state.current.closing) { touch = null; return; }
      const t = e.touches[0];
      // Something in the list has taken this touch (it cancelled the move first: an icon held to be moved): it is
      // never the sheet's, and a sheet it was moving goes back.
      if (e.defaultPrevented) {
        if (touch.dragging) { touch.dragging = false; springTo(0, 0); } else if (touch.dragging === null) giveUp();
        return;
      }
      if (touch.dragging === null) {
        const dx = t.clientX - touch.x;
        const dy = t.clientY - touch.y;
        const decided = touch.caught
          ? caughtDragStarts({ dx, dy })
          : listDragStarts({ startScrollTop: touch.startScrollTop, scrollTop: list.scrollTop, dx, dy });
        if (decided === null) return;
        if (!decided) { giveUp(); return; }
        touch.dragging = true;
        // Measured from where the drag is told apart, so the sheet does not jump by the slop.
        touch.y = t.clientY;
        touch.base = state.current.y;
      }
      if (!touch.dragging) return;
      if (e.cancelable) e.preventDefault();
      touch.samples.push([performance.now(), t.clientX, t.clientY]);
      if (touch.samples.length > 16) touch.samples.shift();
      paint(sheetOffset(touch.base, t.clientY - touch.y));
    };
    const end = (e: TouchEvent) => {
      const was = touch;
      touch = null;
      if (!was || state.current.closing) return;
      if (was.dragging) release(e.type === "touchcancel" ? 0 : releaseVelocity(was.samples).vy);
      else if (was.dragging === null && was.caught) resume();
    };
    list.addEventListener("touchstart", start, { passive: true });
    list.addEventListener("touchmove", move, { passive: false });
    list.addEventListener("touchend", end);
    list.addEventListener("touchcancel", end);
    return () => {
      list.removeEventListener("touchstart", start);
      list.removeEventListener("touchmove", move);
      list.removeEventListener("touchend", end);
      list.removeEventListener("touchcancel", end);
    };
    // release reads only refs
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [present, listRef, paint]);

  /** A sheet caught on its way and let go without a drag goes on to its resting place. */
  function resume() {
    if (!state.current.closing) springTo(0, 0);
  }

  /** Let go of a drag: close at the finger's speed, or spring back. */
  function release(velocity: number) {
    const s = state.current;
    if (s.closing) return;
    const travel = measureTravel();
    if (sheetCloses({ offset: s.y, travel, velocity })) {
      s.velocity = Math.max(0, velocity);
      onCloseRef.current();
      return;
    }
    springTo(0, velocity);
  }

  return { present: present || open };
}

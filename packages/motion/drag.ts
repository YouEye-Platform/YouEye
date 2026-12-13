// A pointer drag that works the same with a mouse, a pen and a finger, without the browser's drag and drop (which
// cannot be animated). Mouse and pen: press and move. Touch: hold, then move (moving early lets the page scroll).
// While dragging it reports the pointer, keeps the samples for the release velocity, scrolls a container when the
// pointer is near its top or bottom edge, and ends on release, cancel or Escape. The caller decides what moves
// where (slots.ts) and animates through FLIP (flip.ts); `liftLayer` draws the lifted item on its own layer.

import { animate } from "./animate";
import type { PointerSample } from "./gesture";
import { releaseVelocity } from "./gesture";

export interface DragPoint {
  /** The pointer now (viewport px). */
  x: number;
  y: number;
  /** Where the press started. */
  startX: number;
  startY: number;
  pointerType: string;
  /** Recent pointer samples, for `releaseVelocity`. */
  samples: readonly PointerSample[];
}

export interface DragEnd extends DragPoint {
  /** True when the drag ended by Escape, pointercancel or `cancel()`: put things back. */
  cancelled: boolean;
  /** The release velocity in px/s (0 when cancelled). */
  velocity: { vx: number; vy: number };
}

export interface PointerDragOptions {
  /** Mouse and pen: how far (px) the pointer moves before the drag starts (default 4). */
  slop?: number;
  /** Touch: how long (ms) the finger holds before it can drag (default 350). */
  holdMs?: number;
  /** Touch: moving further than this (px) before the hold ends gives the press back to the page (default 8). */
  holdSlop?: number;
  /** The container to scroll when the pointer is near its top or bottom edge. */
  scroller?: HTMLElement | null | (() => HTMLElement | null);
  /** How near the edge (px) auto-scroll starts (default 48). */
  edge?: number;
  /** Auto-scroll speed at the very edge, px per second (default 900). */
  scrollSpeed?: number;
  /** Touch: the hold has been reached (the finger has not moved yet). A good moment for a little lift. */
  onHold?: (point: DragPoint) => void;
  /** The drag has started. */
  onStart?: (point: DragPoint) => void;
  /** The pointer moved, or the container scrolled under it. */
  onMove?: (point: DragPoint) => void;
  /** The drag is over; `cancelled` says whether to put things back. Called only for a drag that started. */
  onEnd?: (end: DragEnd) => void;
  /** The press ended without a drag (`held`: after a touch hold, e.g. to undo what `onHold` showed). */
  onPressEnd?: (info: { held: boolean }) => void;
}

export interface PointerDrag {
  /** Ends the drag (or the wait for it) as cancelled. */
  cancel(): void;
  /** "pending" until it starts, "dragging", then "ended". */
  readonly state: "pending" | "dragging" | "ended";
}

const SAMPLE_KEEP_MS = 200;

/**
 * Starts watching a press that may become a drag. Call it from a `pointerdown` handler with that event (primary
 * button only); it listens on the window until the press ends. Give touch items `touch-action: pan-y` (or the
 * page's scrolling direction), so the page can still scroll when the finger moves before the hold. One drag at a
 * time: ignore a second pointerdown while the first controller's `state` is not "ended".
 */
export function createPointerDrag(down: PointerEvent, options: PointerDragOptions = {}): PointerDrag {
  const { slop = 4, holdMs = 350, holdSlop = 8, edge = 48, scrollSpeed = 900 } = options;
  const touch = down.pointerType === "touch";
  const pointerId = down.pointerId;
  let state: PointerDrag["state"] = "pending";
  if (down.button !== 0) return { cancel() {}, get state() { return "ended" as const; } }; // only the primary button drags
  let held = false;
  let x = down.clientX, y = down.clientY;
  const samples: PointerSample[] = [[performance.now(), x, y]];
  let holdTimer: ReturnType<typeof setTimeout> | null = null;
  let frame = 0, lastFrame = 0;

  const point = (): DragPoint => ({ x, y, startX: down.clientX, startY: down.clientY, pointerType: down.pointerType, samples: [...samples] });

  const scroller = () => (typeof options.scroller === "function" ? options.scroller() : options.scroller) ?? null;

  function record(event: PointerEvent) {
    const now = performance.now();
    const events = typeof event.getCoalescedEvents === "function" ? event.getCoalescedEvents() : [];
    for (const each of events.length ? events : [event]) {
      // Event times share performance.now()'s clock in current browsers; anything else counts as now.
      const at = Math.abs(each.timeStamp - now) < 1000 ? Math.min(each.timeStamp, now) : now;
      samples.push([at, each.clientX, each.clientY]);
    }
    x = event.clientX; y = event.clientY;
    while (samples.length > 2 && now - samples[0][0] > SAMPLE_KEEP_MS) samples.shift();
  }

  function start() {
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
    state = "dragging";
    getSelection()?.removeAllRanges();
    try { document.documentElement.setPointerCapture(pointerId); } catch { /* the pointer is already gone */ }
    options.onStart?.(point());
    lastFrame = performance.now();
    frame = requestAnimationFrame(autoScroll);
  }

  // Scrolls the container while the pointer stays near its edge; faster the nearer (and past) the edge it is.
  function autoScroll(now: number) {
    if (state !== "dragging") return;
    const dt = Math.min(0.05, Math.max(0, (now - lastFrame) / 1000));
    lastFrame = now;
    const box = scroller();
    if (box) {
      const rect = box.getBoundingClientRect();
      const depth = y < rect.top + edge ? -(rect.top + edge - y) : y > rect.bottom - edge ? y - (rect.bottom - edge) : 0;
      if (depth) {
        const before = box.scrollTop;
        box.scrollTop += Math.sign(depth) * Math.min(1, Math.abs(depth) / edge) * scrollSpeed * dt;
        if (box.scrollTop !== before) options.onMove?.(point());
      }
    }
    frame = requestAnimationFrame(autoScroll);
  }

  function onPointerMove(event: PointerEvent) {
    if (event.pointerId !== pointerId) return;
    record(event);
    const moved = Math.hypot(x - down.clientX, y - down.clientY);
    if (state === "pending") {
      if (touch) {
        if (!held) { if (moved > holdSlop) finish(false, true); return; }
        if (moved > slop) start();
      } else if (moved > slop) {
        start();
      }
      return;
    }
    if (state === "dragging") options.onMove?.(point());
  }

  function onPointerUp(event: PointerEvent) {
    if (event.pointerId !== pointerId) return;
    record(event);
    finish(false);
  }
  function onPointerCancel(event: PointerEvent) {
    if (event.pointerId === pointerId) finish(true);
  }
  function onKeyDown(event: KeyboardEvent) {
    if (event.key !== "Escape" || state !== "dragging") return;
    event.preventDefault();
    event.stopPropagation(); // the Escape ends the drag, not the sheet the drag is in
    finish(true);
  }
  // A finger that has held stops the page from scrolling; before that the page scrolls as usual.
  function onTouchMove(event: TouchEvent) {
    if (held || state === "dragging") event.preventDefault();
  }
  // A long press would open the browser's own menu on a phone.
  function onContextMenu(event: Event) {
    if (touch || state === "dragging") event.preventDefault();
  }
  // The browser's own drag (of a link, an image or selected text) would cancel the pointer; text is not selected.
  function onNativeDrag(event: Event) {
    event.preventDefault();
  }
  // Leaving the window (another app came to the front) ends a drag as cancelled.
  function onBlur() {
    finish(true);
  }

  function finish(cancelled: boolean, quiet = false) {
    if (state === "ended") return;
    const wasDragging = state === "dragging";
    state = "ended";
    if (holdTimer) clearTimeout(holdTimer);
    cancelAnimationFrame(frame);
    removeEventListener("pointermove", onPointerMove, true);
    removeEventListener("pointerup", onPointerUp, true);
    removeEventListener("pointercancel", onPointerCancel, true);
    removeEventListener("keydown", onKeyDown, true);
    removeEventListener("touchmove", onTouchMove, { capture: true } as EventListenerOptions);
    removeEventListener("contextmenu", onContextMenu, true);
    removeEventListener("blur", onBlur);
    removeEventListener("dragstart", onNativeDrag, true);
    removeEventListener("selectstart", onNativeDrag, true);
    try { document.documentElement.releasePointerCapture(pointerId); } catch { /* not captured */ }
    // The click that follows a drag (or a touch hold) must not open the item.
    if (!quiet && (wasDragging || held)) suppressNextClick();
    if (wasDragging) {
      options.onEnd?.({ ...point(), cancelled, velocity: cancelled ? { vx: 0, vy: 0 } : releaseVelocity(samples) });
    } else {
      options.onPressEnd?.({ held });
    }
  }

  addEventListener("pointermove", onPointerMove, true);
  addEventListener("pointerup", onPointerUp, true);
  addEventListener("pointercancel", onPointerCancel, true);
  addEventListener("keydown", onKeyDown, true);
  addEventListener("touchmove", onTouchMove, { capture: true, passive: false });
  addEventListener("contextmenu", onContextMenu, true);
  addEventListener("blur", onBlur);
  addEventListener("dragstart", onNativeDrag, true);
  addEventListener("selectstart", onNativeDrag, true);
  if (touch) {
    holdTimer = setTimeout(() => {
      holdTimer = null;
      if (state !== "pending") return;
      held = true;
      options.onHold?.(point());
    }, holdMs);
  }

  return {
    cancel: () => finish(true),
    get state() { return state; },
  };
}

/** Swallows the next click (within 400 ms), so letting go of a dragged item does not also open it. */
export function suppressNextClick(): void {
  const swallow = (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    done();
  };
  const timer = setTimeout(() => done(), 400);
  function done() {
    clearTimeout(timer);
    removeEventListener("click", swallow, true);
  }
  addEventListener("click", swallow, true);
}

export interface LiftLayerOptions {
  /** The pointer, so the copy keeps the same grip as the press (default: the middle of the item). */
  x?: number;
  y?: number;
  /** How much bigger the lifted copy is drawn (default 1.08; none with Reduce Motion). */
  scale?: number;
  /** A class for the layer, to style the lifted copy (a shadow, for example). */
  className?: string;
  /** Builds the copy (default: a deep clone of the element without ids). */
  render?: (el: HTMLElement) => HTMLElement;
}

export interface LiftLayer {
  /** The layer element (fixed, on top, not hit by the pointer). */
  readonly element: HTMLElement;
  /** Follows the pointer (keeps the grip). */
  move(x: number, y: number): void;
  /** Where the copy is drawn now: where a dropped item flies from (FLIP `fromOf`). */
  rect(): DOMRect;
  /** Removes the layer. */
  remove(): void;
}

/**
 * Draws a copy of `el` on its own fixed layer at the same place, to follow the pointer while the real item keeps
 * its slot (shown as an empty place by the caller). Only transform animates: the copy moves by translate.
 */
export function liftLayer(el: HTMLElement, options: LiftLayerOptions = {}): LiftLayer {
  const from = el.getBoundingClientRect();
  const gripX = (options.x ?? from.left + from.width / 2) - from.left;
  const gripY = (options.y ?? from.top + from.height / 2) - from.top;
  const layer = document.createElement("div");
  layer.setAttribute("aria-hidden", "true");
  if (options.className) layer.className = options.className;
  Object.assign(layer.style, {
    position: "fixed", left: "0px", top: "0px", margin: "0", width: `${from.width}px`, height: `${from.height}px`,
    zIndex: "2147483000", pointerEvents: "none", transform: `translate(${from.left}px, ${from.top}px)`,
    willChange: "transform", boxSizing: "border-box",
  });
  const copy = options.render ? options.render(el) : defaultCopy(el);
  copy.style.margin = "0";
  copy.style.width = "100%";
  copy.style.height = "100%";
  layer.appendChild(copy);
  document.body.appendChild(layer);
  const scale = options.scale ?? 1.08;
  if (scale !== 1) {
    animate(copy, [{ transform: "scale(1)" }, { transform: `scale(${scale})` }], "lift", { fill: "forwards" });
  }
  return {
    element: layer,
    move(x, y) { layer.style.transform = `translate(${x - gripX}px, ${y - gripY}px)`; },
    rect: () => copy.getBoundingClientRect(),
    remove: () => layer.remove(),
  };
}

function defaultCopy(el: HTMLElement): HTMLElement {
  const copy = el.cloneNode(true) as HTMLElement;
  copy.removeAttribute("id");
  for (const child of copy.querySelectorAll("[id]")) child.removeAttribute("id");
  copy.removeAttribute("data-flip-key"); // the copy is not one of the items FLIP moves
  for (const child of copy.querySelectorAll("[data-flip-key]")) child.removeAttribute("data-flip-key");
  return copy;
}

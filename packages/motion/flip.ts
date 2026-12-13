// FLIP: measure every item by a stable key, change the page, then move each item from where it was drawn into its
// new place. getBoundingClientRect includes transforms, so an item caught mid-animation starts from where it is
// drawn at that moment, and the motion stays continuous however often it is interrupted.
// An item may change container (the grid, a folder's tile, an open folder) as long as its key stays the same.
// Items should not carry a transform of their own: the FLIP animation replaces it while it runs.

import { animate } from "./animate";
import { prefersReducedMotion } from "./reduced";
import type { SpringName } from "./springs";

export type FlipRects = Map<string, DOMRect>;
type KeyOf = (el: Element) => string | null | undefined;
type RectOf = (el: Element) => DOMRect;

const ownRect: RectOf = (el) => el.getBoundingClientRect();

export interface FlipOptions {
  /** The spring the items move with (default `reflow`). */
  name?: SpringName;
  /**
   * The part of an item to measure and match, e.g. its icon (default: the whole item). Use the same function for
   * `measure()`. The item is scaled about the top-left of that part.
   */
  rectOf?: RectOf;
  /**
   * Where an item starts when its key was not measured: e.g. a new folder starts from the tile it replaced, or a
   * dropped item from where the dragged copy was let go. Return undefined to leave the item where it is.
   */
  fromOf?: (key: string, el: Element) => DOMRect | undefined;
}

/** Where each keyed element is drawn now (elements without a key are left out). */
export function measure(elements: Iterable<Element>, keyOf: KeyOf, rectOf: RectOf = ownRect): FlipRects {
  const rects: FlipRects = new Map();
  for (const el of elements) {
    const key = keyOf(el);
    if (key != null && key !== "") rects.set(key, rectOf(el));
  }
  return rects;
}

const MOVING = ["transform", "translate", "scale", "rotate"];
/** Cancels what moves `el` now (its earlier FLIP, a lift), so it can be measured where the layout puts it. */
function cancelMoves(el: Element) {
  if (typeof el.getAnimations !== "function") return;
  for (const running of el.getAnimations()) {
    const effect = running.effect as KeyframeEffect | null;
    const frames = typeof effect?.getKeyframes === "function" ? effect.getKeyframes() : [];
    if (frames.some((frame) => MOVING.some((property) => frame[property] != null))) running.cancel();
  }
}

/** The element's transform origin in px from its top-left (as the browser resolves it). */
function originOf(el: Element): [number, number] {
  const [x, y] = getComputedStyle(el).transformOrigin.split(" ").map((part) => parseFloat(part));
  return [Number.isFinite(x) ? x : 0, Number.isFinite(y) ? y : 0];
}

/** A box on the screen (viewport px): a DOMRect, or any object with these four. */
export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** A FLIP offset: translate by (tx, ty) px, then scale by (sx, sy) about the element's transform origin. */
export interface FlipOffset {
  tx: number;
  ty: number;
  sx: number;
  sy: number;
}

/** No offset: the element is drawn where the layout puts it. */
export const NO_OFFSET: FlipOffset = Object.freeze({ tx: 0, ty: 0, sx: 1, sy: 1 });

/**
 * The offset that draws a box laid out at `to` exactly over `from` (a new size is drawn as a scale from the old
 * box, so nothing lays out again while it moves). `origin` is the element's transform origin on the screen. A point
 * p is drawn at origin + t + s·(p − origin), so t is chosen to put `to`'s top-left on `from`'s. Null when the two
 * boxes are the same to half a pixel and 1 % of size (nothing to move).
 */
export function flipOffset(from: Box, to: Box, origin: { x: number; y: number }): FlipOffset | null {
  if (!to.width || !to.height) return null;
  const sx = from.width / to.width, sy = from.height / to.height;
  if (Math.abs(from.left - to.left) < 0.5 && Math.abs(from.top - to.top) < 0.5
    && Math.abs(sx - 1) < 0.01 && Math.abs(sy - 1) < 0.01) return null;
  return {
    tx: from.left - origin.x - sx * (to.left - origin.x),
    ty: from.top - origin.y - sy * (to.top - origin.y),
    sx,
    sy,
  };
}

/** Where a box laid out at `box` is drawn under `offset` (about `origin`): what getBoundingClientRect reports. */
export function drawnBox(box: Box, offset: FlipOffset, origin: { x: number; y: number }): Box {
  return {
    left: origin.x + offset.tx + offset.sx * (box.left - origin.x),
    top: origin.y + offset.ty + offset.sy * (box.top - origin.y),
    width: box.width * offset.sx,
    height: box.height * offset.sy,
  };
}

/**
 * The offset part-way through a FLIP: `progress` 0 is the start (`offset`), 1 the end (no offset). This is how a
 * browser interpolates `translate() scale()` to `none`, so a tile caught mid-flight is drawn at
 * `drawnBox(box, offsetAt(offset, progress), origin)`, and the next FLIP starts from exactly there.
 */
export function offsetAt(offset: FlipOffset, progress: number): FlipOffset {
  const rest = 1 - progress;
  return { tx: offset.tx * rest, ty: offset.ty * rest, sx: 1 + (offset.sx - 1) * rest, sy: 1 + (offset.sy - 1) * rest };
}

/** The offset as a CSS transform. */
export function offsetTransform({ tx, ty, sx, sy }: FlipOffset): string {
  return `translate(${tx}px, ${ty}px) scale(${sx}, ${sy})`;
}

/**
 * Moves every keyed element from its rect in `before` to where it is now (translate and scale, as one spring).
 * Call it after the page changed (in React: in a layout effect, before the browser paints). Returns the animations.
 * Sub-pixel moves are skipped; with Reduce Motion nothing moves.
 */
export function play(
  before: FlipRects,
  elements: Iterable<Element>,
  keyOf: KeyOf,
  { name = "reflow", rectOf = ownRect, fromOf }: FlipOptions = {},
): Animation[] {
  if (prefersReducedMotion()) return [];
  const moves: Array<{ el: Element; from: DOMRect }> = [];
  for (const el of elements) {
    const key = keyOf(el);
    if (key == null || key === "") continue;
    const from = before.get(key) ?? fromOf?.(key, el);
    if (from) moves.push({ el, from });
  }
  // Cancel first, then measure: a cancelled transform no longer shifts the rects of the others.
  for (const { el } of moves) cancelMoves(el);
  const animations: Animation[] = [];
  for (const { el, from } of moves) {
    const to = rectOf(el);
    if (!to.width || !to.height) continue; // not laid out (hidden)
    // The measured part's top-left (to) is drawn at from's top-left, whatever the element's transform origin is.
    const box = el.getBoundingClientRect();
    const [ox, oy] = originOf(el);
    const offset = flipOffset(from, to, { x: box.left + ox, y: box.top + oy });
    if (!offset) continue;
    const animation = animate(el, [{ transform: offsetTransform(offset) }, { transform: "none" }], name);
    if (animation) animations.push(animation);
  }
  return animations;
}

/**
 * The whole FLIP in one call for code that changes the DOM itself: measure `elements()`, run `change()`, play.
 * (React code uses `useFlip` from `@youeye/motion/react` instead.)
 */
export function flip(
  elements: () => Iterable<Element>,
  change: () => void,
  keyOf: KeyOf,
  options: FlipOptions = {},
): Animation[] {
  const before = measure(elements(), keyOf, options.rectOf);
  change();
  return play(before, elements(), keyOf, options);
}

/** The key of an element from a data attribute (default `data-flip-key`). */
export function keyFromAttribute(attribute = "data-flip-key"): KeyOf {
  return (el) => el.getAttribute(attribute);
}

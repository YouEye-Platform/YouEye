// How fast a drag was going when it was let go, and whether it goes on (to the next page, closed) or springs back.

/** A pointer sample: [time in ms (performance.now()), x, y]. */
export type PointerSample = readonly [number, number, number];

/** Only moves this recent count towards the release velocity. */
export const VELOCITY_WINDOW_MS = 90;
/** A pointer that rested this long before it was let go has no release velocity. */
export const VELOCITY_REST_MS = 80;

/**
 * The release velocity in px/s, from the samples of the last 90 ms. 0 when the pointer rested 80 ms or more before
 * `now`, or when there are too few samples.
 */
export function releaseVelocity(
  samples: readonly PointerSample[] | null | undefined,
  now: number = performance.now(),
): { vx: number; vy: number } {
  if (!samples || samples.length < 2) return { vx: 0, vy: 0 };
  const last = samples[samples.length - 1];
  if (now - last[0] > VELOCITY_REST_MS) return { vx: 0, vy: 0 };
  let i = samples.length - 1;
  while (i > 0 && last[0] - samples[i - 1][0] <= VELOCITY_WINDOW_MS) i--;
  const first = samples[i];
  if (first === last) return { vx: 0, vy: 0 };
  const seconds = Math.max(0.016, (last[0] - first[0]) / 1000);
  return { vx: (last[1] - first[1]) / seconds, vy: (last[2] - first[2]) / seconds };
}

export interface SettleInput {
  /** How far it was dragged, signed (px). */
  offset: number;
  /** The distance that counts as all the way (px), e.g. the sheet's height or the page's width. */
  size: number;
  /** The release velocity along the same axis (px/s). */
  velocity: number;
  /** Past this share of `size` it goes on (default a third). */
  past?: number;
  /** A flick faster than this (px/s) goes on in its direction, however short (default 500). */
  flick?: number;
}

/**
 * Go or stay: 1 or -1 (the direction it goes on in) when dragged past a share of the size or flicked, else 0 (it
 * springs back). A flick decides the direction, even against the offset.
 */
export function settle({ offset, size, velocity, past = 1 / 3, flick = 500 }: SettleInput): -1 | 0 | 1 {
  if (Math.abs(velocity) > flick) return velocity > 0 ? 1 : -1;
  if (Math.abs(offset) > size * past) return offset > 0 ? 1 : -1;
  return 0;
}

/** The strip along a screen's left side (px) where a swipe back starts. */
export const EDGE_SWIPE_ZONE = 20;
/** A swipe back goes back past this share of the screen's width… */
export const EDGE_SWIPE_PAST = 1 / 2;
/** …or on a flick faster than this (px/s). */
export const EDGE_SWIPE_FLICK = 500;

/** Whether a press at `x` (px from the screen's left side) may start a swipe back. */
export function startsEdgeSwipe(x: number, zone: number = EDGE_SWIPE_ZONE): boolean {
  return Number.isFinite(x) && x >= 0 && x <= zone;
}

/**
 * The swipe back's release: true goes back (dragged past half the width, or flicked to the right faster than
 * 500 px/s), false slides the screen back in. A flick to the left keeps the screen, however far it was dragged.
 */
export function edgeSwipeGoesBack({ offset, width, velocity }: { offset: number; width: number; velocity: number }): boolean {
  return settle({ offset, size: width, velocity, past: EDGE_SWIPE_PAST, flick: EDGE_SWIPE_FLICK }) === 1;
}

/**
 * Where the page dots' marker stands (px from the first dot) for a pager scrolled to `scrollLeft`: it follows the
 * scroll as it moves, one `step` (a dot and its gap) per page, and never goes past the first or the last dot.
 */
export function markerOffset(scrollLeft: number, pageWidth: number, pages: number, step: number): number {
  if (!(pageWidth > 0) || !(pages > 1) || !Number.isFinite(scrollLeft)) return 0;
  const at = Math.min(pages - 1, Math.max(0, scrollLeft / pageWidth));
  return at * step;
}

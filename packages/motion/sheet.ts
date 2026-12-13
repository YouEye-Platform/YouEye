// A sheet from the bottom that follows the finger: the rules, as pure functions (the React hook in react.ts uses
// them). A drag down from the handle or the title follows 1:1 with resistance upwards; a drag from the sheet's list
// does the same only while the list is at its top; letting go past a third of the way or with a flick closes it at
// the finger's speed, otherwise it springs back.

import { settle } from "./gesture";

/** A finger has to move this far (px) before a drag from the list is told apart from a scroll or a tap. */
export const SHEET_SLOP = 6;
/** Past this share of the sheet's travel, letting go closes it. */
export const SHEET_CLOSE_PAST = 1 / 3;
/** A flick down faster than this (px/s) closes it, however short. */
export const SHEET_FLICK = 500;

/**
 * Where the sheet stands (px below its resting place) for a drag `dy` from where it stood (`base`) when the finger
 * went down: down follows the finger 1:1, above its resting place it resists more the further it goes.
 */
export function sheetOffset(base: number, dy: number): number {
  const y = base + dy;
  return y >= 0 ? y : -Math.pow(-y, 0.7);
}

/** How dark the backdrop is (1 = as dark as it gets) with the sheet `y` px down a travel of `travel` px. */
export function sheetDim(y: number, travel: number): number {
  if (!(travel > 0)) return 1;
  return Math.min(1, Math.max(0, 1 - y / travel));
}

export interface ListDragInput {
  /** The list's scroll offset when the finger went down. */
  startScrollTop: number;
  /** Its scroll offset now. */
  scrollTop: number;
  /** How far the finger moved since it went down (px; down and right are positive). */
  dx: number;
  dy: number;
  slop?: number;
}

/**
 * Whether a touch on the sheet's list drags the sheet: true (it does), false (it is the list's: a scroll or a
 * sideways move; decided for the rest of this touch), or null (not moved far enough to tell). Only a list that was
 * at its top when the finger went down, and still is, and a finger moving down, drag the sheet: a list scrolled
 * down never does.
 */
export function listDragStarts({ startScrollTop, scrollTop, dx, dy, slop = SHEET_SLOP }: ListDragInput): boolean | null {
  if (startScrollTop > 0 || scrollTop > 0) return false;
  if (Math.abs(dx) <= slop && Math.abs(dy) <= slop) return null;
  if (Math.abs(dx) > Math.abs(dy)) return false;
  return dy > 0;
}

/**
 * Whether a touch that caught the sheet on its way (still rising or springing back) drags it: true once the finger
 * moves up or down past the slop, false when it moves sideways (the sheet then goes on), null before that. Unlike a
 * drag from the list, it does not matter where the list is scrolled: the sheet is what was caught.
 */
export function caughtDragStarts({ dx, dy, slop = SHEET_SLOP }: { dx: number; dy: number; slop?: number }): boolean | null {
  if (Math.abs(dx) <= slop && Math.abs(dy) <= slop) return null;
  return Math.abs(dy) >= Math.abs(dx);
}

/**
 * Let go of a dragged sheet: true closes it (dragged down past a third of its travel, or flicked down faster than
 * 500 px/s), false springs it back. A flick up keeps it open, however far down it was.
 */
export function sheetCloses({ offset, travel, velocity }: { offset: number; travel: number; velocity: number }): boolean {
  return settle({ offset, size: travel, velocity, past: SHEET_CLOSE_PAST, flick: SHEET_FLICK }) === 1;
}

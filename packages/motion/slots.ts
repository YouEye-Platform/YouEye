// Where a dragged item goes: the slot it takes in a grid, whether it is over the middle of a target (to form a
// folder or drop into one), and dwell timers (act only once the pointer has stayed on a target for a moment).
// Pure maths on rects and points: no DOM.

export interface Point { x: number; y: number }
export interface RectLike { left: number; top: number; width: number; height: number }

/** How long the pointer stays on a target before something happens (ms). */
export const DWELL = {
  /** The others make room. */
  reorder: 140,
  /** A folder forms under the dragged app. */
  folder: 450,
  /** A folder held over springs open. */
  springOpen: 700,
} as const;

interface Row { top: number; bottom: number; items: number[] }

/** Groups rects in reading order into rows (a rect whose middle is below the current row starts a new one). */
function rowsOf(rects: readonly RectLike[]): Row[] {
  const rows: Row[] = [];
  rects.forEach((rect, index) => {
    const row = rows[rows.length - 1];
    const middle = rect.top + rect.height / 2;
    if (row && middle < row.bottom) {
      row.items.push(index);
      row.top = Math.min(row.top, rect.top);
      row.bottom = Math.max(row.bottom, rect.top + rect.height);
    } else {
      rows.push({ top: rect.top, bottom: rect.top + rect.height, items: [index] });
    }
  });
  return rows;
}

export interface ReorderOptions {
  /** Right-to-left layout: "after" an item is to its left. */
  rtl?: boolean;
  /** Only reorder when the pointer is within this many item widths of the nearest item's middle (default: any). */
  reach?: number;
}

/**
 * The index the dragged item should take, for `rects` = the items in order as drawn (a multi-row grid is fine).
 * `from` is the dragged item's own index in that list (its empty place counts as an item); the answer is its index
 * after the move, `from` when it should stay. When the dragged item is not in the list (it comes from a folder or
 * another grid), leave `from` out: the answer is where to insert it (0 … rects.length).
 */
export function reorderIndex(rects: readonly RectLike[], point: Point, from = -1, { rtl = false, reach = Infinity }: ReorderOptions = {}): number {
  if (!rects.length) return from >= 0 ? from : 0;
  const rows = rowsOf(rects);
  // The row under the pointer, else the nearest one.
  let row = rows[0], rowDistance = Infinity;
  for (const candidate of rows) {
    const distance = point.y < candidate.top ? candidate.top - point.y : point.y > candidate.bottom ? point.y - candidate.bottom : 0;
    if (distance < rowDistance) { row = candidate; rowDistance = distance; }
  }
  // The item in that row nearest across.
  let nearest = row.items[0], across = Infinity;
  for (const index of row.items) {
    const rect = rects[index];
    const distance = Math.abs(point.x - (rect.left + rect.width / 2));
    if (distance < across) { nearest = index; across = distance; }
  }
  const rect = rects[nearest];
  const centreX = rect.left + rect.width / 2, centreY = rect.top + rect.height / 2;
  if (Number.isFinite(reach) && Math.hypot(point.x - centreX, point.y - centreY) > rect.width * reach) {
    return from >= 0 ? from : rects.length;
  }
  const after = rtl ? point.x < centreX : point.x > centreX;
  const insert = after ? nearest + 1 : nearest;
  if (from < 0) return insert;
  return insert > from ? insert - 1 : insert;
}

/** Moves one item of a list to a new index (a copy; the list is left as it was). */
export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  const copy = [...list];
  if (from < 0 || from >= copy.length) return copy;
  const [item] = copy.splice(from, 1);
  copy.splice(Math.max(0, Math.min(to, copy.length)), 0, item);
  return copy;
}

/**
 * Whether the pointer is over the middle of a target: inside the centred box of `ratio` × its width and height
 * (default 0.6). Pass the target's icon rect, not the whole tile with its name.
 */
export function centreZone(rect: RectLike, point: Point, ratio = 0.6): boolean {
  const centreX = rect.left + rect.width / 2, centreY = rect.top + rect.height / 2;
  return Math.abs(point.x - centreX) <= (rect.width * ratio) / 2 && Math.abs(point.y - centreY) <= (rect.height * ratio) / 2;
}

/** The index of the rect whose middle is nearest the point, and how far that is (-1 and Infinity for none). */
export function nearestRect(rects: readonly RectLike[], point: Point): { index: number; distance: number } {
  let index = -1, distance = Infinity;
  rects.forEach((rect, i) => {
    const d = Math.hypot(point.x - (rect.left + rect.width / 2), point.y - (rect.top + rect.height / 2));
    if (d < distance) { index = i; distance = d; }
  });
  return { index, distance };
}

type TimerId = ReturnType<typeof setTimeout>;
export interface DwellOptions<T> {
  /** Milliseconds on the same target before `onFire`. */
  delay: number;
  onFire: (target: T) => void;
  /** Timers, replaceable in tests. */
  setTimer?: (fn: () => void, ms: number) => TimerId;
  clearTimer?: (id: TimerId) => void;
}

/**
 * A dwell timer: call `update(target)` on every pointer move with what the pointer is over (null for nothing).
 * It fires once after the pointer stayed `delay` ms on the same target; a different target starts the wait again.
 */
export class Dwell<T = string> {
  private current: T | null = null;
  private hasFired = false;
  private timer: TimerId | null = null;
  private readonly options: Required<DwellOptions<T>>;

  constructor(options: DwellOptions<T>) {
    this.options = {
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (id) => clearTimeout(id),
      ...options,
    };
  }

  /** The target the pointer is on now. */
  get target(): T | null { return this.current; }
  /** Whether the dwell on the current target has fired. */
  get fired(): boolean { return this.hasFired; }

  /** Reports what the pointer is over; `delay` overrides the wait for this target. */
  update(target: T | null, delay = this.options.delay): void {
    if (target !== null && Object.is(target, this.current)) return;
    this.cancel();
    this.current = target;
    if (target === null) return;
    this.timer = this.options.setTimer(() => {
      this.timer = null;
      this.hasFired = true;
      this.options.onFire(target);
    }, delay);
  }

  /** Stops waiting and forgets the target. */
  cancel(): void {
    if (this.timer !== null) this.options.clearTimer(this.timer);
    this.timer = null;
    this.current = null;
    this.hasFired = false;
  }
}

/**
 * The phone's home layout: pages of apps and widgets on a 4-column grid, the phone's own, so
 * arranging the phone never moves the desktop home. Keys: `a:<appId>` for an app, `w:<homeKey>` for a
 * widget (its `settings.homeKey`, which survives the widgets being saved again).
 *
 * Every tile has its own place (page, row, column), so there can be room anywhere on a page. Version 1
 * saved only an order per page; such a layout is read with its tiles not placed yet (row and column -1)
 * and the phone places them in that order, top to bottom, the first time it shows them (`settle`). The
 * next save keeps their places.
 *
 * Everything here is plain data in, plain data out, so the rules can be tested on their own.
 */

export const PHONE_COLS = 4;
/** 1×1 is an app. Widgets come small (2×2), medium (4×2) and large (4×4), and a few, like the
 *  greeting, also as a strip (4×1). */
export const PHONE_TILE_SIZES = ["1x1", "2x2", "4x1", "4x2", "4x4"] as const;
export type PhoneTileSize = (typeof PHONE_TILE_SIZES)[number];
/** Sizes saved before the small / medium / large classes, read as the class they are closest to. */
const LEGACY_SIZES: Record<string, PhoneTileSize> = { "2x1": "2x2", "4x3": "4x4" };

/** A tile's place on a page: its top-left cell. Row and column -1: not placed yet. */
export interface PhoneHomeSpot {
  key: string;
  row: number;
  col: number;
}
export type PhoneHomePages = PhoneHomeSpot[][];

export interface PhoneHomeLayout {
  version: 2;
  pages: PhoneHomePages;
  sizes: Record<string, PhoneTileSize>;
  /** Taken off the phone's home; Add puts them back. */
  hidden: string[];
}

export interface Span {
  w: number;
  h: number;
}
export type SpanOf = (key: string) => Span;

export const spanOf = (size: PhoneTileSize): Span => {
  const [w, h] = size.split("x").map(Number);
  return { w, h };
};

/** Of the sizes a tile may take (that fit `rows`, when given), the one nearest `w`×`h` cells; the
 *  earlier one on a tie. */
export function nearestSize(allowed: PhoneTileSize[], w: number, h: number, rows = Infinity): PhoneTileSize {
  const fitting = allowed.filter((s) => spanOf(s).h <= rows);
  const pool = fitting.length ? fitting : allowed;
  let best = pool[0];
  let bestDistance = Infinity;
  for (const size of pool) {
    const s = spanOf(size);
    const distance = (s.w - w) ** 2 + (s.h - h) ** 2;
    if (distance < bestDistance) { best = size; bestDistance = distance; }
  }
  return best;
}

const KEY = /^[aw]:[A-Za-z0-9_.:-]{1,120}$/;
const MAX_PAGES = 20;
const MAX_KEYS = 400;
/** No phone shows more rows than this on a page; a place further down is not one. */
export const MAX_ROWS = 24;

// ── Placement ──────────────────────────────────────────────────────────────────────────────────────

/** The cells taken on one page. */
class Cells {
  private used = new Set<number>();
  constructor(private rows: number) {}
  /** A span taller than a whole page counts as the page's height, so it still gets a page. */
  private height(s: Span) { return Math.min(s.h, this.rows); }
  fits(row: number, col: number, s: Span) {
    const h = this.height(s);
    if (row < 0 || col < 0 || col + s.w > PHONE_COLS || row + h > this.rows) return false;
    for (let y = row; y < row + h; y++) for (let x = col; x < col + s.w; x++) if (this.used.has(y * PHONE_COLS + x)) return false;
    return true;
  }
  take(row: number, col: number, s: Span) {
    const h = this.height(s);
    for (let y = row; y < row + h; y++) for (let x = col; x < col + s.w; x++) this.used.add(y * PHONE_COLS + x);
  }
  /** The first place, in reading order from cell `from` on, where the span fits. */
  firstFree(s: Span, from = 0): { row: number; col: number } | null {
    for (let i = Math.max(0, from); i < this.rows * PHONE_COLS; i++) {
      const row = Math.floor(i / PHONE_COLS);
      const col = i % PHONE_COLS;
      if (this.fits(row, col, s)) return { row, col };
    }
    return null;
  }
  /** The last place, in reading order from cell `from` back, where the span fits. */
  lastFree(s: Span, from: number): { row: number; col: number } | null {
    for (let i = Math.min(from, this.rows * PHONE_COLS - 1); i >= 0; i--) {
      const row = Math.floor(i / PHONE_COLS);
      const col = i % PHONE_COLS;
      if (this.fits(row, col, s)) return { row, col };
    }
    return null;
  }
}

const reading = (a: PhoneHomeSpot, b: PhoneHomeSpot) => a.row - b.row || a.col - b.col;
const cellIndex = (s: { row: number; col: number }) => s.row * PHONE_COLS + s.col;
const placed = (s: PhoneHomeSpot) => s.row >= 0 && s.col >= 0;

function cellsOf(page: PhoneHomeSpot[], span: SpanOf, rows: number) {
  const cells = new Cells(rows);
  for (const s of page) cells.take(s.row, s.col, span(s.key));
  return cells;
}

/** Put a key on the first page from `from` on with room for it (a new page past the last if none has),
 *  at the first free place from the top. Changes `pages`. */
function putFrom(pages: PhoneHomePages, from: number, key: string, span: SpanOf, rows: number) {
  for (let p = Math.max(0, from); p < pages.length; p++) {
    const spot = cellsOf(pages[p], span, rows).firstFree(span(key));
    if (spot) { pages[p].push({ key, ...spot }); return p; }
  }
  pages.push([{ key, row: 0, col: 0 }]);
  return pages.length - 1;
}

/** The pages without empty ones (one empty page when there is nothing at all). */
export function dropEmptyPages(pages: PhoneHomePages): PhoneHomePages {
  const kept = pages.filter((p) => p.length > 0);
  return kept.length ? kept : [[]];
}

/**
 * The pages as this screen can show them: every tile that fits where it is stays there; one that does
 * not (overlapping, past the page's last row, or not placed yet) takes the next free place on its page,
 * in reading order, and what still does not fit moves to the next page. Empty pages go.
 */
export function settle(pages: PhoneHomePages, span: SpanOf, rows: number): PhoneHomePages {
  const out: PhoneHomePages = [];
  let carry: string[] = [];
  const settlePage = (page: PhoneHomeSpot[]) => {
    const cells = new Cells(rows);
    const kept: PhoneHomeSpot[] = [];
    const moved: PhoneHomeSpot[] = [];
    // Placed tiles first, in reading order; tiles not placed yet keep their saved order after them.
    for (const s of [...page.filter(placed).sort(reading), ...page.filter((s) => !placed(s))]) {
      const size = span(s.key);
      const col = Math.min(s.col, PHONE_COLS - size.w);
      if (placed(s) && cells.fits(s.row, col, size)) { cells.take(s.row, col, size); kept.push({ key: s.key, row: s.row, col }); }
      else moved.push(s);
    }
    const next: string[] = [];
    // What did not fit on the page before comes first, then this page's own, each in order; once one
    // does not fit, the rest follow it to the next page, so the order holds.
    for (const key of carry) {
      const spot = next.length ? null : cells.firstFree(span(key));
      if (spot) { cells.take(spot.row, spot.col, span(key)); kept.push({ key, ...spot }); } else next.push(key);
    }
    for (const s of moved) {
      const size = span(s.key);
      const spot = next.length ? null : (placed(s) ? cells.firstFree(size, cellIndex(s)) : null) ?? cells.firstFree(size);
      if (spot) { cells.take(spot.row, spot.col, size); kept.push({ key: s.key, ...spot }); } else next.push(s.key);
    }
    // A page with nothing on it still takes the first thing carried, however tall.
    if (!kept.length && next.length) kept.push({ key: next.shift()!, row: 0, col: 0 });
    if (kept.length) out.push(kept);
    carry = next;
  };
  pages.forEach(settlePage);
  while (carry.length) settlePage([]);
  return dropEmptyPages(out);
}

/** Keys in order, packed from the top of the first page; a key that does not fit starts the next page. */
export function placeInOrder(keys: string[], span: SpanOf, rows: number): PhoneHomePages {
  return settle([keys.map((key) => ({ key, row: -1, col: -1 }))], span, rows);
}

export interface PhoneHomeTarget {
  page: number;
  row: number;
  col: number;
}

/**
 * A tile put at a place (its top-left cell; kept on the grid). A free place: it goes there and nothing
 * else moves. Taken: each tile in the way moves to the next free place along, which may in turn move
 * the next one, and what no longer fits on the page goes to the next page with room. Along means
 * towards the tile's old place when it moves further down its own page (so the tiles between shift
 * back into it), otherwise on in reading order (the old place is left free).
 */
export function moveTile(pages: PhoneHomePages, key: string, to: PhoneHomeTarget, span: SpanOf, rows: number): PhoneHomePages {
  const from = pages[to.page]?.find((s) => s.key === key);
  const next = pages.map((p) => p.filter((s) => s.key !== key));
  while (next.length <= to.page) next.push([]);
  const size = span(key);
  const row = Math.max(0, Math.min(to.row, rows - Math.min(size.h, rows)));
  const col = Math.max(0, Math.min(to.col, PHONE_COLS - size.w));
  const cells = new Cells(rows);
  cells.take(row, col, size);
  const page: PhoneHomeSpot[] = [{ key, row, col }];
  const spill: string[] = [];
  const back = !!from && placed(from) && cellIndex(from) < row * PHONE_COLS + col;
  const others = [...next[to.page]].sort(reading);
  if (back) others.reverse();
  for (const s of others) {
    const own = span(s.key);
    const spot = cells.fits(s.row, s.col, own)
      ? { row: s.row, col: s.col }
      : (back ? cells.lastFree(own, cellIndex(s)) : null) ?? cells.firstFree(own, cellIndex(s));
    if (spot) { cells.take(spot.row, spot.col, own); page.push({ key: s.key, ...spot }); } else spill.push(s.key);
  }
  next[to.page] = page;
  for (const k of spill) putFrom(next, to.page + 1, k, span, rows);
  return next;
}

/** A new app: the first free place on the last page (a new page when it is full). */
export function addApp(pages: PhoneHomePages, key: string, span: SpanOf, rows: number): PhoneHomePages {
  const next = pages.length ? pages.map((p) => [...p]) : [[]];
  putFrom(next, next.length - 1, key, span, rows);
  return next;
}

/** A new widget (or one put back): the first free place big enough on the given page (the first one
 *  for a new widget), else on the pages after it, else a new page. */
export function addTile(pages: PhoneHomePages, key: string, span: SpanOf, rows: number, page = 0): PhoneHomePages {
  const next = pages.length ? pages.map((p) => [...p]) : [[]];
  putFrom(next, Math.min(page, next.length - 1), key, span, rows);
  return next;
}

/** A tile taken off home; its place stays free and an emptied page goes. */
export function removeTile(pages: PhoneHomePages, key: string): PhoneHomePages {
  return dropEmptyPages(pages.map((p) => p.filter((s) => s.key !== key)));
}

/** A tile at another size where it is; tiles in its new way make room as with a move. `span` must
 *  already give the new size. */
export function resizeTile(pages: PhoneHomePages, key: string, span: SpanOf, rows: number): PhoneHomePages {
  const page = pages.findIndex((p) => p.some((s) => s.key === key));
  if (page < 0) return pages;
  const at = pages[page].find((s) => s.key === key)!;
  return moveTile(pages, key, { page, row: at.row, col: at.col }, span, rows);
}

/**
 * The pages the phone shows: the saved pages as this screen shows them, plus what is new since (a widget
 * added: the first free room on the first page; an app installed: the first free place on the last page),
 * less what no longer exists. Without a saved layout (a phone never arranged, or a box from before the
 * phone's home): the widgets in the desktop's reading order, then every app, from the top.
 * `widgetKeys` are the desktop's widgets in reading order; `appKeys` the person's apps in the app list's
 * order, or null while they are still loading (saved apps then stay).
 */
export function homePages(
  layout: PhoneHomeLayout | null,
  widgetKeys: string[],
  appKeys: string[] | null,
  span: SpanOf,
  rows: number,
): PhoneHomePages {
  const hidden = new Set(layout?.hidden ?? []);
  const widgetSet = new Set(widgetKeys);
  const appSet = new Set(appKeys ?? []);
  const known = (s: PhoneHomeSpot) => widgetSet.has(s.key) || (s.key.startsWith("a:") && (appKeys === null || appSet.has(s.key)));
  const saved = layout ? layout.pages.map((p) => p.filter(known)) : [];
  const onHome = new Set(saved.flat().map((s) => s.key));
  const newWidgets = widgetKeys.filter((k) => !onHome.has(k) && !hidden.has(k));
  const newApps = (appKeys ?? []).filter((k) => !onHome.has(k) && !hidden.has(k));
  if (!layout) return placeInOrder([...newWidgets, ...newApps], span, rows);
  let pages = settle(saved, span, rows);
  for (const k of newWidgets) pages = addTile(pages, k, span, rows);
  for (const k of newApps) pages = addApp(pages, k, span, rows);
  return pages;
}


/** The person's apps from the app list's answer; null while they are not known (the request failed or
 *  answered with something else). Null keeps every saved app tile where it is: an empty list would drop
 *  them all from the pages, and the next save would lose the phone's arrangement. */
export async function loadHomeApps<T>(get: () => Promise<Response>): Promise<T[] | null> {
  try {
    const response = await get();
    if (!response.ok) return null;
    const data = await response.json();
    return Array.isArray(data?.apps) ? (data.apps as T[]) : null;
  } catch {
    return null;
  }
}

// ── Reading a saved layout ─────────────────────────────────────────────────────────────────────────

const isSize = (s: unknown): s is PhoneTileSize => (PHONE_TILE_SIZES as readonly string[]).includes(s as string);

/** A layout from the outside world, cleaned; null when it is not one. Reads version 1 (an order per
 *  page) as tiles not placed yet. */
export function parsePhoneHome(value: unknown): PhoneHomeLayout | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (!Array.isArray(v.pages)) return null;

  const sizes: Record<string, PhoneTileSize> = {};
  if (v.sizes && typeof v.sizes === "object") {
    for (const [k, s] of Object.entries(v.sizes as Record<string, unknown>).slice(0, MAX_KEYS)) {
      const size = isSize(s) ? s : typeof s === "string" && Object.hasOwn(LEGACY_SIZES, s) ? LEGACY_SIZES[s] : undefined;
      if (KEY.test(k) && size) sizes[k] = size;
    }
  }
  const width = (key: string) => (key.startsWith("w:") && sizes[key] ? spanOf(sizes[key]).w : 1);

  const seen = new Set<string>();
  const fresh = (k: unknown): k is string => {
    if (typeof k !== "string" || !KEY.test(k) || seen.has(k) || seen.size >= MAX_KEYS) return false;
    seen.add(k);
    return true;
  };
  const whole = (n: unknown, max: number) => typeof n === "number" && Number.isInteger(n) && n >= 0 && n < max;

  const pages: PhoneHomePages = v.pages.slice(0, MAX_PAGES).map((page) => {
    const out: PhoneHomeSpot[] = [];
    for (const entry of Array.isArray(page) ? page : []) {
      // Version 1: a key alone, in the page's order.
      if (typeof entry === "string") { if (fresh(entry)) out.push({ key: entry, row: -1, col: -1 }); continue; }
      if (!entry || typeof entry !== "object") continue;
      const { key, row, col } = entry as Record<string, unknown>;
      if (!fresh(key)) continue;
      if (whole(row, MAX_ROWS) && whole(col, PHONE_COLS)) {
        // A wide tile is kept on the grid.
        out.push({ key, row: row as number, col: Math.min(col as number, PHONE_COLS - width(key)) });
      } else out.push({ key, row: -1, col: -1 });
    }
    return out;
  });

  const hidden = (Array.isArray(v.hidden) ? v.hidden : [])
    .filter((k): k is string => typeof k === "string" && KEY.test(k) && !seen.has(k))
    .slice(0, MAX_KEYS);
  return { version: 2, pages, sizes, hidden: [...new Set(hidden)] };
}

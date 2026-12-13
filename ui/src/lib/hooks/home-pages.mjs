/**
 * The desktop home's pages, as plain data in and plain data out, so the rules can be tested on their own.
 *
 * Pages have no names and no settings: a widget carries the page it is on (`page`, 0 for every widget saved
 * before pages), the home has as many pages as the highest page + 1, and a page nothing is on is dropped (the
 * pages after it move down by one). Moving between pages: the arrows at the sides (the last page's right arrow is
 * a + that adds a page), the keys, a sideways trackpad swipe (one page per gesture) and a drag or a touch swipe.
 */

/** A trackpad's sideways travel (px) that turns a page. */
export const WHEEL_TURN_PX = 60;
/** After a turn, the gesture's own tail is ignored for at least this long. */
export const WHEEL_LOCK_MS = 450;
/** While locked, each event of the same gesture keeps the lock for this much longer. */
export const WHEEL_TAIL_MS = 150;
/** Sideways travel older than this is forgotten (a new gesture starts from nothing). */
export const WHEEL_IDLE_MS = 300;

const whole = (n) => (Number.isInteger(n) && n >= 0 ? n : 0);

/** The page a widget is on (0 when it has none or a broken one). */
export function pageOf(widget) {
  return whole(widget?.page);
}

/** How many pages the home has: the highest page + 1, at least one. */
export function pageCount(widgets) {
  let highest = 0;
  for (const w of widgets) highest = Math.max(highest, pageOf(w));
  return highest + 1;
}

/**
 * The widgets with no empty page between them: each widget keeps its place in the list and its page's order,
 * pages nothing is on are dropped and the pages after them move down. `page` (the page in view) moves with its
 * page; when its page was empty it goes to the page before it (or the first). Unchanged widgets stay the same
 * objects, and `changed` says whether any widget moved.
 */
export function closeUpPages(widgets, page = 0) {
  const used = [...new Set(widgets.map(pageOf))].sort((a, b) => a - b);
  const index = new Map(used.map((p, i) => [p, i]));
  let changed = false;
  const next = widgets.map((w) => {
    const to = index.get(pageOf(w));
    if (to === pageOf(w)) return w;
    changed = true;
    return { ...w, page: to };
  });
  let view = 0;
  for (const p of used) if (p <= page) view = index.get(p);
  return { widgets: next, page: used.length ? view : 0, changed };
}

/**
 * The arrows at the sides of a page: no left arrow on the first page; on the last page the right arrow is a + that
 * adds a page, except on an empty last page (so empty pages don't pile up).
 * @returns {{ prev: boolean, next: "next" | "add" | null }}
 */
export function sideButtons(page, count, pageEmpty) {
  const last = page >= count - 1;
  return { prev: page > 0, next: !last ? "next" : pageEmpty ? null : "add" };
}

/**
 * What a key does to the pages: ← and Page Up go back, → and Page Down on, Home to the first, End to the last.
 * Nothing while typing, with Ctrl, Cmd or Alt, or while a widget is focused in edit mode (its arrows move it).
 * @returns {"prev" | "next" | "first" | "last" | null}
 */
export function pageKeyAction(event, { typing = false, widgetFocused = false } = {}) {
  if (typing || widgetFocused || event.ctrlKey || event.metaKey || event.altKey) return null;
  switch (event.key) {
    case "ArrowLeft": case "PageUp": return "prev";
    case "ArrowRight": case "PageDown": return "next";
    case "Home": return "first";
    case "End": return "last";
    default: return null;
  }
}

/** A fresh state for `wheelStep`. */
export function wheelStart() {
  return { travel: 0, last: -Infinity, lockUntil: -Infinity };
}

/**
 * One wheel event of a sideways two-finger trackpad swipe. Mostly vertical events are not the pages' (`handled`
 * false: the page may scroll). Sideways travel adds up until it passes 60 px, which turns one page; then the
 * same gesture's tail (its momentum events) keeps a lock, so one gesture turns one page.
 * @returns {{ state: ReturnType<typeof wheelStart>, turn: -1 | 0 | 1, handled: boolean }}
 */
export function wheelStep(state, { deltaX, deltaY, deltaMode = 0 }, now) {
  const scale = deltaMode === 1 ? 16 : deltaMode === 2 ? 400 : 1;
  const dx = deltaX * scale;
  const dy = deltaY * scale;
  if (!(Math.abs(dx) > Math.abs(dy))) return { state, turn: 0, handled: false };
  if (now < state.lockUntil) {
    return { state: { travel: 0, last: now, lockUntil: Math.max(state.lockUntil, now + WHEEL_TAIL_MS) }, turn: 0, handled: true };
  }
  let travel = now - state.last > WHEEL_IDLE_MS || Math.sign(state.travel) === -Math.sign(dx) ? 0 : state.travel;
  travel += dx;
  if (Math.abs(travel) > WHEEL_TURN_PX) {
    return { state: { travel: 0, last: now, lockUntil: now + WHEEL_LOCK_MS }, turn: travel > 0 ? 1 : -1, handled: true };
  }
  return { state: { travel, last: now, lockUntil: state.lockUntil }, turn: 0, handled: true };
}

/** A track pulled past its ends gives a little (a rubber band): `x` between `min` and `max`, a third past them. */
export function rubberBand(x, min, max, give = 0.3) {
  if (x > max) return max + (x - max) * give;
  if (x < min) return min + (x - min) * give;
  return x;
}

/**
 * A widget carried to the page beyond `side` (-1 left, 1 right): it arrives at the side it came in from (the left
 * edge when carried right), at the same height, inside the page. Boxes are percentages of the page. `leftReach`:
 * how much of the page's left a panel covers (an open gallery, in percent); a widget carried right arrives past it,
 * as far as the page lets it.
 */
export function carryPlacement(box, side, leftReach = 0) {
  const w = Math.min(100, Math.max(0, box.width));
  const h = Math.min(100, Math.max(0, box.height));
  const reach = Number.isFinite(leftReach) ? Math.max(0, leftReach) : 0;
  return {
    positionX: side > 0 ? Math.min(reach, 100 - w) : 100 - w,
    positionY: Math.max(0, Math.min(100 - h, box.positionY)),
    width: w,
    height: h,
  };
}

/** The page remembered on this device, held to the pages that exist (the first when nothing usable is kept). */
export function rememberedPage(stored, count) {
  const n = typeof stored === "string" && /^\d{1,4}$/.test(stored) ? Number(stored) : 0;
  return Math.max(0, Math.min(Math.max(1, count) - 1, n));
}

/**
 * Smart guides for the desktop home's freeform widgets. While a widget moves or a side of it is dragged, its left,
 * centre or right (top, middle or bottom) snaps, within 8 px, to the page's edges and centre, to another widget's
 * edges and centre, or to a 16 px gap beside another widget; the line it snapped to is shown. Holding Alt places it
 * freely. Everything is in pixels of the page, plain data in and out, so the rules can be tested on their own.
 *
 * Boxes are `{ x, y, w, h }`. A guide is `{ at, kind }`: where the line is (px from the page's left or top) and
 * what it is: "page" (an edge of the page), "page-centre" (drawn stronger), "edge" or "centre" (of another
 * widget), or "gap" (16 px beside another widget, drawn dashed).
 */

export const SNAP_PX = 8;
export const GAP_PX = 16;

const overlaps = (a0, a1, b0, b1) => a0 < b1 && b0 < a1;

/**
 * The lines on one axis ("x": vertical lines; "y": horizontal ones). Gap lines are kept apart by the edge they
 * belong to: `before` lines are where a box's far edge (right, bottom) sits 16 px before another widget, `after`
 * lines where its near edge (left, top) sits 16 px after one. Gaps count only for widgets beside the box (they
 * share some of its height for "x", of its width for "y").
 */
function axisLines(axis, box, area, others, gap) {
  const x = axis === "x";
  const size = x ? area.width : area.height;
  const lines = [
    { at: 0, kind: "page" },
    { at: size / 2, kind: "page-centre" },
    { at: size, kind: "page" },
  ];
  const before = [];
  const after = [];
  for (const o of others) {
    const start = x ? o.x : o.y;
    const length = x ? o.w : o.h;
    lines.push({ at: start, kind: "edge" }, { at: start + length / 2, kind: "centre" }, { at: start + length, kind: "edge" });
    const beside = x ? overlaps(box.y, box.y + box.h, o.y, o.y + o.h) : overlaps(box.x, box.x + box.w, o.x, o.x + o.w);
    if (beside) {
      before.push({ at: start - gap, kind: "gap" });
      after.push({ at: start + length + gap, kind: "gap" });
    }
  }
  return { lines, before, after };
}

const RANK = { "page-centre": 0, page: 1, edge: 2, centre: 3, gap: 4 };

/** Of `points` ({ at, lines }), the one nearest a line within `snap`: how far to shift and the line. */
function nearest(points, snap) {
  let best = null;
  for (const point of points) {
    for (const line of point.lines) {
      const distance = Math.abs(point.at - line.at);
      if (distance > snap) continue;
      if (!best || distance < best.distance - 1e-9 || (Math.abs(distance - best.distance) < 1e-9 && RANK[line.kind] < RANK[best.line.kind])) {
        best = { distance, shift: line.at - point.at, line };
      }
    }
  }
  return best;
}

const guide = (found) => (found ? { at: found.line.at, kind: found.line.kind } : null);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/**
 * A widget moved to `box` (where the pointer put it): snapped to the nearest line on each axis, kept on the page.
 * @returns {{ box: {x:number,y:number,w:number,h:number}, guides: { x: {at:number,kind:string}|null, y: {at:number,kind:string}|null } }}
 */
export function snapMove({ box, area, others = [], free = false, snap = SNAP_PX, gap = GAP_PX }) {
  let { x, y } = box;
  const { w, h } = box;
  let gx = null;
  let gy = null;
  if (!free) {
    const lx = axisLines("x", box, area, others, gap);
    const ly = axisLines("y", box, area, others, gap);
    gx = nearest([
      { at: x, lines: [...lx.lines, ...lx.after] },
      { at: x + w / 2, lines: lx.lines },
      { at: x + w, lines: [...lx.lines, ...lx.before] },
    ], snap);
    gy = nearest([
      { at: y, lines: [...ly.lines, ...ly.after] },
      { at: y + h / 2, lines: ly.lines },
      { at: y + h, lines: [...ly.lines, ...ly.before] },
    ], snap);
    if (gx) x += gx.shift;
    if (gy) y += gy.shift;
  }
  const cx = clamp(x, 0, Math.max(0, area.width - w));
  const cy = clamp(y, 0, Math.max(0, area.height - h));
  // Kept on the page away from the line: the line no longer holds, so it is not shown.
  if (cx !== x) gx = null;
  if (cy !== y) gy = null;
  return { box: { x: cx, y: cy, w, h }, guides: { x: guide(gx), y: guide(gy) } };
}

/**
 * A widget resized by a side or a corner (`side`: "n", "s", "e", "w" or two of them, like "se"), the pointer moved
 * by `dx`, `dy` from where the drag started (`start`). The moved sides stay inside the page, between `min` and
 * `max` (px; `max` may leave out either), and snap to the nearest line when that keeps them so. `widthOnly`
 * (widgets that set their own height) leaves the height alone.
 */
export function snapResize({
  start, side, dx, dy, area, others = [], free = false, min = { w: 0, h: 0 }, max = {}, widthOnly = false,
  snap = SNAP_PX, gap = GAP_PX,
}) {
  let L = start.x;
  let T = start.y;
  let R = start.x + start.w;
  let B = start.y + start.h;
  const maxW = Math.min(max.w ?? Infinity, area.width);
  const maxH = Math.min(max.h ?? Infinity, area.height);
  const minW = Math.min(min.w ?? 0, maxW);
  const minH = Math.min(min.h ?? 0, maxH);
  const lx = axisLines("x", start, area, others, gap);
  const ly = axisLines("y", start, area, others, gap);
  let gx = null;
  let gy = null;

  /** One side moved to `to`, held to [lo, hi], then snapped to a line that is also inside [lo, hi]. */
  const moveSide = (to, lo, hi, lines) => {
    const value = clamp(to, lo, Math.max(lo, hi));
    if (free) return { value, found: null };
    const found = nearest([{ at: value, lines: lines.filter((l) => l.at >= lo - 1e-9 && l.at <= hi + 1e-9) }], snap);
    return { value: found ? value + found.shift : value, found };
  };

  if (side.includes("e")) {
    const r = moveSide(R + dx, L + minW, Math.min(area.width, L + maxW), [...lx.lines, ...lx.before]);
    R = r.value; gx = r.found;
  } else if (side.includes("w")) {
    const r = moveSide(L + dx, Math.max(0, R - maxW), R - minW, [...lx.lines, ...lx.after]);
    L = r.value; gx = r.found;
  }
  if (!widthOnly) {
    if (side.includes("s")) {
      const r = moveSide(B + dy, T + minH, Math.min(area.height, T + maxH), [...ly.lines, ...ly.before]);
      B = r.value; gy = r.found;
    } else if (side.includes("n")) {
      const r = moveSide(T + dy, Math.max(0, B - maxH), B - minH, [...ly.lines, ...ly.after]);
      T = r.value; gy = r.found;
    }
  }
  return { box: { x: L, y: T, w: R - L, h: B - T }, guides: { x: guide(gx), y: guide(gy) } };
}

/**
 * A widget that keeps its shape (the home's title) resized by a corner. `size` is its content at the factor 1 and
 * `room` the px its box keeps around it, so a box is `size × scale + room`. The corner opposite `side` stays where it
 * is in `start`; the pointer's way (`dx`, `dy` from where the drag began, at the factor `scale`) counts along the
 * diagonal. The box stays on the page and between `min` and `max`. Within 8 px it takes its usual size (factor 1),
 * else the moved corner snaps to the nearest line.
 * @returns the box, its factor, the lines it snapped to, and whether it has its usual size.
 */
export function resizeInProportion({
  start, side, dx, dy, scale, size, room = 0, area, others = [], free = false, min = 0.5, max = 4, snap = SNAP_PX, gap = GAP_PX,
}) {
  const east = side.includes("e");
  const south = side.includes("s");
  // The corner that stays, and which way the box grows from it.
  const x0 = east ? start.x : start.x + start.w;
  const y0 = south ? start.y : start.y + start.h;
  const roomX = east ? area.width - x0 : x0;
  const roomY = south ? area.height - y0 : y0;
  const hi = Math.min(max, (roomX - room) / size.w, (roomY - room) / size.h);
  // No room even for the smallest: the smallest, whatever it covers.
  const hold = (s) => Math.max(min, Math.min(hi, s));
  const along = ((east ? dx : -dx) * size.w + (south ? dy : -dy) * size.h) / (size.w ** 2 + size.h ** 2);
  let factor = hold(scale + along);
  let gx = null;
  let gy = null;
  if (!free) {
    const reach = Math.max(size.w, size.h);
    if (hold(1) === 1 && Math.abs(factor - 1) * reach <= snap) factor = 1;
    else {
      const lx = axisLines("x", start, area, others, gap);
      const ly = axisLines("y", start, area, others, gap);
      const w = size.w * factor + room;
      const h = size.h * factor + room;
      // Only lines the corner can reach: a factor between the limits.
      const reachable = (lines, from, length, out) => lines.filter((l) => {
        const s = ((out ? l.at - from : from - l.at) - room) / length;
        return s >= min - 1e-9 && s <= hi + 1e-9;
      });
      const nx = nearest([{ at: east ? x0 + w : x0 - w, lines: reachable([...lx.lines, ...(east ? lx.before : lx.after)], x0, size.w, east) }], snap);
      const ny = nearest([{ at: south ? y0 + h : y0 - h, lines: reachable([...ly.lines, ...(south ? ly.before : ly.after)], y0, size.h, south) }], snap);
      // One line sets the size: the one that changes it least.
      const byX = nx && (east ? nx.shift : -nx.shift) / size.w;
      const byY = ny && (south ? ny.shift : -ny.shift) / size.h;
      if (nx && (!ny || Math.abs(byX) <= Math.abs(byY))) { factor += byX; gx = nx; }
      else if (ny) { factor += byY; gy = ny; }
    }
  }
  // Four decimals are saved; under half a pixel from the usual size is the usual size.
  factor = Math.abs(factor - 1) * Math.max(size.w, size.h) < 0.5 && hold(1) === 1 ? 1 : Math.round(factor * 1e4) / 1e4;
  const w = size.w * factor + room;
  const h = size.h * factor + room;
  return {
    box: { x: east ? x0 : x0 - w, y: south ? y0 : y0 - h, w, h },
    scale: factor,
    usual: factor === 1,
    guides: { x: guide(gx), y: guide(gy) },
  };
}

/**
 * A focused widget moved (or, with Shift, resized) 10 px by an arrow key, kept on the page and between `min` and
 * `max` like a drag. `widthOnly` resizes only across.
 */
export function nudge({ box, key, resize = false, area, step = 10, min = { w: 0, h: 0 }, max = {}, widthOnly = false }) {
  const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[key];
  if (!d) return box;
  if (resize) {
    const maxW = Math.min(max.w ?? Infinity, area.width - box.x);
    const maxH = Math.min(max.h ?? Infinity, area.height - box.y);
    return {
      ...box,
      w: clamp(box.w + d[0], Math.min(min.w ?? 0, maxW), maxW),
      h: widthOnly ? box.h : clamp(box.h + d[1], Math.min(min.h ?? 0, maxH), maxH),
    };
  }
  return { ...box, x: clamp(box.x + d[0], 0, Math.max(0, area.width - box.w)), y: clamp(box.y + d[1], 0, Math.max(0, area.height - box.h)) };
}

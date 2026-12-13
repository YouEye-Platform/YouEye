// The rules the phone app's motion adds to the package: the swipe back from the left edge, the page dots' marker, FLIP
// offsets for a tile caught mid-flight, and the sheet that follows the finger.
import test from "node:test";
import assert from "node:assert/strict";
import { loadMotion } from "./helpers.mjs";

const {
  startsEdgeSwipe, edgeSwipeGoesBack, EDGE_SWIPE_ZONE, markerOffset,
  flipOffset, drawnBox, offsetAt, offsetTransform, NO_OFFSET,
  sheetOffset, sheetDim, listDragStarts, caughtDragStarts, sheetCloses,
} = loadMotion();

const near = (a, b, what, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${what}: ${a} is not ${b}`);
const sameBox = (a, b, what) => { for (const k of ["left", "top", "width", "height"]) near(a[k], b[k], `${what} ${k}`); };

// ── The swipe back from the left edge ───────────────────────────────────────────────────────────────

test("edge swipe: only a press in the left 20 px starts it", () => {
  assert.equal(EDGE_SWIPE_ZONE, 20);
  assert.equal(startsEdgeSwipe(0), true);
  assert.equal(startsEdgeSwipe(20), true);
  assert.equal(startsEdgeSwipe(21), false);
  assert.equal(startsEdgeSwipe(-1), false);
  assert.equal(startsEdgeSwipe(Number.NaN), false);
});

test("edge swipe: past half the width goes back, less slides back in", () => {
  assert.equal(edgeSwipeGoesBack({ offset: 0.6 * 390, width: 390, velocity: 0 }), true);
  assert.equal(edgeSwipeGoesBack({ offset: 0.5 * 390 + 1, width: 390, velocity: 100 }), true);
  assert.equal(edgeSwipeGoesBack({ offset: 0.45 * 390, width: 390, velocity: 0 }), false);
  assert.equal(edgeSwipeGoesBack({ offset: 0.25 * 390, width: 390, velocity: 400 }), false);
});

test("edge swipe: a flick right faster than 500 px/s goes back however short; a flick left keeps the screen", () => {
  assert.equal(edgeSwipeGoesBack({ offset: 30, width: 390, velocity: 501 }), true);
  assert.equal(edgeSwipeGoesBack({ offset: 30, width: 390, velocity: 499 }), false);
  assert.equal(edgeSwipeGoesBack({ offset: 300, width: 390, velocity: -600 }), false);
});

// ── The page dots ───────────────────────────────────────────────────────────────────────────────────

test("dots: the marker follows the scroll offset, one step per page, between the first and last dot", () => {
  assert.equal(markerOffset(0, 390, 3, 16), 0);
  assert.equal(markerOffset(390, 390, 3, 16), 16);
  assert.equal(markerOffset(195, 390, 3, 16), 8, "half way between two pages: half way between their dots");
  assert.equal(markerOffset(780, 390, 3, 16), 32);
  assert.equal(markerOffset(-40, 390, 3, 16), 0, "rubber-banding before the first page stays on the first dot");
  assert.equal(markerOffset(900, 390, 3, 16), 32, "and past the last on the last");
  assert.equal(markerOffset(200, 390, 1, 16), 0, "one page: no marker to move");
  assert.equal(markerOffset(200, 0, 3, 16), 0, "not laid out yet");
});

// ── FLIP offsets ────────────────────────────────────────────────────────────────────────────────────

const origin = (box) => ({ x: box.left, y: box.top }); // a tile scaled about its top-left

test("flip: the offset draws the new box exactly over the old one", () => {
  const from = { left: 16, top: 120, width: 80, height: 86 };
  const to = { left: 106, top: 220, width: 80, height: 86 };
  const offset = flipOffset(from, to, origin(to));
  assert.deepEqual(offset, { tx: -90, ty: -100, sx: 1, sy: 1 });
  sameBox(drawnBox(to, offset, origin(to)), from, "start");
  sameBox(drawnBox(to, offsetAt(offset, 1), origin(to)), to, "end");
  assert.equal(offsetTransform(offset), "translate(-90px, -100px) scale(1, 1)");
});

test("flip: a resize is drawn as a scale from the old box (whatever the transform origin)", () => {
  const small = { left: 16, top: 20, width: 170, height: 186 }; // 2×2
  const wide = { left: 16, top: 20, width: 358, height: 186 }; // 4×2
  for (const o of [origin(wide), { x: wide.left + wide.width / 2, y: wide.top + wide.height / 2 }]) {
    const offset = flipOffset(small, wide, o);
    near(offset.sx, 170 / 358, "sx");
    near(offset.sy, 1, "sy");
    sameBox(drawnBox(wide, offset, o), small, "a resized widget starts at its old size");
  }
});

test("flip: a tile caught mid-flight starts the next move from where it is drawn", () => {
  const a = { left: 16, top: 20, width: 80, height: 86 };
  const b = { left: 196, top: 120, width: 170, height: 186 };
  const c = { left: 106, top: 320, width: 80, height: 86 };
  // First change: a → b, caught 40 % of the way.
  const first = flipOffset(a, b, origin(b));
  const drawn = drawnBox(b, offsetAt(first, 0.4), origin(b));
  assert.ok(drawn.left > a.left && drawn.left < b.left, "drawn between the two places");
  // Second change: the layout now puts it at c. The new FLIP starts from the drawn box, not from a or b.
  const second = flipOffset(drawn, c, origin(c));
  sameBox(drawnBox(c, second, origin(c)), drawn, "no jump at the second change");
  sameBox(drawnBox(c, offsetAt(second, 1), origin(c)), c, "and it ends in its new place");
});

test("flip: nothing to move within half a pixel and 1 % of size", () => {
  const box = { left: 10, top: 10, width: 100, height: 100 };
  assert.equal(flipOffset({ ...box, left: 10.3 }, box, origin(box)), null);
  assert.equal(flipOffset({ ...box, width: 100.5 }, box, origin(box)), null);
  assert.notEqual(flipOffset({ ...box, left: 11 }, box, origin(box)), null);
  assert.equal(flipOffset(box, { ...box, width: 0 }, origin(box)), null, "a hidden element does not move");
  assert.deepEqual(offsetAt(NO_OFFSET, 0.3), NO_OFFSET);
});

// ── The sheet ───────────────────────────────────────────────────────────────────────────────────────

test("sheet: down follows the finger, up resists", () => {
  assert.equal(sheetOffset(0, 120), 120);
  assert.equal(sheetOffset(50, 30), 80, "a sheet caught mid-way moves on from where it was");
  const up = sheetOffset(0, -100);
  assert.ok(up < 0 && up > -100 * 0.5, `pulled up 100 px it moves only ${-up} px`);
  assert.ok(sheetOffset(0, -200) < up, "further up still moves a little");
});

test("sheet: the backdrop dims with the sheet's position", () => {
  assert.equal(sheetDim(0, 600), 1);
  assert.equal(sheetDim(300, 600), 0.5);
  assert.equal(sheetDim(600, 600), 0);
  assert.equal(sheetDim(-20, 600), 1);
  assert.equal(sheetDim(50, 0), 1, "not measured yet");
});

test("sheet: a list scrolled down never starts a drag", () => {
  assert.equal(listDragStarts({ startScrollTop: 40, scrollTop: 40, dx: 0, dy: 80 }), false);
  assert.equal(listDragStarts({ startScrollTop: 0, scrollTop: 12, dx: 0, dy: 80 }), false, "it scrolled since");
  assert.equal(listDragStarts({ startScrollTop: 1, scrollTop: 0, dx: 0, dy: 80 }), false, "it was not at its top when the finger went down");
});

test("sheet: a list at its top drags the sheet when the finger moves down, and scrolls when it moves up or sideways", () => {
  assert.equal(listDragStarts({ startScrollTop: 0, scrollTop: 0, dx: 1, dy: 3 }), null, "too little to tell");
  assert.equal(listDragStarts({ startScrollTop: 0, scrollTop: 0, dx: 2, dy: 12 }), true);
  assert.equal(listDragStarts({ startScrollTop: 0, scrollTop: 0, dx: 0, dy: -12 }), false);
  assert.equal(listDragStarts({ startScrollTop: 0, scrollTop: 0, dx: 14, dy: 8 }), false);
});

test("sheet: let go past a third or with a flick down closes it (through settle), else it springs back", () => {
  assert.equal(sheetCloses({ offset: 0.25 * 600, travel: 600, velocity: 0 }), false, "a quarter of the way springs back");
  assert.equal(sheetCloses({ offset: 0.5 * 600, travel: 600, velocity: 0 }), true, "half way closes");
  assert.equal(sheetCloses({ offset: 40, travel: 600, velocity: 800 }), true, "a flick down closes");
  assert.equal(sheetCloses({ offset: 400, travel: 600, velocity: -800 }), false, "a flick up keeps it");
  assert.equal(sheetCloses({ offset: -30, travel: 600, velocity: 0 }), false, "pulled up springs back");
});

test("sheet: a touch that caught it on its way drags it up or down, wherever the list is; sideways lets it go on", () => {
  assert.equal(caughtDragStarts({ dx: 2, dy: 4 }), null, "a tap: too little to tell, it goes on when the finger lifts");
  assert.equal(caughtDragStarts({ dx: 1, dy: 20 }), true);
  assert.equal(caughtDragStarts({ dx: 1, dy: -20 }), true, "up too: the sheet was caught, not the list");
  assert.equal(caughtDragStarts({ dx: 20, dy: 3 }), false);
});

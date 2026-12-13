import test from "node:test";
import assert from "node:assert/strict";
import { loadMotion } from "./helpers.mjs";

const { reorderIndex, moveItem, centreZone, nearestRect, Dwell, DWELL } = loadMotion();

// A grid of 4 columns of 80 × 80 tiles with 20 px gaps; 10 items: rows of 4, 4 and 2.
const tile = (i) => ({ left: (i % 4) * 100, top: Math.floor(i / 4) * 100, width: 80, height: 80 });
const grid = Array.from({ length: 10 }, (_, i) => tile(i));

test("reorder: over an item's left half takes its place, over the right half goes after it", () => {
  // Dragging item 0 over item 2 (third column, first row).
  assert.equal(reorderIndex(grid, { x: 215, y: 40 }, 0), 1, "left half of item 2: before it");
  assert.equal(reorderIndex(grid, { x: 265, y: 40 }, 0), 2, "right half of item 2: after it");
  // Dragging item 9 back to the start of row 2 (item 4).
  assert.equal(reorderIndex(grid, { x: 10, y: 140 }, 9), 4);
  assert.equal(reorderIndex(grid, { x: 70, y: 140 }, 9), 5);
});

test("reorder: over its own place it stays", () => {
  assert.equal(reorderIndex(grid, { x: 130, y: 140 }, 5), 5);
  assert.equal(reorderIndex(grid, { x: 170, y: 140 }, 5), 5);
});

test("reorder: before the first and after the last item", () => {
  assert.equal(reorderIndex(grid, { x: -50, y: -50 }, 6), 0, "above and left of the grid");
  assert.equal(reorderIndex(grid, { x: 390, y: 230 }, 2), 9, "in the empty end of the last row");
  assert.equal(reorderIndex(grid, { x: 150, y: 600 }, 2), 9, "far below, right half of the last item");
  assert.equal(reorderIndex(grid, { x: 390, y: 40 }, 0), 3, "past the end of the first row");
});

test("reorder: in the gap between rows the nearer row counts", () => {
  assert.equal(reorderIndex(grid, { x: 230, y: 85 }, 0), 1, "just under row 1");
  assert.equal(reorderIndex(grid, { x: 230, y: 97 }, 0), 5, "just over row 2: before item 6");
});

test("reorder: an item from elsewhere gets an insertion index", () => {
  assert.equal(reorderIndex(grid, { x: 10, y: 40 }), 0);
  assert.equal(reorderIndex(grid, { x: 70, y: 40 }), 1);
  assert.equal(reorderIndex(grid, { x: 390, y: 230 }), 10);
  assert.equal(reorderIndex([], { x: 0, y: 0 }), 0);
});

test("reorder: right to left and a limited reach", () => {
  const rtl = [{ left: 300, top: 0, width: 80, height: 80 }, { left: 200, top: 0, width: 80, height: 80 }, { left: 100, top: 0, width: 80, height: 80 }];
  assert.equal(reorderIndex(rtl, { x: 110, y: 40 }, 0, { rtl: true }), 2, "left of the last item = after it");
  assert.equal(reorderIndex(rtl, { x: 170, y: 40 }, 0, { rtl: true }), 1);
  assert.equal(reorderIndex(grid, { x: 150, y: 900 }, 2, { reach: 1.3 }), 2, "too far: stays");
});

test("moveItem moves one item and leaves the list as it was", () => {
  const list = ["a", "b", "c", "d"];
  assert.deepEqual(moveItem(list, 0, 2), ["b", "c", "a", "d"]);
  assert.deepEqual(moveItem(list, 3, 0), ["d", "a", "b", "c"]);
  assert.deepEqual(moveItem(list, 1, 99), ["a", "c", "d", "b"]);
  assert.deepEqual(list, ["a", "b", "c", "d"]);
  // reorderIndex and moveItem agree: dragging "a" to the right half of "c".
  const rects = list.map((_, i) => tile(i));
  assert.deepEqual(moveItem(list, 0, reorderIndex(rects, { x: 265, y: 40 }, 0)), ["b", "c", "a", "d"]);
});

test("centre zone: the middle of a target forms a folder, its edges do not", () => {
  const icon = { left: 100, top: 100, width: 60, height: 60 };
  assert.equal(centreZone(icon, { x: 130, y: 130 }), true);
  assert.equal(centreZone(icon, { x: 147, y: 130 }), true);
  assert.equal(centreZone(icon, { x: 150, y: 130 }), false, "the outer fifth on each side is not the middle");
  assert.equal(centreZone(icon, { x: 130, y: 102 }), false);
  assert.equal(centreZone(icon, { x: 150, y: 130 }, 0.8), true);
  assert.equal(centreZone(icon, { x: 300, y: 300 }), false);
});

test("nearestRect finds the closest middle", () => {
  assert.deepEqual(nearestRect(grid, { x: 145, y: 150 }).index, 5);
  assert.deepEqual(nearestRect([], { x: 0, y: 0 }), { index: -1, distance: Infinity });
});

function fakeTimers() {
  let now = 0, next = 1;
  const timers = new Map();
  return {
    setTimer: (fn, ms) => { const id = next++; timers.set(id, { fn, at: now + ms }); return id; },
    clearTimer: (id) => { timers.delete(id); },
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.fn(); }
    },
    get pending() { return timers.size; },
  };
}

test("dwell fires after staying on one target", () => {
  const clock = fakeTimers();
  const fired = [];
  const dwell = new Dwell({ delay: DWELL.folder, onFire: (t) => fired.push(t), ...clock });
  dwell.update("photos");
  clock.advance(300);
  dwell.update("photos"); // still on it: the wait goes on, not again from the start
  clock.advance(149);
  assert.deepEqual(fired, []);
  clock.advance(1);
  assert.deepEqual(fired, ["photos"]);
  assert.equal(dwell.fired, true);
  dwell.update("photos");
  clock.advance(2000);
  assert.deepEqual(fired, ["photos"], "fires once per stay");
});

test("dwell starts again when the target changes, and stops on nothing", () => {
  const clock = fakeTimers();
  const fired = [];
  const dwell = new Dwell({ delay: DWELL.reorder, onFire: (t) => fired.push(t), ...clock });
  dwell.update("a");
  clock.advance(100);
  dwell.update("b");
  clock.advance(100);
  assert.deepEqual(fired, [], "neither has been held long enough");
  clock.advance(40);
  assert.deepEqual(fired, ["b"]);
  dwell.update("c");
  dwell.update(null);
  clock.advance(1000);
  assert.deepEqual(fired, ["b"]);
  assert.equal(dwell.target, null);
  assert.equal(clock.pending, 0);
  dwell.update("a", DWELL.springOpen);
  clock.advance(699);
  assert.deepEqual(fired, ["b"]);
  clock.advance(1);
  assert.deepEqual(fired, ["b", "a"], "a per-target delay");
  dwell.cancel();
  assert.equal(dwell.fired, false);
});

test("dwell works with real timers by default", async () => {
  const fired = [];
  const dwell = new Dwell({ delay: 20, onFire: (t) => fired.push(t) });
  dwell.update(7);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(fired, [7]);
  assert.deepEqual(DWELL, { reorder: 140, folder: 450, springOpen: 700 });
});

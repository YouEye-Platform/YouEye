import assert from "node:assert/strict";
import test from "node:test";
import { nudge, resizeInProportion, snapMove, snapResize } from "../src/lib/hooks/widget-guides.mjs";

const area = { width: 1000, height: 600 };

test("a widget moved near the page's centre snaps its centre to it", () => {
  // The box spans 395 to 595: its centre (495) is 5 px from the page's centre (500).
  const { box, guides } = snapMove({ box: { x: 395, y: 100, w: 200, h: 80 }, area });
  assert.equal(box.x, 400);
  assert.deepEqual(guides.x, { at: 500, kind: "page-centre" });
});

test("a widget snaps to another widget's edge and centre", () => {
  const others = [{ x: 600, y: 300, w: 200, h: 100 }];
  // Left edge 6 px from the other's left edge.
  let r = snapMove({ box: { x: 606, y: 40, w: 100, h: 50 }, area, others });
  assert.equal(r.box.x, 600);
  assert.deepEqual(r.guides.x, { at: 600, kind: "edge" });
  // Middle 4 px from the other's middle (350).
  r = snapMove({ box: { x: 50, y: 321, w: 100, h: 50 }, area, others });
  assert.equal(r.box.y, 325);
  assert.deepEqual(r.guides.y, { at: 350, kind: "centre" });
});

test("a widget beside another snaps to a 16 px gap", () => {
  const others = [{ x: 600, y: 300, w: 200, h: 100 }];
  // Its right edge 5 px from 16 px before the other (584), beside it (their heights overlap).
  const r = snapMove({ box: { x: 389, y: 320, w: 200, h: 60 }, area, others });
  assert.equal(r.box.x + r.box.w, 584);
  assert.deepEqual(r.guides.x, { at: 584, kind: "gap" });
  // Not beside it (above it): no gap line.
  const above = snapMove({ box: { x: 389, y: 20, w: 200, h: 60 }, area, others });
  assert.notEqual(above.guides.x?.kind, "gap");
});

test("nothing snaps past 8 px, and Alt places freely", () => {
  const far = snapMove({ box: { x: 391, y: 211, w: 200, h: 80 }, area });
  assert.deepEqual(far.box, { x: 391, y: 211, w: 200, h: 80 }, "the centre is 9 px off: no snap");
  assert.deepEqual(far.guides, { x: null, y: null });
  const free = snapMove({ box: { x: 396, y: 100, w: 200, h: 80 }, area, free: true });
  assert.equal(free.box.x, 396);
  assert.deepEqual(free.guides, { x: null, y: null });
});

test("a moved widget stays on the page", () => {
  const r = snapMove({ box: { x: -40, y: 590, w: 200, h: 80 }, area });
  assert.deepEqual(r.box, { x: 0, y: 520, w: 200, h: 80 });
});

test("a resized side snaps the same way", () => {
  // Right side dragged to 3 px short of the page's centre.
  const r = snapResize({ start: { x: 100, y: 100, w: 200, h: 100 }, side: "e", dx: 197, dy: 0, area });
  assert.equal(r.box.x + r.box.w, 500);
  assert.deepEqual(r.guides.x, { at: 500, kind: "page-centre" });
  // Bottom dragged near another widget's top edge.
  const others = [{ x: 600, y: 300, w: 200, h: 100 }];
  const b = snapResize({ start: { x: 100, y: 100, w: 200, h: 100 }, side: "s", dx: 0, dy: 96, area, others });
  assert.equal(b.box.y + b.box.h, 300);
  // The left side keeps the right edge where it is.
  const l = snapResize({ start: { x: 300, y: 100, w: 200, h: 100 }, side: "w", dx: -96, dy: 0, area, free: true });
  assert.deepEqual(l.box, { x: 204, y: 100, w: 296, h: 100 });
});

test("a resize keeps the widget's min and max, also when a line is near", () => {
  const start = { x: 100, y: 100, w: 200, h: 100 };
  // Shrunk past its minimum: held there.
  let r = snapResize({ start, side: "e", dx: -180, dy: 0, area, min: { w: 120, h: 60 } });
  assert.equal(r.box.w, 120);
  // Grown past its maximum: held there, even though the page's centre is 4 px further (no snap past max).
  r = snapResize({ start, side: "e", dx: 296 - 100, dy: 0, area, max: { w: 296 } });
  assert.equal(r.box.w, 296);
  assert.equal(r.guides.x, null);
  // Never past the page's sides.
  r = snapResize({ start, side: "nw", dx: -500, dy: -500, area, free: true });
  assert.deepEqual(r.box, { x: 0, y: 0, w: 300, h: 200 });
});

test("a widget that sets its own height resizes only across", () => {
  const r = snapResize({ start: { x: 100, y: 100, w: 200, h: 100 }, side: "se", dx: 50, dy: 80, area, free: true, widthOnly: true });
  assert.deepEqual(r.box, { x: 100, y: 100, w: 250, h: 100 });
});

test("arrows move a focused widget 10 px, Shift and arrows resize it", () => {
  const box = { x: 100, y: 100, w: 200, h: 100 };
  assert.deepEqual(nudge({ box, key: "ArrowRight", area }), { x: 110, y: 100, w: 200, h: 100 });
  assert.deepEqual(nudge({ box, key: "ArrowUp", area }), { x: 100, y: 90, w: 200, h: 100 });
  assert.deepEqual(nudge({ box, key: "ArrowDown", resize: true, area }), { x: 100, y: 100, w: 200, h: 110 });
  assert.deepEqual(nudge({ box, key: "ArrowLeft", resize: true, area, min: { w: 195 } }), { x: 100, y: 100, w: 195, h: 100 });
  assert.deepEqual(nudge({ box: { x: 0, y: 0, w: 10, h: 10 }, key: "ArrowLeft", area }), { x: 0, y: 0, w: 10, h: 10 });
  assert.deepEqual(nudge({ box, key: "ArrowDown", resize: true, area, widthOnly: true }), box);
});

// The home's title: 200 × 50 at its usual size, 8 px of room in its box.
const title = { size: { w: 200, h: 50 }, room: 8, area, free: true };
const hug = (x, y, scale) => ({ x, y, w: 200 * scale + 8, h: 50 * scale + 8 });
const near = (actual, expected, what) => assert.ok(Math.abs(actual - expected) < 0.02, `${what}: ${actual} is not ${expected}`);

test("a title resized by any corner keeps its shape and the opposite corner", () => {
  const start = hug(300, 200, 1);
  for (const side of ["se", "sw", "ne", "nw"]) {
    const dx = side.includes("e") ? 100 : -100;
    const dy = side.includes("s") ? 25 : -25;
    const { box, scale, usual } = resizeInProportion({ ...title, start, side, dx, dy, scale: 1 });
    assert.equal(scale, 1.5, side);
    assert.equal(usual, false);
    near((box.w - 8) / (box.h - 8), 4, `${side} shape`);
    near(side.includes("e") ? box.x : box.x + box.w, side.includes("e") ? 300 : 508, `${side} across`);
    near(side.includes("s") ? box.y : box.y + box.h, side.includes("s") ? 200 : 258, `${side} down`);
  }
});

test("a title stays on the page and between half and four times its size", () => {
  // The page's right side is 300 px from the left corner.
  const edge = resizeInProportion({ ...title, start: hug(700, 200, 1), side: "se", dx: 900, dy: 225, scale: 1 });
  near(edge.box.x + edge.box.w, 1000, "the page's side");
  // The page's bottom comes first.
  const low = resizeInProportion({ ...title, start: hug(100, 500, 1), side: "se", dx: 900, dy: 225, scale: 1 });
  near(low.box.y + low.box.h, 600, "the page's bottom");
  const wide = { ...title, area: { width: 5000, height: 5000 } };
  assert.equal(resizeInProportion({ ...wide, start: hug(0, 0, 1), side: "se", dx: 4000, dy: 1000, scale: 1 }).scale, 4);
  assert.equal(resizeInProportion({ ...wide, start: hug(0, 0, 1), side: "se", dx: -4000, dy: -1000, scale: 1 }).scale, 0.5);
  // The window's own limit comes in as `max`.
  assert.equal(resizeInProportion({ ...wide, start: hug(0, 0, 1), side: "se", dx: 4000, dy: 1000, scale: 1, max: 2.5 }).scale, 2.5);
});

test("within 8 px of its usual size a title takes just that, unless placed freely", () => {
  const from = { ...title, start: hug(300, 200, 1.5), side: "se", scale: 1.5 };
  const back = resizeInProportion({ ...from, free: false, dx: -94, dy: -23.5 });
  assert.deepEqual([back.scale, back.usual, back.guides], [1, true, { x: null, y: null }]);
  assert.deepEqual(back.box, hug(300, 200, 1));
  assert.equal(resizeInProportion({ ...from, free: false, dx: -80, dy: -20 }).usual, false);
  assert.equal(resizeInProportion({ ...from, dx: -94, dy: -23.5 }).usual, false);
});

test("a title's moved corner snaps to a line, in proportion", () => {
  // Its right side comes 4 px before the page's centre (500).
  const r = resizeInProportion({ ...title, free: false, start: hug(100, 200, 1), side: "se", dx: 188, dy: 47, scale: 1 });
  near(r.box.x + r.box.w, 500, "the page's centre");
  assert.deepEqual(r.guides, { x: { at: 500, kind: "page-centre" }, y: null });
  near((r.box.w - 8) / (r.box.h - 8), 4, "shape");
});

import assert from "node:assert/strict";
import test from "node:test";
import {
  WHEEL_LOCK_MS,
  carryPlacement,
  closeUpPages,
  pageCount,
  pageKeyAction,
  rememberedPage,
  rubberBand,
  sideButtons,
  wheelStart,
  wheelStep,
} from "../src/lib/hooks/home-pages.mjs";

// ── Pages in the saved layout ────────────────────────────────────────────────────────────────────────

test("a layout saved before pages is one page", () => {
  assert.equal(pageCount([{ id: "a" }, { id: "b", page: 0 }]), 1);
  assert.equal(pageCount([]), 1);
  assert.equal(pageCount([{ page: 2 }, { page: 0 }]), 3);
  // A broken page number counts as the first page.
  assert.equal(pageCount([{ page: -1 }, { page: 1.5 }, { page: "2" }]), 1);
});

test("closing up drops empty pages, keeps order, and moves the page in view with its page", () => {
  const widgets = [{ id: "a", page: 0 }, { id: "b", page: 2 }, { id: "c", page: 4 }, { id: "d", page: 2 }];
  const { widgets: closed, page, changed } = closeUpPages(widgets, 4);
  assert.equal(changed, true);
  assert.deepEqual(closed.map((w) => [w.id, w.page]), [["a", 0], ["b", 1], ["c", 2], ["d", 1]]);
  assert.equal(page, 2);
  assert.equal(closed[0], widgets[0], "an unchanged widget stays the same object");
});

test("closing up from an empty page in view goes to the page before it", () => {
  const widgets = [{ id: "a", page: 0 }, { id: "b", page: 2 }];
  assert.equal(closeUpPages(widgets, 1).page, 0);
  assert.equal(closeUpPages(widgets, 3).page, 1, "an empty page past the last goes to the last");
  assert.equal(closeUpPages([], 2).page, 0);
});

test("a layout without gaps is left as it is", () => {
  const widgets = [{ id: "a", page: 0 }, { id: "b", page: 1 }];
  const result = closeUpPages(widgets, 1);
  assert.equal(result.changed, false);
  assert.equal(result.page, 1);
  assert.deepEqual(result.widgets, widgets);
  assert.equal(closeUpPages([{ id: "old" }]).changed, false, "a widget saved before pages needs no save");
});

// ── The arrows at the sides ──────────────────────────────────────────────────────────────────────────

test("the side arrows: no left on the first page, a + on the last, none on an empty last page", () => {
  assert.deepEqual(sideButtons(0, 3, false), { prev: false, next: "next" });
  assert.deepEqual(sideButtons(1, 3, false), { prev: true, next: "next" });
  assert.deepEqual(sideButtons(2, 3, false), { prev: true, next: "add" });
  assert.deepEqual(sideButtons(2, 3, true), { prev: true, next: null });
  // One page: only the +.
  assert.deepEqual(sideButtons(0, 1, false), { prev: false, next: "add" });
  assert.deepEqual(sideButtons(0, 1, true), { prev: false, next: null });
});

// ── Keys ─────────────────────────────────────────────────────────────────────────────────────────────

test("keys turn pages", () => {
  assert.equal(pageKeyAction({ key: "ArrowRight" }), "next");
  assert.equal(pageKeyAction({ key: "PageDown" }), "next");
  assert.equal(pageKeyAction({ key: "ArrowLeft" }), "prev");
  assert.equal(pageKeyAction({ key: "PageUp" }), "prev");
  assert.equal(pageKeyAction({ key: "Home" }), "first");
  assert.equal(pageKeyAction({ key: "End" }), "last");
  assert.equal(pageKeyAction({ key: "ArrowUp" }), null);
  assert.equal(pageKeyAction({ key: "a" }), null);
});

test("keys do nothing while typing, with a modifier, or with a widget focused in edit mode", () => {
  assert.equal(pageKeyAction({ key: "ArrowRight" }, { typing: true }), null);
  assert.equal(pageKeyAction({ key: "ArrowRight" }, { widgetFocused: true }), null);
  assert.equal(pageKeyAction({ key: "Home" }, { widgetFocused: true }), null);
  assert.equal(pageKeyAction({ key: "ArrowRight", ctrlKey: true }), null);
  assert.equal(pageKeyAction({ key: "ArrowRight", metaKey: true }), null);
  assert.equal(pageKeyAction({ key: "ArrowLeft", altKey: true }), null);
});

// ── A sideways trackpad swipe ────────────────────────────────────────────────────────────────────────

/** Feeds a gesture of wheel events (one every 16 ms from `t0`), returning the turns and the last state. */
function gesture(state, deltas, t0) {
  const turns = [];
  let t = t0;
  for (const [deltaX, deltaY = 0] of deltas) {
    const step = wheelStep(state, { deltaX, deltaY }, t);
    state = step.state;
    if (step.turn) turns.push(step.turn);
    t += 16;
  }
  return { state, turns, end: t };
}

test("one sideways gesture turns one page, however long its tail", () => {
  // A swipe right: a few strong events, then a long momentum tail of small ones (about a second).
  const deltas = [[20], [35], [40], [30], ...Array.from({ length: 60 }, (_, i) => [Math.max(1, 25 - i / 3)])];
  const { turns } = gesture(wheelStart(), deltas, 1000);
  assert.deepEqual(turns, [1]);
});

test("a swipe left goes back, and a second gesture after a pause turns again", () => {
  const first = gesture(wheelStart(), [[-30], [-30], [-30]], 1000);
  assert.deepEqual(first.turns, [-1]);
  const second = gesture(first.state, [[-30], [-30], [-30]], first.end + WHEEL_LOCK_MS + 50);
  assert.deepEqual(second.turns, [-1]);
});

test("vertical scrolling is not the pages'", () => {
  const step = wheelStep(wheelStart(), { deltaX: 10, deltaY: 80 }, 1000);
  assert.equal(step.handled, false);
  assert.equal(step.turn, 0);
  const { turns } = gesture(wheelStart(), Array.from({ length: 30 }, () => [15, 40]), 1000);
  assert.deepEqual(turns, []);
});

test("small sideways drift that never adds up to a turn does nothing", () => {
  // Travel is forgotten after a pause, so slow drift never turns a page.
  let state = wheelStart();
  let turns = 0;
  for (let i = 0; i < 20; i++) {
    const step = wheelStep(state, { deltaX: 10, deltaY: 0 }, 1000 + i * 400);
    state = step.state;
    turns += Math.abs(step.turn);
  }
  assert.equal(turns, 0);
});

test("line-based wheel events (Firefox) count in pixels", () => {
  const step = wheelStep(wheelStart(), { deltaX: 5, deltaY: 0, deltaMode: 1 }, 1000);
  assert.equal(step.turn, 1);
});

// ── Swipes, carrying and the remembered page ─────────────────────────────────────────────────────────

test("a page swipe past either end gives a little", () => {
  assert.equal(rubberBand(-500, -2000, 0), -500);
  assert.equal(rubberBand(100, -2000, 0), 30);
  assert.equal(rubberBand(-2100, -2000, 0), -2030);
});

test("a widget carried to the next page arrives at the side it came in from, at the same height", () => {
  const box = { positionX: 70, positionY: 40, width: 25, height: 20 };
  assert.deepEqual(carryPlacement(box, 1), { positionX: 0, positionY: 40, width: 25, height: 20 });
  assert.deepEqual(carryPlacement(box, -1), { positionX: 75, positionY: 40, width: 25, height: 20 });
  // An open gallery covering the left 36.875% of the page: carried right, it arrives past it; carried left, as before.
  assert.deepEqual(carryPlacement(box, 1, 36.875), { positionX: 36.875, positionY: 40, width: 25, height: 20 });
  assert.deepEqual(carryPlacement(box, -1, 36.875), { positionX: 75, positionY: 40, width: 25, height: 20 });
  // A wide widget is held on the page; a broken reach counts as none.
  assert.equal(carryPlacement({ positionX: 0, positionY: 0, width: 80, height: 20 }, 1, 36.875).positionX, 20);
  assert.equal(carryPlacement(box, 1, Number.NaN).positionX, 0);
  assert.equal(carryPlacement(box, 1, -5).positionX, 0);
  // Kept inside the page.
  assert.deepEqual(carryPlacement({ positionX: 10, positionY: 95, width: 120, height: 20 }, -1), { positionX: 0, positionY: 80, width: 100, height: 20 });
});

test("the remembered page is held to the pages that exist", () => {
  assert.equal(rememberedPage("2", 3), 2);
  assert.equal(rememberedPage("7", 3), 2);
  assert.equal(rememberedPage(null, 3), 0);
  assert.equal(rememberedPage("-1", 3), 0);
  assert.equal(rememberedPage("x", 3), 0);
  assert.equal(rememberedPage("1", 0), 0);
});

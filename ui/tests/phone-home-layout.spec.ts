// Run: node --import tsx --test tests/phone-home-layout.spec.ts
// The phone's home: every tile has its own place; old saves (an order per page) still read;
// a dropped tile goes where it is put and the tiles in the way move along.
import assert from "node:assert/strict";
import test from "node:test";
import {
  addApp,
  addTile,
  homePages,
  loadHomeApps,
  moveTile,
  nearestSize,
  pageAfterSwipe,
  parsePhoneHome,
  phoneWidgetSizes,
  placeInOrder,
  removeTile,
  resizeTile,
  settle,
  sizeFromTravel,
  spanOf,
  swipePosition,
  swipeStarts,
  swipeVelocity,
  type PhoneHomePages,
  type PhoneTileSize,
  type SpanOf,
} from "../src/lib/phone-home";

const sizes: Record<string, PhoneTileSize> = { "w:clock": "2x2", "w:bookmarks": "4x2", "w:wide": "4x1" };
const span: SpanOf = (key) => spanOf(sizes[key] ?? "1x1");
const ROWS = 6;

/** A page as text, one line per row: the key's last letter where a tile starts, `#` where it reaches, `.` free. */
function draw(pages: PhoneHomePages, sp: SpanOf = span) {
  return pages.map((page) => {
    const grid = Array.from({ length: ROWS }, () => Array(4).fill("."));
    for (const s of page) {
      const { w, h } = sp(s.key);
      for (let y = s.row; y < s.row + h && y < ROWS; y++) for (let x = s.col; x < s.col + w; x++) {
        assert.equal(grid[y][x], ".", `${s.key} overlaps at ${y},${x}`);
        grid[y][x] = y === s.row && x === s.col ? s.key.slice(-1) : "#";
      }
    }
    return grid.map((r) => r.join("")).join("\n").replace(/(\n\.\.\.\.)+$/, "");
  });
}
const apps = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `a:${String.fromCharCode(97 + from + i)}`);

test("an old save (an order per page) reads as tiles not placed yet, then packs in that order", () => {
  const old = { pages: [["w:clock", "a:a", "a:b", "a:c", "a:d"], ["a:e"]], sizes: { "w:clock": "2x2" }, hidden: ["a:z"] };
  const parsed = parsePhoneHome(old);
  assert.ok(parsed);
  assert.equal(parsed.version, 2);
  assert.deepEqual(parsed.pages[0][0], { key: "w:clock", row: -1, col: -1 });
  assert.deepEqual(parsed.hidden, ["a:z"]);
  const pages = settle(parsed.pages, span, ROWS);
  assert.deepEqual(draw(pages), ["k#ab\n##cd", "e..."]);
  // Placed, it saves and reads back the same.
  const again = parsePhoneHome(JSON.parse(JSON.stringify({ version: 2, pages, sizes: parsed.sizes, hidden: [] })));
  assert.deepEqual(settle(again!.pages, span, ROWS), pages);
});

test("an old page that no longer fits carries its overflow to the next page, in order", () => {
  const parsed = parsePhoneHome({ pages: [apps(26), ["a:0"]], sizes: {} })!;
  const pages = settle(parsed.pages, span, ROWS);
  assert.equal(pages.length, 2);
  assert.deepEqual(pages[0].map((s) => s.key), apps(24));
  assert.deepEqual(draw(pages)[1], "yz0.");
});

test("the parser keeps places on the grid and drops what is not a place", () => {
  const parsed = parsePhoneHome({
    version: 2,
    pages: [[
      { key: "w:bookmarks", row: 1, col: 2 }, // too wide there: kept on the grid
      { key: "a:a", row: 99, col: 0 }, // not a place: placed again
      { key: "a:b", row: 0, col: 1.5 },
      { key: "a:a", row: 0, col: 0 }, // twice: the first wins
      { key: "bad key", row: 0, col: 0 },
      "a:c",
    ]],
    sizes: { "w:bookmarks": "4x2", "a:x": "9x9" },
  })!;
  assert.deepEqual(parsed.pages[0], [
    { key: "w:bookmarks", row: 1, col: 0 },
    { key: "a:a", row: -1, col: -1 },
    { key: "a:b", row: -1, col: -1 },
    { key: "a:c", row: -1, col: -1 },
  ]);
  assert.deepEqual(parsed.sizes, { "w:bookmarks": "4x2" });
  assert.equal(parsePhoneHome({ pages: "x" }), null);
  assert.equal(parsePhoneHome(null), null);
});

test("settle keeps tiles where they are, gaps and all, and moves on only what overlaps or falls off", () => {
  const pages = settle([[
    { key: "a:a", row: 5, col: 3 },
    { key: "a:b", row: 2, col: 1 },
    { key: "w:clock", row: 2, col: 0 }, // overlaps b
  ]], span, ROWS);
  assert.deepEqual(draw(pages), ["....\n....\nk#b.\n##..\n....\n...a"]);
  // A shorter screen: the tile past the last row takes the next free place, here the page after.
  const short = settle(pages, span, 4);
  assert.equal(short.length, 1);
  assert.deepEqual(short[0].find((s) => s.key === "a:a"), { key: "a:a", row: 0, col: 0 });
});

test("a tile dropped on a free place goes there; nothing else moves", () => {
  const start = placeInOrder(apps(5), span, ROWS); // abcd / e
  const moved = moveTile(start, "a:a", { page: 0, row: 4, col: 2 }, span, ROWS);
  assert.deepEqual(draw(moved), [".bcd\ne...\n....\n....\n..a."]);
});

test("a tile dropped on another moves it and the ones after it along to the next free places", () => {
  const start = placeInOrder(apps(5), span, ROWS); // abcd / e
  assert.deepEqual(draw(moveTile(start, "a:e", { page: 0, row: 0, col: 1 }, span, ROWS)), ["aebc\nd..."]);
  // Further down its own page: the tiles between shift back into its old place.
  assert.deepEqual(draw(moveTile(start, "a:a", { page: 0, row: 0, col: 2 }, span, ROWS)), ["bcad\ne..."]);
  // Onto a tile on another page: that one moves on.
  const two = moveTile(start, "a:e", { page: 1, row: 0, col: 0 }, span, ROWS);
  assert.deepEqual(draw(moveTile(two, "a:a", { page: 1, row: 0, col: 0 }, span, ROWS)), [".bcd", "ae.."]);
});

test("a widget dropped over apps moves them along, and a full page spills to the next one", () => {
  const start = placeInOrder(apps(24), span, ROWS);
  const withClock = addTile(start, "w:clock", span, ROWS); // no room on page 1: it goes to a new page
  assert.equal(withClock.length, 2);
  const dropped = moveTile(withClock, "w:clock", { page: 0, row: 0, col: 0 }, span, ROWS);
  assert.equal(dropped[0][0].key, "w:clock");
  assert.equal(dropped[0].length, 24 - 4 + 1);
  assert.deepEqual(dropped[1].map((s) => s.key).sort(), apps(4, 20).sort());
  assert.deepEqual(draw(dropped)[0].split("\n")[0], "k#ab");
});

test("dropping past the last page makes a new page, and the tile stays on the grid", () => {
  const start = placeInOrder(["w:bookmarks", ...apps(2)], span, ROWS);
  const moved = moveTile(start, "w:bookmarks", { page: 1, row: 9, col: 3 }, span, ROWS);
  assert.equal(moved.length, 2);
  assert.deepEqual(moved[1], [{ key: "w:bookmarks", row: 4, col: 0 }]);
});

test("new apps take the first free place on the last page; new widgets the first room on page 1", () => {
  const start = moveTile(placeInOrder(apps(3), span, ROWS), "a:a", { page: 1, row: 2, col: 2 }, span, ROWS);
  const withApp = addApp(start, "a:z", span, ROWS);
  assert.deepEqual(withApp[1].find((s) => s.key === "a:z"), { key: "a:z", row: 0, col: 0 });
  const withWidget = addTile(withApp, "w:bookmarks", span, ROWS);
  assert.deepEqual(withWidget[0].find((s) => s.key === "w:bookmarks"), { key: "w:bookmarks", row: 1, col: 0 });
});

test("taking a tile off leaves its place free; an emptied page goes", () => {
  const start = moveTile(placeInOrder(apps(3), span, ROWS), "a:c", { page: 1, row: 0, col: 0 }, span, ROWS);
  assert.deepEqual(draw(removeTile(start, "a:a")), [".b..", "c..."]);
  assert.equal(removeTile(start, "a:c").length, 1);
});

test("a bigger widget makes room where it is", () => {
  const start = placeInOrder(["w:clock", ...apps(6)], span, ROWS); // k#ab / ##cd / ef
  const bigger: SpanOf = (k) => (k === "w:clock" ? spanOf("4x2") : span(k));
  assert.deepEqual(draw(resizeTile(start, "w:clock", bigger, ROWS), bigger), ["k###\n####\nabcd\nef.."]);
});

test("sizes saved before the small / medium / large classes read as the nearest class", () => {
  const parsed = parsePhoneHome({ pages: [["w:a", "w:b", "w:c"]], sizes: { "w:a": "2x1", "w:b": "4x3", "w:c": "4x1", "w:d": "constructor" } })!;
  assert.deepEqual(parsed.sizes, { "w:a": "2x2", "w:b": "4x4", "w:c": "4x1" });
});

test("a resize snaps to the nearest size the widget comes in, and one that fits the page", () => {
  const allowed: PhoneTileSize[] = ["4x2", "2x2", "4x4"];
  assert.equal(nearestSize(allowed, 2, 2), "2x2");
  assert.equal(nearestSize(allowed, 2.9, 2.4), "2x2");
  assert.equal(nearestSize(allowed, 3.4, 2.2), "4x2");
  assert.equal(nearestSize(allowed, 4, 3.4), "4x4");
  assert.equal(nearestSize(allowed, 4, 3.4, 3), "4x2");
  assert.equal(nearestSize(["4x1", "4x2"], 1, 1), "4x1");
});

// ── Resizing by a side ───────────────────────────────────────────────────────────────────────────────

/** A cell and its gap, in pixels, for the travel below. */
const CELL = { cellW: 80, cellH: 100 };
const travel = (from: PhoneTileSize, side: "left" | "right" | "bottom" | "corner", dx: number, dy: number, allowed: PhoneTileSize[] = ["4x2", "2x2", "4x4"], rows?: number) =>
  sizeFromTravel({ allowed, from, side, dx, dy, ...CELL, rows });

test("the right side grows and shrinks a widget across, and ignores the finger going down", () => {
  assert.equal(travel("2x2", "right", 0.9 * 80, 0), "2x2", "not yet halfway to the next width");
  assert.equal(travel("2x2", "right", 1.1 * 80, 0), "4x2");
  assert.equal(travel("2x2", "right", 160, 0), "4x2");
  assert.equal(travel("2x2", "right", 0, 300), "2x2", "a right-side drag never makes it taller");
  assert.equal(travel("4x2", "right", -160, 0), "2x2");
  assert.equal(travel("4x4", "right", -160, 0), "2x2", "the only narrower size it comes in");
});

test("the bottom grows and shrinks a widget down; a 2×2 reaches 4×4 once nearly that tall", () => {
  assert.equal(travel("2x2", "bottom", 0, 100), "2x2", "three rows tall: still nearer 2×2");
  assert.equal(travel("2x2", "bottom", 0, 150), "4x4", "three and a half rows: its own direction counts four times");
  assert.equal(travel("4x2", "bottom", 0, 200), "4x4");
  assert.equal(travel("4x4", "bottom", 0, -200), "4x2");
  assert.equal(travel("2x2", "bottom", 300, 0), "2x2", "a bottom drag never makes it wider");
});

test("the left side grows a widget as the finger goes left", () => {
  assert.equal(travel("2x2", "left", -160, 0), "4x2");
  assert.equal(travel("4x2", "left", 160, 0), "2x2");
  assert.equal(travel("2x2", "left", 160, 0), "2x2", "nothing narrower than 2×2");
});

test("a side never picks a size the widget does not come in, nor one taller than the page", () => {
  const bookmarks: PhoneTileSize[] = ["4x2", "4x4", "2x2"];
  assert.equal(travel("4x2", "bottom", 0, -100, bookmarks), "4x2", "no strip (4×1) for bookmarks");
  const greeting: PhoneTileSize[] = ["4x1", "4x2"];
  for (const dx of [-300, -80, 80, 300]) assert.ok(greeting.includes(travel("4x1", "right", dx, 0, greeting)));
  assert.equal(travel("4x1", "bottom", 0, 100, greeting), "4x2");
  assert.equal(travel("4x2", "bottom", 0, 200, undefined, 3), "4x2", "4×4 does not fit three rows");
  assert.equal(travel("2x2", "corner", 160, 150), "4x4", "the corner counts both directions alike");
});

test("a widget resized by its left side keeps its right edge; the others make room", () => {
  const clock: SpanOf = (k) => (k === "w:clock" ? spanOf("4x2") : span(k));
  const start: PhoneHomePages = [[{ key: "a:a", row: 0, col: 0 }, { key: "w:clock", row: 0, col: 2 }]];
  assert.deepEqual(draw(resizeTile(start, "w:clock", clock, ROWS, spanOf("2x2")), clock), ["k###\n####\na..."]);
  const wide: PhoneHomePages = [[{ key: "w:bookmarks", row: 0, col: 0 }, { key: "a:a", row: 2, col: 0 }]];
  const narrower: SpanOf = (k) => (k === "w:bookmarks" ? spanOf("2x2") : span(k));
  assert.deepEqual(draw(resizeTile(wide, "w:bookmarks", narrower, ROWS, spanOf("4x2")), narrower), ["..s#\n..##\na..."]);
  // The right side keeps the left edge, as before.
  assert.deepEqual(draw(resizeTile(wide, "w:bookmarks", narrower, ROWS), narrower), ["s#..\n##..\na..."]);
});

test("a phone never arranged (no saved layout, as on a box from before the phone's home) shows the widgets in the desktop's reading order, then every app, each in the first free place", () => {
  const pages = homePages(null, ["w:clock", "w:wide"], ["a:a", "a:b", "a:c", "a:d", "a:f"], span, ROWS);
  assert.deepEqual(draw(pages), ["k#ab\n##cd\ne###\nf..."]);
});

test("a phone never arranged still shows the widgets while the apps load", () => {
  const pages = homePages(null, ["w:clock"], null, span, ROWS);
  assert.deepEqual(draw(pages), ["k#..\n##.."]);
});

test("a saved layout keeps its places, gains new apps and widgets, and loses what is gone or taken off", () => {
  const layout = parsePhoneHome({
    version: 2,
    pages: [[{ key: "w:clock", row: 0, col: 2 }, { key: "a:a", row: 0, col: 0 }, { key: "a:gone", row: 1, col: 0 }]],
    sizes: { "w:clock": "2x2" },
    hidden: ["a:c"],
  })!;
  const pages = homePages(layout, ["w:clock", "w:wide"], ["a:a", "a:b", "a:c"], span, ROWS);
  assert.deepEqual(draw(pages), ["abk#\n..##\ne###"]);
  // While the apps load, the saved apps stay where they are (a:gone is the "e" below the first app).
  assert.deepEqual(draw(homePages(layout, ["w:clock"], null, span, ROWS)), ["a.k#\ne.##"]);
  // Except one this person can't have (the Market for a member): no empty place while the list loads.
  assert.ok(!homePages(layout, ["w:clock"], null, span, ROWS, ["a:a"]).flat().some((spot) => spot.key === "a:a"));
});

test("a failed app list leaves the apps unknown, so the saved app tiles stay and a save keeps them", async () => {
  const answer = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });
  assert.equal(await loadHomeApps(answer(500, { error: "down" })), null);
  assert.equal(await loadHomeApps(answer(200, { error: "not a list" })), null);
  assert.equal(await loadHomeApps(async () => { throw new TypeError("network"); }), null);
  assert.deepEqual(await loadHomeApps(answer(200, { apps: [] })), []);
  assert.deepEqual(await loadHomeApps<{ id: string }>(answer(200, { apps: [{ id: "a" }] })), [{ id: "a" }]);

  const layout = parsePhoneHome({ version: 2, pages: [[{ key: "a:b", row: 0, col: 0 }, { key: "a:a", row: 0, col: 1 }]], sizes: {}, hidden: [] })!;
  const failed = await loadHomeApps<{ id: string }>(answer(503, {}));
  const appKeys = failed === null ? null : failed.map((a) => `a:${a.id}`);
  // What Edit home would save: the arrangement as it was, not pages without the apps.
  assert.deepEqual(draw(homePages(layout, [], appKeys, span, ROWS)), ["ba.."]);
});

// ── Swiping between pages ──────────────────────────────────────────────────────────────────────────
// 390 px wide pages; a negative dx is the finger moving left (towards the next page).

test("a swipe past a third of the width goes to the next page, less goes back", () => {
  assert.equal(pageAfterSwipe(0, -0.4 * 390, 0, 390, 3), 1);
  assert.equal(pageAfterSwipe(0, -0.1 * 390, 0, 390, 3), 0);
  assert.equal(pageAfterSwipe(0, -130, 0, 390, 3), 0, "a third exactly is not past it");
  assert.equal(pageAfterSwipe(0, -131, 0, 390, 3), 1);
  assert.equal(pageAfterSwipe(1, 0.4 * 390, 0, 390, 3), 0, "rightwards goes back a page");
  assert.equal(pageAfterSwipe(1, 0.2 * 390, 0, 390, 3), 1);
  assert.equal(pageAfterSwipe(1, -300, 0, 390, 3), 2, "one page at a time");
});

test("a flick faster than 0.3 px/ms changes page however short it was", () => {
  assert.equal(pageAfterSwipe(0, -20, -0.5, 390, 3), 1);
  assert.equal(pageAfterSwipe(2, 20, 0.31, 390, 3), 1);
  assert.equal(pageAfterSwipe(0, -20, -0.29, 390, 3), 0, "slower is not a flick");
  // Swiped well over, then flicked back: it stays where it started.
  assert.equal(pageAfterSwipe(0, -200, 0.6, 390, 3), 0);
  assert.equal(pageAfterSwipe(1, 200, -0.6, 390, 3), 1);
  // A second flick while the pages still glide to page 2: they stand at 280, so page 2 is the start and
  // the pages are 50 px short of it, but the finger flicked on (60 px left): it goes on to page 3.
  assert.equal(pageAfterSwipe(1, -60 + (390 - 280), -0.75, 390, 3, -60), 2);
});

test("a swipe that stopped before the finger lifted is no flick", () => {
  // 60 px left quickly, then still for half a second, then up: the up counts as the last sample.
  const samples = [{ t: 0, x: 300 }, { t: 40, x: 270 }, { t: 80, x: 240 }, { t: 580, x: 240 }];
  assert.equal(swipeVelocity(samples), 0);
  assert.equal(pageAfterSwipe(0, -60, swipeVelocity(samples), 390, 3), 0);
});

test("never past the first or last page", () => {
  assert.equal(pageAfterSwipe(0, 300, 0.9, 390, 3), 0);
  assert.equal(pageAfterSwipe(2, -300, -0.9, 390, 3), 2);
  assert.equal(pageAfterSwipe(0, -300, -0.9, 390, 1), 0, "one page: nowhere to go");
  assert.equal(pageAfterSwipe(5, -300, 0, 390, 3), 2, "a page that went away while swiping");
});

test("the pages follow the finger 1:1, and only a little past the ends", () => {
  assert.deepEqual(swipePosition(390, -100, 390, 3), { left: 490, overscroll: 0 });
  assert.deepEqual(swipePosition(390, 100, 390, 3), { left: 290, overscroll: 0 });
  const first = swipePosition(0, 100, 390, 3);
  assert.equal(first.left, 0);
  assert.equal(first.overscroll, 30, "pulled right past the first page, at 0.3 of the finger");
  const last = swipePosition(780, -100, 390, 3);
  assert.equal(last.left, 780);
  assert.equal(last.overscroll, -30);
  assert.equal(swipePosition(0, 1000, 390, 3).overscroll, 78, "at most a fifth of the width");
});

test("a move is a swipe once past the slop and more sideways than up or down", () => {
  assert.equal(swipeStarts(5, 3), null);
  assert.equal(swipeStarts(9, 2), true);
  assert.equal(swipeStarts(-9, 2), true);
  assert.equal(swipeStarts(4, -12), false, "up or down is not a swipe of the pages");
});

test("the flick's speed is the finger's over its last 100 ms", () => {
  assert.equal(swipeVelocity([{ t: 0, x: 300 }]), 0);
  assert.equal(swipeVelocity([{ t: 0, x: 300 }, { t: 50, x: 280 }, { t: 100, x: 250 }]), -0.5);
  // An old, slow start does not count.
  assert.equal(swipeVelocity([{ t: 0, x: 300 }, { t: 400, x: 299 }, { t: 450, x: 279 }, { t: 500, x: 249 }]), -0.5);
  assert.equal(swipeVelocity([{ t: 0, x: 300 }, { t: 0, x: 200 }]), 0, "no time, no speed");
});

// ── The page dots ──────────────────────────────────────────────────────────────────────────────────

test("the dots' marker follows the pages' scroll offset as they move", async () => {
  const { dotOffset, PHONE_DOT_STEP } = await import("../src/lib/phone-home");
  assert.equal(dotOffset(0, 390, 3), 0);
  assert.equal(dotOffset(390, 390, 3), PHONE_DOT_STEP);
  assert.equal(dotOffset(97.5, 390, 3), PHONE_DOT_STEP / 4, "a quarter of the way to page 2: a quarter of a step");
  assert.equal(dotOffset(2 * 390 + 60, 390, 3), 2 * PHONE_DOT_STEP, "never past the last dot");
  assert.equal(dotOffset(-30, 390, 3), 0, "never before the first");
  assert.equal(dotOffset(120, 390, 1), 0, "one page has no marker to move");
});

test("the server name is a strip, or a Medium tile; a home saved without a size keeps the strip", () => {
  assert.deepEqual(phoneWidgetSizes("server-name"), ["4x1", "4x2"]);
  assert.deepEqual(parsePhoneHome({ version: 2, pages: [[{ key: "w:title", row: 0, col: 0 }]], sizes: {}, hidden: [] })!.sizes, {});
  assert.equal(nearestSize(phoneWidgetSizes("server-name"), 4, 1.2), "4x1");
  assert.equal(nearestSize(phoneWidgetSizes("server-name"), 4, 1.8), "4x2");
});

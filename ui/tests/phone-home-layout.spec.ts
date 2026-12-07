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
  parsePhoneHome,
  placeInOrder,
  removeTile,
  resizeTile,
  settle,
  spanOf,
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

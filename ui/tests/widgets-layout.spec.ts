// The desktop home's saved layout carries a page per widget: a layout saved before pages reads back on the first
// page as it was, pages round-trip, and a save drops pages nothing is on.
// Run: node --import tsx --test tests/widgets-layout.spec.ts
import test from "node:test";
import assert from "node:assert/strict";
import { parseWidgetLayout, toWidgetData } from "@/lib/db/queries/widgets";

const box = { widgetType: "clock", positionX: 82, positionY: 5, width: 14, height: 6 };
const row = (extra: Record<string, unknown> = {}) => ({
  id: "0b1c2d3e-0000-4000-8000-000000000001", userId: "0b1c2d3e-0000-4000-8000-000000000002", appId: null,
  settings: {}, order: 0, createdAt: new Date(0), ...box, ...extra,
}) as Parameters<typeof toWidgetData>[0];

test("a layout saved without pages reads back with page 0 and the same box", () => {
  const read = toWidgetData(row({ page: undefined }));
  assert.equal(read.page, 0);
  assert.deepEqual({ widgetType: read.widgetType, positionX: read.positionX, positionY: read.positionY, width: read.width, height: read.height }, box);
  // Sent without pages (an older dashboard still open in a tab): everything on the first page.
  assert.deepEqual(parseWidgetLayout([box, box]).map((w) => w.page), [0, 0]);
});

test("three pages round-trip", () => {
  const three = [0, 1, 2].map((page) => ({ ...box, page }));
  const parsed = parseWidgetLayout(three);
  assert.deepEqual(parsed.map((w) => w.page), [0, 1, 2]);
  assert.deepEqual(parsed.map((w) => toWidgetData(row({ page: w.page })).page), [0, 1, 2]);
});

test("a save with an empty middle page closes the gap", () => {
  const parsed = parseWidgetLayout([{ ...box, page: 0 }, { ...box, page: 2, positionX: 10 }, { ...box, page: 4 }, { ...box, page: 2 }]);
  assert.deepEqual(parsed.map((w) => w.page), [0, 1, 2, 1]);
  assert.equal(parsed[1].positionX, 10, "the boxes stay as they were");
  // Nothing on the first page: the second becomes the first.
  assert.deepEqual(parseWidgetLayout([{ ...box, page: 1 }]).map((w) => w.page), [0]);
});

test("a broken page number is refused", () => {
  for (const page of [-1, 1.5, "1", 1000]) assert.throws(() => parseWidgetLayout([{ ...box, page }]));
});

test("a save without pages (from a page open since before pages) keeps each widget on its saved page", () => {
  const saved = new Map([["k-clock", 1], ["k-notes", 2]]);
  const sent = [
    { ...box, settings: { homeKey: "k-greeting" } },
    { ...box, settings: { homeKey: "k-clock" } },
    { ...box, settings: { homeKey: "k-notes" } },
    { ...box, settings: {} },
  ];
  assert.deepEqual(parseWidgetLayout(sent, (key) => saved.get(key)).map((w) => w.page), [0, 1, 2, 0]);
  // A page sent with the widget wins over the saved one.
  assert.deepEqual(parseWidgetLayout([{ ...box, page: 0, settings: { homeKey: "k-notes" } }], (key) => saved.get(key)).map((w) => w.page), [0]);
});

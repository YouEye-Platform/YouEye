// Run: node --import tsx --test tests/widget-look.spec.ts
// How a widget looks from its saved settings: its background, the server name's size, and the box of a widget that
// fits itself to its content.
import assert from "node:assert/strict";
import test from "node:test";
import { widgetBackground } from "../src/components/dashboard/widget-background";
import { fitReported, shownBox } from "../src/components/dashboard/widget-auto-size";
import { largestTitleScale, phoneTitleSize, titleScale, titleSize, usualTitleSize, withTitleScale } from "../src/components/widgets/title-size";

test("the background per saved value; nothing saved draws nothing", () => {
  assert.deepEqual(widgetBackground(), { kind: "none" });
  assert.deepEqual(widgetBackground({}), { kind: "none" });
  assert.deepEqual(widgetBackground({ backgroundStyle: "transparent" }), { kind: "none" });
  assert.deepEqual(widgetBackground({ backgroundStyle: "something newer" }), { kind: "none" });
  assert.deepEqual(widgetBackground({ backgroundStyle: "default" }), { kind: "card" });
  assert.deepEqual(widgetBackground({ backgroundStyle: "glass" }), { kind: "card" });
  assert.deepEqual(widgetBackground({ backgroundStyle: "custom", customBackgroundColor: "#ff0000" }), { kind: "color", color: "#ff0000" });
  assert.deepEqual(widgetBackground({ backgroundStyle: "custom" }), { kind: "color" });
  // A colour left from before counts only with "custom".
  assert.deepEqual(widgetBackground({ customBackgroundColor: "#ff0000" }), { kind: "none" });
});

test("the server name's size: 0.5 to 4, missing or anything else is 1", () => {
  assert.equal(titleScale(), 1);
  assert.equal(titleScale({}), 1);
  for (const bad of ["2", "big", null, true, Number.NaN, Infinity, 0, -1, 0.49, 4.01, 99, {}, []]) assert.equal(titleScale({ titleScale: bad }), 1, String(bad));
  for (const good of [0.5, 1, 1.37, 4]) assert.equal(titleScale({ titleScale: good }), good);
});

test("the usual size is saved as no size at all; every other setting stays", () => {
  assert.deepEqual(withTitleScale({ homeKey: "a", titleScale: 2 }, 1), { homeKey: "a" });
  assert.deepEqual(withTitleScale({ homeKey: "a" }, 1.5), { homeKey: "a", titleScale: 1.5 });
});

test("a bigger title keeps its shape, inside the window and 60% of the home; the usual size is never made smaller by that", () => {
  const usual = usualTitleSize(3, 1408, 1440);
  assert.ok(Math.abs(usual.width / usual.height - 3) < 1e-9);
  const big = titleSize(usual, 4, 1408, 800);
  assert.ok(Math.abs(big.width / big.height - 3) < 1e-9);
  assert.ok(big.height <= 480 && big.width <= 1408);
  assert.deepEqual(titleSize(usual, 1, 1408, 100), usual);
  assert.equal(largestTitleScale(usual, 1408, 100), 1);
});

test("on a phone the strip has the usual size, a higher tile as much as fits", () => {
  const strip = { width: 350, height: 86 };
  assert.deepEqual(phoneTitleSize(3, strip, 390), usualTitleSize(3, 350, 390));
  // A short name: three quarters of the height. A long one: the whole width.
  assert.deepEqual(phoneTitleSize(2, { width: 350, height: 186 }, 390), { width: 279, height: 139.5 });
  assert.deepEqual(phoneTitleSize(7, { width: 350, height: 186 }, 390), { width: 350, height: 50 });
});

test("a widget's box follows what it reports: the height alone, or both round its centre", () => {
  const home = { width: 1000, height: 500 };
  const box = { positionX: 40, positionY: 10, width: 20, height: 10 };
  assert.deepEqual(fitReported(box, { height: 100 }, home), { ...box, height: 20 });
  assert.equal(fitReported(box, { height: 52 }, home), null, "a hair's difference changes nothing");
  assert.deepEqual(fitReported(box, { width: 300, height: 100 }, home, { hugs: true }), { positionX: 35, positionY: 10, width: 30, height: 20 });
  assert.equal(fitReported(box, { height: 100 }, { width: 0, height: 0 }), null);
  // Past the page: a title the person resized keeps its place, and is only shown moved onto the page.
  const low = { ...box, positionY: 90 };
  assert.equal(fitReported(low, { width: 200, height: 100 }, home, { hugs: true })?.positionY, 90);
  assert.equal(fitReported(low, { width: 200, height: 100 }, home, { hugs: true, scaled: true })?.positionY, 90);
  assert.equal(shownBox({ ...low, height: 20 }, true).positionY, 80);
  assert.equal(shownBox({ ...low, height: 20 }, false).positionY, 90);
  const wide = fitReported({ ...box, positionX: 75 }, { width: 600, height: 100 }, home, { hugs: true, scaled: true });
  assert.equal(wide?.positionX, 55, "round the same centre");
  assert.equal(shownBox(wide!, true).positionX, 40);
});

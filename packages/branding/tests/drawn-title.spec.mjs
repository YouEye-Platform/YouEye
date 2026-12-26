// Run from ui: node --import tsx --test ../packages/branding/tests/drawn-title.spec.mjs
// The title the server draws for a page's first paint: outlines only, once per page however deep the effect, used
// only for the very title it was drawn from; and the fonts of the plain titles.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { defaultDesign } from "../lib/design.ts";
import { DRAWN_ID, drawnFor, titleKey, withOwnIds } from "../lib/drawn-title.ts";
import { FONT_CSS_MAP, FONT_FILE_MAP } from "../title-fonts.tsx";
import { drawnTitle } from "../server.ts";

const repo = join(import.meta.dirname, "../../..");
const fonts = join(repo, "ui/public/mytitle/fonts");
const design = { ...defaultDesign, name: "Kitchen", font: "rubik" };

test("a title is drawn light and dark as outlines, in any script its font writes", async () => {
  for (const name of ["Kitchen", "Семья Ивановых"]) {
    const drawn = await drawnTitle(name, design, fonts);
    for (const svg of [drawn.light, drawn.dark]) {
      assert.match(svg, /^<svg [^>]*viewBox="[-\d. ]+"/);
      assert.match(svg, / d="M/);
      assert.doesNotMatch(svg, /<text|<script|NaN|undefined/);
    }
  }
  const [light, dark] = [{ ...design.light, ink: "#010203" }, { ...design.dark, ink: "#f1f2f3" }];
  const drawn = await drawnTitle("Kitchen", { ...design, light, dark, effect: "flat", gradient: false }, fonts);
  assert.match(drawn.light, /#010203/);
  assert.match(drawn.dark, /#f1f2f3/);
});

test("the deepest effect carries its letters once", async () => {
  const flat = await drawnTitle("Kitchen", { ...design, effect: "flat" }, fonts);
  const deep = await drawnTitle("Kitchen", { ...design, effect: "extrude", depth: 24 }, fonts);
  assert.equal(deep.light.split(' d="M').length, 2, "one outline");
  assert.equal(deep.light.split("<use ").length, 26, "24 layers of depth and the face");
  assert.ok(deep.light.length < flat.light.length + 4000, `${deep.light.length} against ${flat.light.length}`);
});

test("a drawing is kept, and used only for its own name and design", async () => {
  const drawn = await drawnTitle("Kitchen", design, fonts);
  assert.equal(await drawnTitle("Kitchen", structuredClone(design), fonts), drawn);
  assert.equal(drawnFor("Kitchen", JSON.parse(JSON.stringify(design)), [null, undefined, drawn]), drawn);
  assert.equal(drawnFor("Kitchens", design, [drawn]), null);
  assert.equal(drawnFor("Kitchen", { ...design, effect: design.effect === "flat" ? "neon" : "flat" }, [drawn]), null);
  assert.equal(drawnFor("Kitchen", design, undefined), null);
  assert.equal(titleKey("Kitchen", design), titleKey("Kitchen", { ...design, icon: { ...design.icon, letters: "K" } }), "the icon is no part of it");
});

test("nothing is drawn for a design that isn't one, a name its font can't write or a font that isn't there", async () => {
  assert.equal(await drawnTitle("Kitchen", { font: "rubik" }, fonts), null);
  assert.equal(await drawnTitle("Kitchen", null, fonts), null);
  assert.equal(await drawnTitle("", design, fonts), null);
  assert.equal(await drawnTitle("Кухня", { ...design, font: "bungee" }, fonts), null);
  assert.equal(await drawnTitle("Kitchen", { ...design, font: "vollkorn" }, "/nonexistent"), null);
});

test("a name is only ever text in the drawing, and each copy gets its own ids", async () => {
  const name = `"><script>x</script>`;
  const drawn = await drawnTitle(name, { ...design, font: "notosans", effect: "neon" }, fonts);
  assert.doesNotMatch(drawn.light, /<script/);
  const copy = withOwnIds(drawn.light, "a1");
  assert.doesNotMatch(copy, new RegExp(DRAWN_ID));
  const ids = new Set([...copy.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]));
  for (const [, id] of copy.matchAll(/#(a1-[a-z]+)/g)) assert.ok(ids.has(id), id);
});

test("every plain title's font file is in both apps, and is the one its stylesheet uses for Latin letters", () => {
  assert.deepEqual(Object.keys(FONT_FILE_MAP).sort(), Object.keys(FONT_CSS_MAP).sort());
  for (const app of ["ui", "control-panel"]) for (const [family, file] of Object.entries(FONT_FILE_MAP)) {
    assert.ok(existsSync(join(repo, app, "public", file)), `${app}${file}`);
    const css = readFileSync(join(repo, app, "public", FONT_CSS_MAP[family]), "utf8");
    const face = css.match(/@font-face\s*\{[^}]*\}/g).find((block) => block.includes(file)
      && (!block.includes("unicode-range") || block.includes("U+0000-00FF")));
    assert.ok(face, `${family}: ${file}`);
  }
});

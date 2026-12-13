// Run: node --import tsx --test tests/tab-fade.spec.ts
// Home, Timeline and Settings switch with a short cross-fade and no slide: the dashboard's own tabs through
// document.startViewTransition, and between the dashboard and Settings (both on the same origin) through
// `@view-transition { navigation: auto; }` with the same fade in both apps' globals.css.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { plainClick } from "../src/components/layout/transition-link";

const click = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false };

test("a plain click fades to the place; a click meant for a new tab or window is the browser's", () => {
  assert.equal(plainClick(click), false);
  for (const change of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }, { defaultPrevented: true }]) {
    assert.equal(plainClick({ ...click, ...change }), true, JSON.stringify(change));
  }
});

for (const app of ["ui", "control-panel"]) {
  test(`${app}: a navigation to the other app cross-fades with the tab fade, 150 ms with reduced motion, no slide`, () => {
    const css = readFileSync(new URL(`../../${app}/src/app/globals.css`, import.meta.url), "utf8");
    assert.match(css, /@view-transition\s*\{\s*navigation:\s*auto;\s*\}/);
    const rules = [...css.matchAll(/::view-transition-old\(root\),\s*::view-transition-new\(root\)\s*\{([^}]*)\}/g)].map((m) => m[1]);
    assert.equal(rules.length, 2, "the fade and its reduced-motion length");
    assert.match(rules[0], /animation-duration:\s*160ms/);
    assert.match(rules[1], /animation-duration:\s*150ms/);
    assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{\s*::view-transition-old\(root\)/);
    assert.doesNotMatch(css, /::view-transition-[a-z]+\(root\)[^{]*\{[^}]*animation-name/, "the browser's cross-fade, never a slide");
  });
}

// Run: node --import tsx --test tests/theme-presets-seed.spec.ts
// The YouEye preset reaches boxes that already stored the presets, without touching what is stored,
// and is the default look only for people who never chose one.
import assert from "node:assert/strict";
import test from "node:test";
import { PRESET_THEMES, YOUEYE_PRESET_NAME, defaultPreset, presetsMissing } from "../src/lib/themes/presets";

const before = PRESET_THEMES.map((p) => p.name).filter((name) => name !== YOUEYE_PRESET_NAME);

test("a fresh box stores every preset, the YouEye one first", () => {
  assert.deepEqual(presetsMissing([]).map((p) => p.name), PRESET_THEMES.map((p) => p.name));
  assert.equal(PRESET_THEMES[0].name, YOUEYE_PRESET_NAME);
});

test("a box that stored the presets before the YouEye one gains only that one", () => {
  assert.deepEqual(presetsMissing(before).map((p) => p.name), [YOUEYE_PRESET_NAME]);
});

test("a box that has them all stores nothing again", () => {
  assert.deepEqual(presetsMissing(PRESET_THEMES.map((p) => p.name)), []);
});

test("the default look is the YouEye preset once stored, else the oldest stored preset", () => {
  const stored = before.map((name) => ({ name }));
  assert.equal(defaultPreset(stored)?.name, before[0]);
  assert.equal(defaultPreset([...stored, { name: YOUEYE_PRESET_NAME }])?.name, YOUEYE_PRESET_NAME);
  assert.equal(defaultPreset([]), null);
});

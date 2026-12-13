// Saving some of the drawer preferences keeps the others: a change of columns or icon size from Edit never resets a
// saved height limit, whichever route (the dashboard's own, or the Control Panel's bridge) passed it on.
// Run: node --import tsx --test tests/drawer-prefs-merge.spec.ts
import test from "node:test";
import assert from "node:assert/strict";
import { mergeDrawerPrefs } from "@/lib/db/queries/settings";

test("a field left out, or sent as undefined, keeps its saved value", () => {
  const saved = { columns: 4, iconScale: 1.2, maxHeight: 600 };
  assert.deepEqual(mergeDrawerPrefs(saved, { columns: 5 }), { columns: 5, iconScale: 1.2, maxHeight: 600 });
  // What the routes pass on for a body without maxHeight.
  assert.deepEqual(mergeDrawerPrefs(saved, { columns: 5, iconScale: 1.4, maxHeight: undefined }), { columns: 5, iconScale: 1.4, maxHeight: 600 });
  assert.equal(JSON.parse(JSON.stringify(mergeDrawerPrefs(saved, { maxHeight: undefined }))).maxHeight, 600);
});

test("nothing saved yet: the defaults fill what is not given", () => {
  assert.deepEqual(mergeDrawerPrefs(undefined, { iconScale: 0.8, maxHeight: undefined }), { columns: 3, iconScale: 0.8, maxHeight: 400 });
  assert.deepEqual(mergeDrawerPrefs({}, {}), { columns: 3, iconScale: 1, maxHeight: 400 });
});

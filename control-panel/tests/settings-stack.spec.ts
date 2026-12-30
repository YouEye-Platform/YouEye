// Run: node --import tsx --test tests/settings-stack.spec.ts
// Settings on a phone is a stack of screens: where Back goes, and whether a move between two screens slides
// (deeper: in from the right; back: away to the right) or not (sideways), and the swipe back only in the installed app.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { backByHistory, backChain, backTarget, edgeSwipeAllowed, stackMove } from "../src/components/settings-shell/settings-stack";

const sections = ["/settings/profile", "/settings/appearance", "/settings/language", "/settings/privacy", "/settings/apps",
  "/settings/ai", "/settings/keys", "/settings/general", "/settings/users", "/settings/drive", "/settings/network", "/settings/backup", "/settings/updates", "/settings/system"];
const at = (pathname: string, search = "") => ({ pathname, search });

test("Back goes where the Back link goes", () => {
  assert.equal(backTarget(at("/settings"), sections), null, "the list has no Back");
  assert.equal(backTarget(at("/settings/"), sections), null);
  assert.equal(backTarget(at("/settings/updates"), sections), "/settings");
  assert.equal(backTarget(at("/settings/system/health"), sections), "/settings/system");
  assert.equal(backTarget(at("/settings/apps/notes"), sections), "/settings/apps");
  assert.equal(backTarget(at("/settings/apps/notes", "?from=system"), sections), "/settings/system", "an app's page opened from System");
  assert.equal(backTarget(at("/settings/apps/notes/title"), sections), "/settings/apps/notes", "an app's own sub-page");
  assert.equal(backTarget(at("/settings/ai/models"), sections), "/settings", "AI's pages are siblings");
  assert.equal(backTarget(at("/settings/nowhere/page"), sections), "/settings", "no such section: the list");
  assert.equal(backTarget(at("/"), sections), null, "not Settings");
  assert.deepEqual(backChain(at("/settings/apps/notes/title"), sections), ["/settings/apps/notes", "/settings/apps", "/settings"]);
});

test("Usage: a container leads to its app, an app to Usage, Usage to System", () => {
  const usage = "/settings/system/usage";
  assert.equal(backTarget(at(usage), sections), "/settings/system");
  assert.equal(backTarget(at(`${usage}/notes`), sections), usage, "an app");
  assert.equal(backTarget(at(`${usage}/_youeye`), sections), usage, "YouEye itself");
  assert.equal(backTarget(at(`${usage}/notes/app-notes-main`), sections), `${usage}/notes`, "an app's container");
  assert.equal(backTarget(at(`${usage}/_youeye/youeye-ui`), sections), `${usage}/_youeye`);
  assert.equal(backTarget(at(`${usage}/_other/default/try-one`), sections), usage, "a container nobody owns");
  assert.equal(backTarget(at(`${usage}/other/app-other-main`), sections), `${usage}/other`, "an app that is called other");
  assert.equal(backTarget(at(`${usage}/_other/default`), sections), usage, "no such page");
  assert.equal(backTarget(at(`${usage}/notes/a/b`), sections), usage, "no such page");
  assert.deepEqual(backChain(at(`${usage}/notes/app-notes-main`), sections), [`${usage}/notes`, usage, "/settings/system", "/settings"]);
  assert.equal(stackMove(at("/settings/system"), at(usage), sections), "deeper");
  assert.equal(stackMove(at(usage), at(`${usage}/notes`), sections), "deeper");
  assert.equal(stackMove(at(usage), at(`${usage}/notes/app-notes-main`), sections), "deeper", "straight to the container");
  assert.equal(stackMove(at(`${usage}/notes/app-notes-main`), at(`${usage}/notes`), sections), "back");
  assert.equal(stackMove(at(`${usage}/_other/default/try-one`), at(usage), sections), "back");
  assert.equal(stackMove(at(`${usage}/notes`), at("/settings/system"), sections), "back");
  assert.equal(stackMove(at("/settings/apps/notes"), at(`${usage}/notes`), sections), "none", "from the app's own settings: sideways");
  assert.equal(backTarget(at("/settings/system/usage-old/x"), sections), "/settings/system", "another page of System");
});

test("deeper, back or sideways between two screens", () => {
  assert.equal(stackMove(at("/settings"), at("/settings/updates"), sections), "deeper", "the list → a section");
  assert.equal(stackMove(at("/settings/system"), at("/settings/system/health"), sections), "deeper", "a section → a page in it");
  assert.equal(stackMove(at("/settings"), at("/settings/system/health"), sections), "deeper", "two levels at once");
  assert.equal(stackMove(at("/settings/system"), at("/settings/apps/notes", "?from=system"), sections), "deeper");
  assert.equal(stackMove(at("/settings/updates"), at("/settings"), sections), "back");
  assert.equal(stackMove(at("/settings/apps/notes/title"), at("/settings/apps"), sections), "back");
  assert.equal(stackMove(at("/settings/updates"), at("/settings/system"), sections), "none", "between sections: sideways");
  assert.equal(stackMove(at("/settings/ai/models"), at("/settings/ai/providers"), sections), "none", "AI's pages: sideways");
  assert.equal(stackMove(at("/settings/system/health"), at("/settings/apps/notes"), sections), "none");
  assert.equal(stackMove(at("/settings/updates"), at("/settings/updates/"), sections), "none", "the same screen");
  assert.equal(stackMove(at("/"), at("/settings"), sections), "none", "from the dashboard: its own cross-fade");
});

test("the swipe from the edge only in the installed app, at a phone's width, with somewhere to go back to", () => {
  assert.equal(edgeSwipeAllowed({ standalone: true, phone: true, hasBack: true }), true);
  assert.equal(edgeSwipeAllowed({ standalone: false, phone: true, hasBack: true }), false, "a browser tab has its own back swipe");
  assert.equal(edgeSwipeAllowed({ standalone: true, phone: false, hasBack: true }), false);
  assert.equal(edgeSwipeAllowed({ standalone: true, phone: true, hasBack: false }), false, "the list of sections");
});

test("Back by history only when the screen before was the Back target", () => {
  assert.equal(backByHistory("/settings", "/settings"), true);
  assert.equal(backByHistory("/settings/system", "/settings/system/"), true);
  assert.equal(backByHistory("/settings/updates", "/settings"), false, "came sideways: a new entry");
  assert.equal(backByHistory(null, "/settings"), false, "opened directly");
  assert.equal(backByHistory("/settings", null), false);
});

test("the shell's Back link goes where the swipe from the edge goes: it is drawn from backTarget, with no rule of its own", () => {
  const shell = fs.readFileSync(path.join(import.meta.dirname, "../src/components/settings-shell/settings-shell.tsx"), "utf8");
  assert.match(shell, /const back = backTarget\(\{ pathname, search \}, SECTION_HREFS\);/);
  assert.match(shell, /<Link href=\{back\} className="settings-back mb-2">/);
  assert.doesNotMatch(shell, /segments\[1\]|searchParams\.get\("from"\)/, "no second copy of where Back goes");
});

// Run: node --import tsx --test tests/app-launch.spec.ts
// An app opens from its icon and closes back into it: the rule for the way back (shrink into the icon, fade, or
// nothing) and the note the tap leaves.
import assert from "node:assert/strict";
import test from "node:test";
import { LAUNCH_KEY, RETURN_WITHIN_MS, parseLaunchNote, returnMotion } from "../src/lib/app-launch";

const now = 1_800_000_000_000;
const note = { app: "notes", page: 1, time: now - 30_000 };

test("back from the app with its icon on the page in view: it shrinks into the icon", () => {
  assert.equal(returnMotion({ note, now, iconInView: true, reducedMotion: false }), "shrink");
});

test("its icon on another page (or not on the home at all): the screen fades", () => {
  assert.equal(returnMotion({ note, now, iconInView: false, reducedMotion: false }), "fade");
});

test("no note, or one older than 10 minutes: nothing", () => {
  assert.equal(RETURN_WITHIN_MS, 10 * 60 * 1000);
  assert.equal(returnMotion({ note: null, now, iconInView: true, reducedMotion: false }), "none");
  assert.equal(returnMotion({ note: { ...note, time: now - RETURN_WITHIN_MS - 1 }, now, iconInView: true, reducedMotion: false }), "none");
  assert.equal(returnMotion({ note: { ...note, time: now - RETURN_WITHIN_MS }, now, iconInView: true, reducedMotion: false }), "shrink", "exactly 10 minutes still counts");
  assert.equal(returnMotion({ note: { ...note, time: now + 60_000 }, now, iconInView: true, reducedMotion: false }), "none", "a note from the future (the clock moved) is no return");
});

test("Reduce Motion: nothing shrinks, the screen only fades", () => {
  assert.equal(returnMotion({ note, now, iconInView: true, reducedMotion: true }), "fade");
  assert.equal(returnMotion({ note, now, iconInView: false, reducedMotion: true }), "fade");
  assert.equal(returnMotion({ note: null, now, iconInView: true, reducedMotion: true }), "none");
});

test("the note reads back, and anything else is no note", () => {
  assert.equal(LAUNCH_KEY, "youeye:app-launch");
  assert.deepEqual(parseLaunchNote(JSON.stringify(note)), note);
  assert.deepEqual(parseLaunchNote(JSON.stringify({ app: "notes", time: 5 })), { app: "notes", page: -1, time: 5 }, "no page: not from the home's pages");
  for (const raw of [null, "", "{", "null", "[]", JSON.stringify({ app: "", time: 5 }), JSON.stringify({ app: "x" }), JSON.stringify({ app: "x", time: "5" })]) {
    assert.equal(parseLaunchNote(raw), null, String(raw));
  }
});

// The note is left only where apps grow from their icons: the dashboard itself (or All apps, a frame it opened with
// host=home) at a phone's width. A drawer embedded in Settings, the Market or a native app leaves none, so the home
// never plays a way back from an app it did not open.
function fakeWindow({ phone = true, top = true, search = "" }: { phone?: boolean; top?: boolean; search?: string }) {
  const store = new Map<string, string>();
  const timers: Array<() => void> = [];
  const win: Record<string, unknown> = {
    setTimeout: (run: () => void) => timers.push(run),
    matchMedia: (query: string) => ({ matches: query.includes("max-width") ? phone : false, addEventListener() {} }),
    location: { search },
    sessionStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    },
  };
  win.top = top ? win : {};
  return { win, store, timers };
}

test("a tap leaves the note only where apps grow from their icon (Reduce Motion included)", async (t) => {
  const { launchFromIcon } = await import("../src/lib/app-launch");
  const { setReducedMotion } = await import("@youeye/motion");
  const saved = (globalThis as { window?: unknown }).window;
  t.after(() => {
    setReducedMotion(null);
    if (saved === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = saved;
  });
  // Reduce Motion on: where apps grow the note is left and nothing is drawn (no document needed).
  setReducedMotion(true);
  const cases: Array<[string, Parameters<typeof fakeWindow>[0], boolean]> = [
    ["the dashboard at a phone's width", {}, true],
    ["All apps opened by the home (host=home)", { top: false, search: "?host=home" }, true],
    ["a drawer embedded in Settings, the Market or a native app", { top: false, search: "?host=settings" }, false],
    ["a frame with no host", { top: false }, false],
    ["the dashboard on a wide screen", { phone: false }, false],
  ];
  for (const [name, options, leaves] of cases) {
    const { win, store, timers } = fakeWindow(options);
    (globalThis as { window?: unknown }).window = win;
    launchFromIcon("notes", null, 2);
    const note = parseLaunchNote(store.get(LAUNCH_KEY));
    if (leaves) assert.equal(note?.app, "notes", name);
    else assert.equal(store.has(LAUNCH_KEY), false, name);
    // An open that never left the page forgets its note, with nothing drawn too (Reduce Motion).
    for (const run of timers) run();
    assert.equal(store.has(LAUNCH_KEY), false, `${name}: no note left behind`);
  }
});

// The app drawer's plain rules (what it shows, search, Pin, keyboard moves) and its pin saver (one save at a time,
// the last state wins, a conflict or a failure reads the drawer again).
//   node --import tsx --test tests/app-drawer-model.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  allAppsCount, drawerItems, folderMembers, keyboardMove, openSuggestions, pinsInOrder, readDrawer, readPrefs, searchApps,
  togglePin, type DrawerApp, type Pin,
} from "../src/components/layout/drawer/model";
import { createPinSaver } from "../src/components/layout/drawer/pin-saver";

const app = (id: string, name: string, extra: Partial<DrawerApp> = {}): DrawerApp => ({
  id, name, icon: null, custom_icon_url: null, folder_id: null, status: "running", url: `/app/${id}`, ...extra,
});
const APPS = [
  app("notes", "Notes"),
  app("photos", "Photo notes", { original_name: "Immich" }),
  app("nextcloud", "Nextcloud"),
  app("sonarr", "Sonarr", { folder_id: "media", launcher_order: 2 }),
  app("radarr", "Radarr", { folder_id: "media", launcher_order: 1 }),
  app("hidden", "No page", { url: null, folder_id: "empty" }),
  app("market", "Market", { platform: true, url: "/market" }),
];
const FOLDERS = [{ id: "media", name: "Downloads", order: 1 }, { id: "empty", name: "Nothing that opens", order: 2 }];
const keys = (pins: Pin[]) => pins.map((pin) => `${pin.kind}:${pin.id}`);

test("the drawer shows the pins in their order, folders with apps, nothing twice and nothing that cannot open", () => {
  const pins: Pin[] = [
    { kind: "folder", id: "media" }, { kind: "app", id: "notes" }, { kind: "app", id: "gone" }, { kind: "app", id: "hidden" },
    { kind: "folder", id: "empty" }, { kind: "app", id: "notes" },
  ];
  const items = drawerItems({ apps: APPS, folders: FOLDERS }, pins);
  assert.deepEqual(items.map((item) => item.key), ["folder:media", "app:notes"]);
  assert.deepEqual(folderMembers(APPS, "media").map((each) => each.id), ["radarr", "sonarr"], "All apps order");
});

test("search: every app that opens, by name or original name, names that start with it first", () => {
  assert.deepEqual(searchApps(APPS, " NO ").map((each) => each.id), ["notes", "photos"]);
  assert.deepEqual(searchApps(APPS, "immich").map((each) => each.id), ["photos"]);
  assert.deepEqual(searchApps(APPS, "page"), [], "no url, not found");
  assert.deepEqual(searchApps(APPS, "  "), []);
  assert.equal(allAppsCount(APPS), 5, "without Market and apps without a page");
  const drive = app("platform-drive", "Drive", { platform: true, url: "https://drive.example.com", icon: "/icons/drive.svg" });
  assert.equal(allAppsCount([...APPS, drive]), 6, "Drive counts as an app");
  assert.deepEqual(searchApps([...APPS, drive], "dri").map((each) => each.id), ["platform-drive"]);
});

test("Pin adds at the end, taking out removes; suggestions leave as they are pinned", () => {
  const pins = togglePin([{ kind: "app", id: "notes" }], { kind: "app", id: "nextcloud" });
  assert.deepEqual(keys(pins), ["app:notes", "app:nextcloud"]);
  assert.deepEqual(keys(togglePin(pins, { kind: "app", id: "notes" })), ["app:nextcloud"]);
  assert.deepEqual(openSuggestions(["notes", "hidden", "nextcloud", "unknown"], APPS, pins).map((each) => each.id), []);
  assert.deepEqual(openSuggestions(["notes", "hidden", "nextcloud"], APPS, []).map((each) => each.id), ["notes", "nextcloud"]);
});

test("the drawer keeps the suggested order and omits unavailable entries", () => {
  const drive = app("platform-drive", "Drive", { platform: true });
  const ai = app("open-webui", "Open WebUI");
  const ids = [drive.id, ai.id, "notes"];
  assert.deepEqual(openSuggestions(ids, [...APPS, ai, drive], []).map(a => a.id), ids);
  assert.deepEqual(openSuggestions(ids, APPS, []).map(a => a.id), ["notes"]);
  assert.deepEqual(openSuggestions([], [...APPS, ai, drive], [{ kind: "app", id: "notes" }]), []);
});

test("a reorder keeps pins the drawer does not show at the end", () => {
  const pins: Pin[] = [{ kind: "app", id: "notes" }, { kind: "app", id: "gone" }, { kind: "folder", id: "media" }];
  assert.deepEqual(keys(pinsInOrder(pins, ["folder:media", "app:notes"])), ["folder:media", "app:notes", "app:gone"]);
});

test("arrow keys move by one or by a row, Home and End to the ends, never past them", () => {
  assert.equal(keyboardMove("ArrowRight", 0, 6, 4), 1);
  assert.equal(keyboardMove("ArrowLeft", 0, 6, 4), null);
  assert.equal(keyboardMove("ArrowDown", 1, 6, 4), 5);
  assert.equal(keyboardMove("ArrowDown", 3, 6, 4), 5, "the last row is short: the end");
  assert.equal(keyboardMove("ArrowUp", 5, 6, 4), 1);
  assert.equal(keyboardMove("Home", 4, 6, 4), 0);
  assert.equal(keyboardMove("End", 5, 6, 4), null);
  assert.equal(keyboardMove("Enter", 2, 6, 4), null);
});

test("what the server sends is read safely; the preferences stay within their limits", () => {
  const data = readDrawer({ apps: [APPS[0], { id: 3 }], folders: null, pins: [{ kind: "app", id: "notes", extra: 1 }, { kind: "x", id: "y" }], suggestions: ["a", 1] });
  assert.equal(data.apps.length, 1);
  assert.deepEqual(data.folders, []);
  assert.deepEqual(data.pins, [{ kind: "app", id: "notes" }]);
  assert.deepEqual(data.suggestions, ["a"]);
  assert.deepEqual(readDrawer(null), { apps: [], folders: [], pins: [], suggestions: [] });
  assert.deepEqual(readPrefs({ columns: 9.4, iconScale: 0.1, maxHeight: "x" }), { columns: 6, iconScale: 0.5, maxHeight: 400 });
});

function fakeServer() {
  const sent: string[][] = [];
  const answers: Array<(status: number) => void> = [];
  let inflight = 0;
  let maxInflight = 0;
  const put = (pins: Pin[]) => {
    sent.push(keys(pins));
    inflight += 1;
    maxInflight = Math.max(maxInflight, inflight);
    return new Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>((resolve) => {
      answers.push((status) => {
        inflight -= 1;
        resolve({ ok: status < 400, status, json: async () => ({ pins }) });
      });
    });
  };
  return { put, sent, answers, get maxInflight() { return maxInflight; } };
}
const tick = () => new Promise((done) => setImmediate(done));

test("saves go one at a time and only the newest waiting list is sent next", async () => {
  const server = fakeServer();
  const saved: unknown[] = [];
  const saver = createPinSaver({ put: server.put, onSaved: (json) => saved.push(json), onConflict: () => assert.fail(), onError: () => assert.fail() });
  saver.save([{ kind: "app", id: "a" }]);
  saver.save([{ kind: "app", id: "b" }]);
  saver.save([{ kind: "app", id: "c" }]);
  assert.equal(saver.busy, true);
  assert.deepEqual(server.sent, [["app:a"]]);
  server.answers[0](200);
  await tick();
  assert.deepEqual(saved, [], "a newer list waits: the older answer is not shown");
  assert.deepEqual(server.sent, [["app:a"], ["app:c"]]);
  server.answers[1](200);
  await tick();
  assert.deepEqual(saved, [{ pins: [{ kind: "app", id: "c" }] }]);
  assert.equal(server.maxInflight, 1);
  assert.equal(saver.busy, false);
});

test("a conflict or a failure drops what waits and reads the drawer again", async () => {
  for (const [status, expected] of [[409, "conflict"], [500, "error"]] as const) {
    const server = fakeServer();
    const events: string[] = [];
    const saver = createPinSaver({ put: server.put, onSaved: () => events.push("saved"), onConflict: () => events.push("conflict"), onError: () => events.push("error") });
    saver.save([{ kind: "app", id: "a" }]);
    saver.save([{ kind: "app", id: "b" }]);
    server.answers[0](status);
    await tick();
    assert.deepEqual(events, [expected]);
    assert.equal(server.sent.length, 1, "the waiting list is not sent");
    assert.equal(saver.busy, false);
  }
  const events: string[] = [];
  const saver = createPinSaver({ put: () => Promise.reject(new Error("offline")), onSaved: () => events.push("saved"), onConflict: () => events.push("conflict"), onError: () => events.push("error") });
  saver.save([]);
  await tick();
  assert.deepEqual(events, ["error"]);
});

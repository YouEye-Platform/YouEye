/**
 * The rules of a person's apps: All apps' grid order, the drawer's pins, an empty drawer's suggestions and where
 * freshly installed apps (a bundle's in one folder) land.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  appsInGridOrder,
  gridEntries,
  livePins,
  manifestCategory,
  placeNewApps,
  sharedCategory,
  suggestPins,
  type PlacementApp,
} from "../src/lib/apps/arrangement";

const placed = (id: string, order: number, extra: Partial<PlacementApp> = {}): PlacementApp => ({
  id, row: { order, folderId: null, isNew: false }, defaultOrder: order, pending: false,
  bundleId: null, bundleName: null, registeredAt: 1, ...extra,
});
const fresh = (id: string, registeredAt: number, bundle?: [string, string]): PlacementApp => ({
  id, row: null, defaultOrder: 0, pending: true, bundleId: bundle?.[0] ?? null, bundleName: bundle?.[1] ?? null, registeredAt,
});
const nextId = (bundleId: string) => `bundle-${bundleId}`;
const grid = (result: NonNullable<ReturnType<typeof placeNewApps>>) =>
  gridEntries(result.apps, result.folders).map((entry) => `${entry.kind}:${entry.id}`);

test("the grid sorts loose apps and folders together, an app first on a tie, and leaves out empty folders", () => {
  const apps = [
    { id: "b", order: 1, folderId: null },
    { id: "a", order: 0, folderId: null },
    { id: "c", order: 0, folderId: "f1" },
    { id: "d", order: 1, folderId: "f1" },
  ];
  const folders = [{ id: "f1", order: 1 }, { id: "empty", order: 0 }];
  assert.deepEqual(gridEntries(apps, folders), [
    { kind: "app", id: "a" }, { kind: "app", id: "b" }, { kind: "folder", id: "f1" },
  ]);
  assert.deepEqual(appsInGridOrder(apps, folders), ["a", "b", "c", "d"]);
  // An app whose folder is gone shows loose.
  assert.deepEqual(gridEntries([{ id: "x", order: 0, folderId: "gone" }], []), [{ kind: "app", id: "x" }]);
});

test("pins keep their order and drop what the person no longer has, and duplicates", () => {
  const pins = livePins(
    [{ kind: "app", id: "a" }, { kind: "folder", id: "f" }, { kind: "app", id: "gone" }, { kind: "app", id: "a" }, { kind: "folder", id: "old" }],
    new Set(["a", "b"]), new Set(["f"]),
  );
  assert.deepEqual(pins, [{ kind: "app", id: "a" }, { kind: "folder", id: "f" }]);
});

test("an empty drawer suggests the household's most opened apps, ties by name, then the start of All apps", () => {
  const usable = [
    { id: "a", name: "Alpha" }, { id: "b", name: "Beta" }, { id: "c", name: "Cinema" },
    { id: "d", name: "Docs" }, { id: "e", name: "Echo" }, { id: "f", name: "Files" },
  ];
  assert.deepEqual(suggestPins({ usable, pinned: new Set(), opens: new Map() }), ["a", "b", "c", "d"]);
  assert.deepEqual(
    suggestPins({ usable, pinned: new Set(), opens: new Map([["e", 3], ["d", 5], ["c", 3], ["zzz-not-usable", 99]]) }),
    ["d", "c", "e", "a"],
  );
  assert.deepEqual(suggestPins({ usable, pinned: new Set(["d"]), opens: new Map([["d", 5]]) }), ["a", "b", "c", "e"]);
  assert.deepEqual(suggestPins({ usable: usable.slice(0, 2), pinned: new Set(), opens: new Map() }), ["a", "b"]);
});

test("the empty drawer leads with Drive when available, then the usual suggestions", () => {
  const opens = new Map([["photos", 7], ["open-webui", 2]]);
  const suggest = (...ids: string[]) => suggestPins({ usable: ["notes", "music", "photos", ...ids].map(id => ({ id, name: id })), opens, pinned: new Set() });
  // The Market's AI chat app is suggested like any other app, by how often the household opens it.
  assert.deepEqual(suggest("open-webui", "platform-drive"), ["platform-drive", "photos", "open-webui", "notes"]);
  assert.deepEqual(suggest("open-webui"), ["photos", "open-webui", "notes", "music"]);
  assert.deepEqual(suggest("platform-drive"), ["platform-drive", "photos", "notes", "music"]);
  assert.deepEqual(suggest(), ["photos", "notes", "music"]);
});

test("nothing pending leaves the arrangement alone", () => {
  assert.equal(placeNewApps([placed("a", 0), placed("b", 1)], [], nextId), null);
});

test("a lone new app lands loose at the start with a New dot; the rest keep their order behind it", () => {
  const result = placeNewApps([placed("a", 0), placed("b", 1), fresh("n", 10)], [], nextId)!;
  assert.deepEqual(grid(result), ["app:n", "app:a", "app:b"]);
  assert.equal(result.apps.find((app) => app.id === "n")!.isNew, true);
  assert.equal(result.apps.find((app) => app.id === "a")!.isNew, false);
  assert.deepEqual(result.created, []);
});

test("a bundle's new apps land in one folder named after it at the start", () => {
  const result = placeNewApps(
    [placed("a", 0), placed("b", 1), fresh("searxng", 10, ["private-search", "Private Search"]), fresh("search", 11, ["private-search", "Private Search"])],
    [], nextId,
  )!;
  assert.deepEqual(result.created, [{ id: "bundle-private-search", name: "Private Search", order: 0, bundleId: "private-search" }]);
  assert.deepEqual(grid(result), ["folder:bundle-private-search", "app:a", "app:b"]);
  const members = result.apps.filter((app) => app.folderId === "bundle-private-search").sort((x, y) => x.order - y.order);
  assert.deepEqual(members.map((app) => app.id), ["searxng", "search"]);
  assert.ok(members.every((app) => app.isNew));
});

test("only one app of a bundle for this person stays loose at the start", () => {
  const result = placeNewApps([placed("a", 0), fresh("searxng", 10, ["private-search", "Private Search"])], [], nextId)!;
  assert.deepEqual(result.created, []);
  assert.deepEqual(grid(result), ["app:searxng", "app:a"]);
});

test("a bundle app that arrives later joins its folder, which moves to the front", () => {
  const result = placeNewApps(
    [
      placed("a", 0),
      { ...placed("x", 0), row: { order: 0, folderId: "bundle-kit", isNew: false }, bundleId: "kit" },
      fresh("y", 20, ["kit", "Kit"]),
    ],
    [{ id: "bundle-kit", name: "Kit", order: 1, bundleId: "kit" }], nextId,
  )!;
  assert.deepEqual(grid(result), ["folder:bundle-kit", "app:a"]);
  assert.deepEqual(result.apps.filter((app) => app.folderId === "bundle-kit").sort((p, q) => p.order - q.order).map((app) => app.id), ["x", "y"]);
});

test("a second app of a bundle makes the folder with the first one, still new and loose", () => {
  const result = placeNewApps(
    [
      placed("a", 1),
      { ...placed("first", 0), row: { order: 0, folderId: null, isNew: true }, bundleId: "kit", bundleName: "Kit", registeredAt: 5 },
      fresh("second", 9, ["kit", "Kit"]),
    ],
    [], nextId,
  )!;
  assert.deepEqual(grid(result), ["folder:bundle-kit", "app:a"]);
  assert.deepEqual(result.apps.filter((app) => app.folderId === "bundle-kit").sort((p, q) => p.order - q.order).map((app) => app.id), ["first", "second"]);
});

test("several new things: the newest comes first", () => {
  const result = placeNewApps([placed("a", 0), fresh("old", 1), fresh("newer", 2)], [], nextId)!;
  assert.deepEqual(grid(result), ["app:newer", "app:old", "app:a"]);
});

test("a folder name comes from a shared Market category only", () => {
  assert.equal(sharedCategory(["media", "media"]), "media");
  assert.equal(sharedCategory(["media", "search"]), null);
  assert.equal(sharedCategory(["media", null]), null);
  assert.equal(sharedCategory([]), null);
  assert.equal(manifestCategory({ metadata: { category: "search" } }), "search");
  assert.equal(manifestCategory({ category: "media" }), "media");
  assert.equal(manifestCategory({ metadata: { category: "<b>" } }), null);
  assert.equal(manifestCategory(null), null);
});

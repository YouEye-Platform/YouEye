// All apps in a real browser: the `/embed/launcher` page against a fixture API that checks every save the way the
// real routes do. Dragging (the others make room, arrange mode), a folder forming on another app (named after the
// shared category, opening with its name ready), rename, dragging out of an open folder, into a folder and the
// spring-open, Tidy up with Undo, a new bundle's folder at the start, More by pointer and keyboard, keyboard
// arranging, opening an app, the host's messages, light and dark, a phone, a touch hold and Reduce Motion; the floating
// box over the host's page (where it sits on a computer, a tablet and a phone, the dim that closes it, a folder and the
// message inside it, scrolling while a drag rests at its edge).
// Screenshots go to /tmp/ye538-allapps-shots.
// YOUEYE_BROWSER_TEST=1 node --test tests/all-apps.browser.mjs   (skips without it)
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { skip, withSurface, openPage, iconLooks } from "./browser/harness.mjs";

const SHOTS = "/tmp/ye538-allapps-shots";

const source = `
  import { useEffect, useRef } from "react";
  import LauncherEmbedPage from "@/app/embed/launcher/page";

  const WALL = "linear-gradient(160deg, #fdf3e7 0%, #f7e1da 45%, #e9d9ee 100%)";
  const WALL_DARK = "linear-gradient(160deg, #1d2328 0%, #262130 55%, #18242a 100%)";

  // The host: a dashboard page keeps All apps in a transparent frame and tells it when it is shown.
  function Host() {
    const frame = useRef(null);
    useEffect(() => {
      window.__host = [];
      const onMessage = (event) => window.__host.push(event.data);
      window.addEventListener("message", onMessage);
      window.__show = (open) => frame.current.contentWindow.postMessage({ type: "youeye:overlay-visibility", kind: "launcher", open }, window.location.origin);
      return () => window.removeEventListener("message", onMessage);
    }, []);
    const dark = new URLSearchParams(window.location.search).get("dark") ? "&dark=1" : "";
    return <iframe ref={frame} title="All apps" src={"/?frame=1" + dark} style={{ position: "fixed", inset: 0, width: "100vw", height: "100vh", border: 0, background: "transparent" }} />;
  }

  function Wallpaper() {
    const dark = document.documentElement.classList.contains("dark");
    return <div aria-hidden="true" style={{ position: "fixed", inset: 0, background: dark ? WALL_DARK : WALL }} />;
  }

  // ?dark=1: the dashboard's dark theme (on <html> before the first render).
  if (new URLSearchParams(window.location.search).get("dark")) document.documentElement.classList.add("dark");

  // Without a frame, the page tells itself it is shown (as a host would).
  window.__show = (open) => window.postMessage({ type: "youeye:overlay-visibility", kind: "launcher", open }, window.location.origin);

  function Fixture() {
    const params = new URLSearchParams(window.location.search);
    if (params.get("host")) return <><Wallpaper /><Host /></>;
    return <>{!params.get("frame") && <Wallpaper />}<LauncherEmbedPage /></>;
  }
`;

// ── The fixture box ──
const logo = (fill, shape) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">${shape(fill)}</svg>`)}`;
const disc = (fill) => `<circle cx="24" cy="24" r="20" fill="${fill}"/>`;
const tri = (fill) => `<path d="M24 4 44 42H4z" fill="${fill}"/>`;
const square = (fill) => `<rect x="4" y="4" width="40" height="40" rx="10" fill="${fill}"/><circle cx="24" cy="24" r="9" fill="#fff"/>`;
const leaf = (fill) => `<path d="M8 40C8 18 22 6 42 6c0 22-12 36-34 34z" fill="${fill}"/>`;

function app(id, name, order, extra = {}) {
  return {
    id, name, original_name: name, icon: null, custom_icon_url: null, pinned: false, visible: false, order, launcher_order: order,
    launcher_visible: true, platform: false, folder_id: null, new: false, category: null, installed_at: "2026-06-01T10:00:00Z",
    bundle_id: null, status: "running", version: "1.0.0", subdomain: null, containerUrl: `/app/${id}`, hasSettingsPanel: false,
    url: `/app/${id}`, connect: null, ...extra,
  };
}
const day = (n) => `2026-${String(1 + Math.floor(n / 28)).padStart(2, "0")}-${String(1 + (n % 28)).padStart(2, "0")}T10:00:00Z`;

const APPS = () => [
  app("jellyfin", "Jellyfin", 1, { icon: logo("#8b5cf6", tri), category: "media", installed_at: day(3) }),
  app("immich", "Immich", 2, { icon: logo("#f97316", disc), category: "media", installed_at: day(40) }),
  app("nextcloud", "Nextcloud", 3, { icon: logo("#0082c9", square), category: "productivity", installed_at: day(5) }),
  app("notes", "Notes", 4, { icon: "notebook-pen", category: "productivity", platform: false, installed_at: day(1) }),
  app("vaultwarden", "Vaultwarden", 5, { icon: logo("#1f2937", disc), category: "utilities", installed_at: day(8) }),
  app("actual", "Actual Budget", 6, { icon: logo("#7c3aed", square), category: "productivity", installed_at: day(60) }),
  app("paperless", "Paperless-ngx", 0, { icon: logo("#17541f", leaf), folder_id: "f-papers", category: "productivity", installed_at: day(12) }),
  app("homebox", "Homebox", 1, { icon: "package", folder_id: "f-papers", category: "home", installed_at: day(14) }),
  app("linkwarden", "Linkwarden", 8, { icon: logo("#0f766e", tri), new: true, category: "productivity", installed_at: day(90) }),
  app("sonarr", "Sonarr", 0, { icon: logo("#38bdf8", disc), folder_id: "f-media", category: "downloaders", installed_at: day(20) }),
  app("radarr", "Radarr", 1, { icon: logo("#facc15", disc), folder_id: "f-media", category: "downloaders", installed_at: day(21) }),
  app("bazarr", "Bazarr", 2, { icon: logo("#3b82f6", tri), folder_id: "f-media", category: "downloaders", installed_at: day(22) }),
  app("weather", "Weather", 10, { icon: "cloud-sun", status: "stopped", category: "utilities", installed_at: day(2) }),
  app("navidrome", "Navidrome", 11, { icon: logo("#2563eb", leaf), category: "media", installed_at: day(30) }),
  app("audiobookshelf", "Audiobookshelf", 12, { icon: logo("#b45309", square), category: "media", installed_at: day(31) }),
  app("mealie", "Mealie", 13, { icon: logo("#e11d48", disc), category: "home", installed_at: day(32) }),
  app("homeassistant", "Home Assistant", 14, { icon: logo("#0ea5e9", tri), category: "home", installed_at: day(33) }),
  app("platform-market", "Market", 15, { icon: "store", platform: true, url: "/market", containerUrl: "/market", installed_at: null }),
  app("platform-settings", "Settings", 16, { icon: "settings", platform: true, url: "/settings", containerUrl: "/settings", installed_at: null }),
  app("nourl", "Without a page", 17, { url: null }),
];
const FOLDERS = () => [
  { id: "f-papers", name: "Paperwork", order: 7, bundle_id: null },
  { id: "f-media", name: "Downloads", order: 9, bundle_id: null },
];
const START = [
  "a:jellyfin", "a:immich", "a:nextcloud", "a:notes", "a:vaultwarden", "a:actual", "f:f-papers", "a:linkwarden", "f:f-media",
  "a:weather", "a:navidrome", "a:audiobookshelf", "a:mealie", "a:homeassistant", "a:platform-market", "a:platform-settings",
];
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;

const box = { apps: [], folders: [], pins: [], refused: [], conflictOnce: false };
function reset() {
  box.apps = APPS();
  box.folders = FOLDERS();
  box.pins = [{ kind: "app", id: "jellyfin" }, { kind: "folder", id: "f-media" }];
  box.refused = [];
  box.conflictOnce = false;
}
function drawerJson() {
  return {
    apps: box.apps.map((each) => ({ ...each, pinned: box.pins.some((pin) => pin.kind === "app" && pin.id === each.id) })),
    folders: box.folders.map((folder) => ({ ...folder, pinned: box.pins.some((pin) => pin.kind === "folder" && pin.id === folder.id) })),
    pins: box.pins,
    suggestions: [],
  };
}
/** What PUT /api/v1/apps/launcher/layout checks, then saves. */
function saveLayout(body) {
  const isOrder = (value) => Number.isInteger(value) && value >= 0 && value <= 10_000;
  if (!Array.isArray(body?.folders) || !Array.isArray(body?.layout)) return "missing";
  const folderIds = new Set();
  for (const folder of body.folders) {
    if (typeof folder.id !== "string" || !SAFE_ID.test(folder.id) || typeof folder.name !== "string" || folder.name.trim().length < 1
      || folder.name.trim().length > 80 || !isOrder(folder.order) || folderIds.has(folder.id)) return `folder ${JSON.stringify(folder)}`;
    folderIds.add(folder.id);
  }
  const appIds = new Set();
  for (const item of body.layout) {
    if (typeof item.id !== "string" || !SAFE_ID.test(item.id) || (item.folder_id !== null && !folderIds.has(item.folder_id))
      || !isOrder(item.order) || appIds.has(item.id)) return `item ${JSON.stringify(item)}`;
    appIds.add(item.id);
  }
  if (appIds.size !== box.apps.length || box.apps.some((each) => !appIds.has(each.id))) return 409;
  const used = new Set(body.layout.map((item) => item.folder_id).filter(Boolean));
  if ([...folderIds].some((id) => !used.has(id))) return "empty folder";
  const bundles = new Map(box.folders.map((folder) => [folder.id, folder.bundle_id]));
  box.folders = body.folders.map((folder) => ({ ...folder, name: folder.name.trim(), bundle_id: bundles.get(folder.id) ?? null }));
  for (const item of body.layout) {
    const each = box.apps.find((one) => one.id === item.id);
    each.folder_id = item.folder_id;
    each.launcher_order = item.order;
  }
  box.pins = box.pins.filter((pin) => pin.kind === "app" || folderIds.has(pin.id));
  return null;
}
async function api({ method, path }, body) {
  if (path === "/api/v1/apps/drawer" && method === "GET") return { json: drawerJson() };
  if (path === "/api/v1/apps/launcher/layout" && method === "PUT") {
    await new Promise((done) => setTimeout(done, 40));
    if (box.conflictOnce) { box.conflictOnce = false; return { status: 409, json: { error: "Apps changed; reload the launcher" } }; }
    const refused = saveLayout(body);
    if (refused === 409) return { status: 409, json: { error: "Apps changed; reload the launcher" } };
    if (refused) { box.refused.push(refused); return { status: 400, json: { error: refused } }; }
    return { json: { ok: true } };
  }
  if (path === "/api/v1/apps/drawer/pins" && method === "PUT") {
    if (!Array.isArray(body?.pins) || body.pins.some((pin) => !["app", "folder"].includes(pin.kind))) { box.refused.push("pins"); return { status: 400, json: {} }; }
    box.pins = body.pins;
    return { json: drawerJson() };
  }
  if (/^\/api\/v1\/apps\/[^/]+\/opened$/.test(path) && method === "POST") return { json: { ok: true } };
  return undefined;
}

// ── Helpers ──
const grid = (page) => page.evaluate(() => [...document.querySelectorAll('[data-zone-list="grid"] > [data-flip-key]')].map((el) => el.dataset.flipKey));
const inFolder = (page) => page.evaluate(() => [...document.querySelectorAll('[data-zone-list="folder"] > [data-flip-key]')].map((el) => el.dataset.flipKey));
const layoutPuts = (calls) => calls.filter((call) => call.method === "PUT" && call.path === "/api/v1/apps/launcher/layout");
/** The saved grid as keys, from the last layout PUT (folders and loose apps by order). */
function savedGrid(body) {
  const entries = [
    ...body.layout.filter((item) => item.folder_id === null).map((item) => ({ key: `a:${item.id}`, order: item.order })),
    ...body.folders.map((folder) => ({ key: `f:${folder.id}`, order: folder.order })),
  ];
  return entries.sort((a, b) => a.order - b.order).map((entry) => entry.key).filter((key) => key !== "a:nourl");
}
const members = (body, folderId) => body.layout.filter((item) => item.folder_id === folderId).sort((a, b) => a.order - b.order).map((item) => item.id);
const tileSel = (key, zone = "grid") => `[data-zone="${zone}"][data-flip-key="${key}"]`;
const plate = (page, key, zone = "grid") => page.locator(`${tileSel(key, zone)} [data-plate]`).first();
const centre = async (locator) => { const b = await locator.boundingBox(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; };
const settle = (page, ms = 500) => page.waitForTimeout(ms);
async function shot(page, name) { await page.screenshot({ path: `${SHOTS}/${name}.png` }); }
async function ready(page) {
  await page.waitForFunction(() => document.querySelector('[data-zone-list="grid"] > [data-flip-key]'));
  await settle(page, 400);
}
const moving = (page, selector) => page.evaluate((s) => [...document.querySelectorAll(s)].some((el) => el.getAnimations().some((a) => a.playState === "running")), selector);
const lifted = (page) => page.evaluate(() => [...document.body.children].some((el) => el.style.zIndex === "2147483000"));

/** A person's drag: press, wait, move in steps, rest; let go unless `release` is false. */
async function dragTo(page, from, to, { release = true, rest = 400, steps = 14 } = {}) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.waitForTimeout(90);
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps);
    await page.waitForTimeout(16);
  }
  await page.waitForTimeout(rest);
  if (release) { await page.mouse.up(); await settle(page, 600); }
}
/** Moves the held pointer on to `to` in steps. */
const glide = (page, to, steps = 12) => page.mouse.move(to.x, to.y, { steps });
/** Waits until nothing matches (a closing layer's copy no longer counts). */
const gone = (page, selector) => page.waitForFunction((s) => !document.querySelector(s), selector, { timeout: 4000 });
/** While dragging: moves on to a tile's icon where it is now (the grid may have moved on the way), until it stays. */
async function aimAt(page, key) {
  for (let i = 0; i < 4; i++) {
    const at = await centre(plate(page, key));
    await page.mouse.move(at.x, at.y, { steps: 4 });
    await page.waitForTimeout(220);
    const now = await centre(plate(page, key));
    if (Math.abs(now.x - at.x) < 2 && Math.abs(now.y - at.y) < 2) return;
  }
}
/** The point between two tiles' icons (where a drop reorders rather than makes a folder). */
async function gap(page, leftKey, rightKey) {
  const a = await plate(page, leftKey).boundingBox();
  const b = await plate(page, rightKey).boundingBox();
  return { x: (a.x + a.width + b.x) / 2, y: a.y + a.height / 2 };
}

test("All apps", { skip, timeout: 420_000 }, async (t) => {
  mkdirSync(SHOTS, { recursive: true });
  await withSurface({ source, api }, async ({ browser, origin, calls }) => {
    const fresh = async ({ more = 0, ...options } = {}, change = null) => {
      reset();
      change?.();
      for (let i = 0; i < more; i++) box.apps.push(app(`extra${i}`, `Extra ${i}`, 20 + i, { icon: logo("#64748b", disc) }));
      calls.length = 0;
      const opened = await openPage(browser, origin, options);
      await ready(opened.page);
      return opened;
    };
    const done = async ({ page, errors }) => {
      assert.deepEqual(errors, [], "no page errors");
      assert.deepEqual(box.refused, [], "every save is one the server takes");
      await page.context().close();
    };

    await t.test("shows every app and folder in the person's order, icons loaded, apps without a page left out", async () => {
      const opened = await fresh();
      const { page } = opened;
      assert.deepEqual(await grid(page), START);
      const icons = await page.evaluate(() => [...document.querySelectorAll('[data-zone-list="grid"] img')].map((img) => img.complete && img.naturalWidth > 0));
      assert.ok(icons.length >= 10 && icons.every(Boolean), "every picture icon loads");
      assert.equal(await page.locator('[data-flip-key="a:nourl"]').count(), 0);
      // The folder shows its apps' icons; the stopped app says so; the new app has its dot.
      assert.equal(await page.locator(`${tileSel("f:f-media")} [data-mini]`).count(), 3);
      assert.match(await page.locator(tileSel("a:weather")).textContent(), /Stopped/);
      assert.equal(await page.getByRole("button", { name: "Linkwarden, new" }).count(), 1);
      assert.equal(await page.getByRole("button", { name: "Downloads, folder, 3 apps, in the drawer" }).count(), 1);
      await shot(page, "01-desktop-light");
      await done(opened);
    });

    await t.test("a drag reorders while it is held (the others make room), starts arrange mode, and the drop is saved", async () => {
      const opened = await fresh();
      const { page } = opened;
      const from = await centre(plate(page, "a:jellyfin"));
      const to = await gap(page, "a:notes", "a:vaultwarden");
      await dragTo(page, from, to, { release: false, rest: 60 });
      assert.ok(await lifted(page), "the icon is lifted");
      await page.waitForTimeout(160);
      assert.ok(await moving(page, '[data-zone-list="grid"] > li'), "the others make room");
      await settle(page, 400);
      assert.deepEqual((await grid(page)).slice(0, 5), ["a:immich", "a:nextcloud", "a:notes", "a:jellyfin", "a:vaultwarden"]);
      assert.equal(await page.locator(`${tileSel("a:jellyfin")}[data-placeholder]`).count(), 1, "its place stays open");
      await shot(page, "02-drag-reorder");
      await page.mouse.up();
      await settle(page, 700);
      assert.equal(await lifted(page), false);
      assert.equal(await page.locator("[data-arrange-done]").count(), 1, "arrange mode: Done");
      const wiggle = await page.evaluate(() => [...document.querySelectorAll(".ye-jiggle")].map((el) => getComputedStyle(el).animationName));
      assert.ok(wiggle.length >= 10 && wiggle.every((name) => name !== "none"), "the icons wiggle");
      const put = layoutPuts(calls).at(-1);
      assert.ok(put, "the drop is saved");
      assert.deepEqual(savedGrid(put.body).slice(0, 5), ["a:immich", "a:nextcloud", "a:notes", "a:jellyfin", "a:vaultwarden"]);
      assert.equal(put.body.layout.length, box.apps.length, "every app, platform apps and apps without a page included");
      await shot(page, "03-arrange");
      await page.locator("[data-arrange-done]").click();
      await settle(page, 300);
      assert.equal(await page.locator(".ye-jiggle").count(), 0, "Done ends arrange mode");
      await done(opened);
    });

    await t.test("resting on another app forms a folder named after their category; it opens with the name ready, rename saves", async () => {
      const opened = await fresh();
      const { page } = opened;
      const from = await centre(plate(page, "a:navidrome"));
      const target = await centre(plate(page, "a:jellyfin"));
      await dragTo(page, from, target, { release: false, rest: 30, steps: 6 });
      await aimAt(page, "a:jellyfin");
      await page.waitForSelector(`${tileSel("a:jellyfin")}[data-target="merge"]`, { timeout: 3000 }); // the target shows a folder forming
      await page.waitForTimeout(250);
      await shot(page, "04-folder-forming");
      await page.mouse.up();
      await page.waitForTimeout(1200);
      const keys = await grid(page);
      assert.match(keys[0], /^f:f-/, "a folder takes the target's place");
      assert.equal(keys.includes("a:navidrome") || keys.includes("a:jellyfin"), false);
      const panel = page.locator("[data-folder-panel]");
      assert.equal(await panel.count(), 1, "the new folder opens");
      const input = page.locator("[data-folder-name-input]");
      assert.equal(await input.inputValue(), "Media", "named after the shared category");
      assert.deepEqual(await page.evaluate(() => {
        const el = document.activeElement;
        return [el?.hasAttribute("data-folder-name-input"), el?.selectionStart, el?.selectionEnd];
      }), [true, 0, 5], "the name is selected");
      assert.deepEqual(await inFolder(page), ["a:jellyfin", "a:navidrome"]);
      let put = layoutPuts(calls).at(-1);
      const folderId = keys[0].slice(2);
      assert.deepEqual(members(put.body, folderId), ["jellyfin", "navidrome"]);
      assert.equal(put.body.folders.find((folder) => folder.id === folderId).name, "Media");
      await shot(page, "05-new-folder-open");
      await page.keyboard.type("Music");
      await page.keyboard.press("Enter");
      await settle(page, 400);
      assert.equal(await page.locator("[data-folder-name]").textContent(), "Music");
      assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute("data-folder-name")), true, "focus stays on the folder's name");
      put = layoutPuts(calls).at(-1);
      assert.equal(put.body.folders.find((folder) => folder.id === folderId).name, "Music");
      // Rename again by clicking the name.
      await page.locator("[data-folder-name]").click();
      await page.keyboard.type("Listening");
      await page.keyboard.press("Enter");
      await settle(page, 300);
      assert.equal(layoutPuts(calls).at(-1).body.folders.find((folder) => folder.id === folderId).name, "Listening");
      await page.keyboard.press("Escape");
      await gone(page, "[data-folder-panel]"); // Escape closes the folder
      await done(opened);
    });

    await t.test("dragging an app out of an open folder closes it and the app lands in the grid", async () => {
      const opened = await fresh();
      const { page } = opened;
      await page.locator(`${tileSel("f:f-media")} [data-tile-button]`).click();
      await settle(page, 700);
      assert.deepEqual(await inFolder(page), ["a:sonarr", "a:radarr", "a:bazarr"]);
      await shot(page, "06-folder-open");
      const from = await centre(plate(page, "a:sonarr", "folder"));
      const box1 = await page.locator("[data-folder-panel]").boundingBox();
      await dragTo(page, from, { x: box1.x + box1.width / 2, y: box1.y + box1.height + 120 }, { release: false, rest: 700 });
      await gone(page, "[data-folder-panel]"); // the folder closes
      assert.ok((await grid(page)).includes("a:sonarr"), "the app is in the grid");
      await shot(page, "07-dragged-out");
      const spot = await gap(page, "a:immich", "a:nextcloud");
      await glide(page, spot);
      await page.mouse.move(spot.x, spot.y);
      await page.waitForTimeout(500);
      await page.mouse.up();
      await settle(page, 700);
      const keys = await grid(page);
      assert.deepEqual(keys.slice(0, 3), ["a:jellyfin", "a:immich", "a:sonarr"]);
      const put = layoutPuts(calls).at(-1);
      assert.deepEqual(members(put.body, "f-media"), ["radarr", "bazarr"]);
      assert.deepEqual(savedGrid(put.body).slice(0, 3), ["a:jellyfin", "a:immich", "a:sonarr"]);
      await done(opened);
    });

    await t.test("resting on a folder makes it bigger and drops in; longer opens it (spring-open)", async () => {
      const opened = await fresh();
      const { page } = opened;
      // Into: rest briefly, let go.
      let from = await centre(plate(page, "a:vaultwarden"));
      let folder = await centre(plate(page, "f:f-papers"));
      await dragTo(page, from, folder, { release: false, rest: 0, steps: 5 });
      await page.waitForSelector(`${tileSel("f:f-papers")}[data-target="into"]`, { timeout: 3000 }); // the folder grows to take it
      await page.mouse.up(); // before it springs open
      await page.waitForTimeout(80);
      await shot(page, "08-into-folder");
      await settle(page, 800);
      assert.equal(await page.locator(tileSel("a:vaultwarden")).count(), 0);
      assert.deepEqual(members(layoutPuts(calls).at(-1).body, "f-papers"), ["paperless", "homebox", "vaultwarden"]);
      assert.equal(await page.locator(`${tileSel("f:f-papers")} [data-mini]`).count(), 3);
      // Spring-open: rest longer, the folder opens under the pointer with the app inside; let go there.
      from = await centre(plate(page, "a:mealie"));
      folder = await centre(plate(page, "f:f-papers"));
      await dragTo(page, from, folder, { release: false, rest: 30, steps: 5 });
      await aimAt(page, "f:f-papers");
      await page.waitForSelector("[data-folder-panel]", { timeout: 4000 }); // the folder springs open
      await page.waitForTimeout(500);
      assert.ok((await inFolder(page)).includes("a:mealie"));
      await shot(page, "09-spring-open");
      const inside = await centre(page.locator('[data-zone-list="folder"]'));
      await glide(page, inside);
      await page.mouse.move(inside.x, inside.y + 4);
      await page.waitForTimeout(400);
      await page.mouse.up();
      await settle(page, 700);
      // It stays where it was let go inside the folder.
      assert.deepEqual(members(layoutPuts(calls).at(-1).body, "f-papers").sort(), ["homebox", "mealie", "paperless", "vaultwarden"]);
      assert.equal(await page.locator(tileSel("a:mealie")).count(), 0);
      await done(opened);
    });

    await t.test("Tidy up: A to Z, Newest first and By category, each undone from its message", async () => {
      const opened = await fresh();
      const { page } = opened;
      const tidy = async (item) => {
        await page.locator("[data-tidy]").click();
        await settle(page, 250);
        await page.locator(`[data-menu-item="${item}"]`).click();
        await page.waitForTimeout(120);
        assert.ok(await moving(page, '[data-zone-list="grid"] > li'), "the tiles move to their places");
        await settle(page, 700);
      };
      const undo = async () => {
        await page.locator("[data-message-action]").click();
        await settle(page, 700);
        assert.deepEqual(await grid(page), START, "Undo puts everything back");
        assert.deepEqual(savedGrid(layoutPuts(calls).at(-1).body), START, "and saves it");
      };
      await page.locator("[data-tidy]").click();
      await settle(page, 300);
      await shot(page, "10-tidy-menu");
      await page.keyboard.press("Escape");
      await tidy("az");
      const az = await grid(page);
      assert.deepEqual(az.slice(0, 2), ["f:f-media", "f:f-papers"], "folders first, A to Z");
      const names = await page.evaluate(() => [...document.querySelectorAll('[data-zone-list="grid"] > [data-flip-key^="a:"]')].map((el) => el.textContent.replace(/Stopped|in the drawer/g, "").trim()));
      assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" })));
      assert.deepEqual(savedGrid(layoutPuts(calls).at(-1).body), az);
      assert.match(await page.getByRole("status").textContent(), /Sorted A to Z\./);
      await shot(page, "11-tidy-az");
      await undo();
      await tidy("newest");
      const newest = await grid(page);
      assert.deepEqual(newest.slice(0, 4), ["f:f-media", "f:f-papers", "a:linkwarden", "a:actual"]);
      await undo();
      await tidy("category");
      const byCategory = await grid(page);
      const made = byCategory.filter((key) => key.startsWith("f:") && !["f:f-media", "f:f-papers"].includes(key));
      assert.equal(made.length, 2, "a folder for media and one for productivity (home and utilities have two apps each)");
      const madeNames = await page.evaluate((keys) => keys.map((key) => document.querySelector(`[data-flip-key="${key}"]`).textContent.trim()), made);
      assert.deepEqual(madeNames.sort(), ["Media", "Productivity"]);
      const put = layoutPuts(calls).at(-1).body;
      const media = put.folders.find((folder) => folder.name === "Media");
      assert.deepEqual(members(put, media.id), ["jellyfin", "immich", "navidrome", "audiobookshelf"]);
      await shot(page, "12-tidy-category");
      await undo();
      // Ctrl+Z undoes too while the message shows.
      await tidy("az");
      await page.keyboard.press("Control+z");
      await settle(page, 700);
      assert.deepEqual(await grid(page), START);
      await done(opened);
    });

    await t.test("a newly installed bundle's folder shows at the start when the page is shown again", async () => {
      const opened = await fresh();
      const { page } = opened;
      box.apps.forEach((each) => { each.launcher_order += 1; });
      box.folders.forEach((folder) => { folder.order += 1; });
      box.folders.push({ id: "bundle-private-search", name: "Private Search", order: 0, bundle_id: "private-search" });
      box.apps.push(
        app("searxng", "SearXNG", 0, { icon: logo("#3050ff", disc), folder_id: "bundle-private-search", category: "search", bundle_id: "private-search" }),
        app("search", "Search", 1, { icon: "search", folder_id: "bundle-private-search", category: "search", bundle_id: "private-search" }),
      );
      await page.evaluate(() => { window.__show(false); window.__show(true); });
      await page.waitForTimeout(150);
      assert.ok(await moving(page, '[data-flip-key="f:bundle-private-search"]'), "it comes in with a movement");
      await settle(page, 700);
      assert.deepEqual((await grid(page)).slice(0, 2), ["f:bundle-private-search", "a:jellyfin"]);
      await page.locator(`${tileSel("f:bundle-private-search")} [data-tile-button]`).click();
      await settle(page, 700);
      assert.match(await page.locator("[data-folder-panel]").textContent(), /Installed together/);
      await shot(page, "13-bundle-folder");
      await done(opened);
    });

    await t.test("More by hover and right-click: pin, move to a folder, new folder, take out, remove folder, app settings", async () => {
      const opened = await fresh();
      const { page } = opened;
      await page.locator(tileSel("a:notes")).hover();
      await settle(page, 200);
      const more = page.locator(`${tileSel("a:notes")} [data-more]`);
      assert.equal(await more.isVisible(), true, "More shows on hover");
      await more.click();
      await settle(page, 300);
      const labels = await page.locator("[role=menu] [role=menuitem]").allTextContents();
      assert.deepEqual(labels, ["Open", "Pin to drawer", "Paperwork", "Downloads", "New folder", "Arrange apps", "App settings"]);
      await shot(page, "14-more-menu");
      await page.locator('[data-menu-item="pin"]').click();
      await settle(page, 300);
      const pinPut = calls.filter((call) => call.path === "/api/v1/apps/drawer/pins").at(-1);
      assert.deepEqual(pinPut.body.pins, [{ kind: "app", id: "jellyfin" }, { kind: "folder", id: "f-media" }, { kind: "app", id: "notes" }], "pinned at the end");
      // Right-click: menu at the pointer; Move to folder.
      await page.locator(`${tileSel("a:immich")} [data-plate]`).click({ button: "right" });
      await settle(page, 300);
      await page.locator('[data-menu-item="to:f-papers"]').click();
      await settle(page, 700);
      assert.deepEqual(members(layoutPuts(calls).at(-1).body, "f-papers"), ["paperless", "homebox", "immich"]);
      // New folder from the menu: it opens with "New folder" selected.
      await page.locator(`${tileSel("a:actual")} [data-plate]`).click({ button: "right" });
      await page.locator('[data-menu-item="new-folder"]').click();
      await settle(page, 1200);
      assert.equal(await page.locator("[data-folder-name-input]").inputValue(), "New folder");
      await page.keyboard.type("Money");
      await page.keyboard.press("Enter");
      await settle(page, 300);
      const moneyPut = layoutPuts(calls).at(-1).body;
      const money = moneyPut.folders.find((folder) => folder.name === "Money");
      assert.deepEqual(members(moneyPut, money.id), ["actual"]);
      await page.locator("[data-folder-pin]").click(); // pinned; it goes away below with its last app
      await settle(page, 300);
      // Take out of folder from inside it: the last app leaves, the folder goes.
      await page.locator(`${tileSel("a:actual", "folder")} [data-plate]`).click({ button: "right" });
      await page.locator('[data-menu-item="take-out"]').click();
      await settle(page, 900);
      await gone(page, "[data-folder-panel]");
      assert.equal(layoutPuts(calls).at(-1).body.folders.some((folder) => folder.name === "Money"), false);
      // Remove a folder: its apps stay, in its place.
      await page.locator(`${tileSel("f:f-media")} [data-plate]`).click({ button: "right" });
      const folderLabels = await page.locator("[role=menu] [role=menuitem]").allTextContents();
      assert.deepEqual(folderLabels, ["Open", "Take folder out of drawer", "Rename", "Remove folder"]);
      await page.locator('[data-menu-item="remove"]').click();
      await settle(page, 700);
      const keys = await grid(page);
      const at = keys.indexOf("a:sonarr");
      assert.deepEqual(keys.slice(at, at + 3), ["a:sonarr", "a:radarr", "a:bazarr"]);
      assert.equal(await page.evaluate(() => document.activeElement?.closest("[data-flip-key]")?.dataset.flipKey), "a:sonarr", "focus goes to where the folder's apps are now");
      // Folders that went away are out of the drawer too: the next pin change sends only what exists.
      await page.locator(`${tileSel("a:vaultwarden")} [data-plate]`).click({ button: "right" });
      await page.locator('[data-menu-item="pin"]').click();
      await settle(page, 400);
      assert.deepEqual(calls.filter((call) => call.path === "/api/v1/apps/drawer/pins").at(-1).body.pins,
        [{ kind: "app", id: "jellyfin" }, { kind: "app", id: "notes" }, { kind: "app", id: "vaultwarden" }]);
      // App settings goes to the app's settings page (none for platform apps).
      await page.locator(`${tileSel("a:platform-market")} [data-plate]`).click({ button: "right" });
      assert.equal(await page.locator('[data-menu-item="settings"]').count(), 0);
      await page.keyboard.press("Escape");
      await page.locator(`${tileSel("a:nextcloud")} [data-plate]`).click({ button: "right" });
      await Promise.all([page.waitForURL(/\/settings\/apps\/nextcloud$/), page.locator('[data-menu-item="settings"]').click()]);
      await done(opened);
    });

    await t.test("keyboard: arrows move focus, the menu key and Shift+F10 open More, Space arranges, rename and pin by keys", async () => {
      const opened = await fresh();
      const { page } = opened;
      const focused = () => page.evaluate(() => document.activeElement?.closest("[data-flip-key]")?.dataset.flipKey ?? document.activeElement?.getAttribute("data-menu-item") ?? document.activeElement?.tagName);
      await page.locator(`${tileSel("a:jellyfin")} [data-tile-button]`).focus();
      await page.keyboard.press("ArrowRight");
      assert.equal(await focused(), "a:immich");
      await page.keyboard.press("ArrowDown");
      const below = await focused();
      assert.notEqual(below, "a:immich");
      await page.keyboard.press("Home");
      assert.equal(await focused(), "a:jellyfin");
      await page.keyboard.press("ContextMenu");
      await settle(page, 250);
      assert.equal(await focused(), "open", "the menu key opens More with the first item focused");
      await page.keyboard.press("ArrowDown");
      assert.equal(await focused(), "pin");
      await shot(page, "15-keyboard-menu");
      await page.keyboard.press("Escape");
      await settle(page, 200);
      assert.equal(await focused(), "a:jellyfin", "Escape closes the menu and gives focus back");
      // Shift+F10 → Arrange apps, then Space, arrows, Space.
      await page.keyboard.press("Shift+F10");
      await settle(page, 250);
      await page.locator('[data-menu-item="arrange"]').focus();
      await page.keyboard.press("Enter");
      await settle(page, 300);
      assert.equal(await page.locator("[data-arrange-done]").count(), 1);
      await page.locator(`${tileSel("a:jellyfin")} [data-tile-button]`).focus();
      await page.keyboard.press("Space");
      assert.equal(await page.locator(`${tileSel("a:jellyfin")} [data-tile-button][aria-pressed=true]`).count(), 1);
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("ArrowRight");
      await settle(page, 400);
      assert.deepEqual((await grid(page)).slice(0, 3), ["a:immich", "a:nextcloud", "a:jellyfin"]);
      assert.equal(await focused(), "a:jellyfin", "focus stays on the moving app");
      assert.match(await page.locator("[aria-live=assertive]").textContent(), /Jellyfin, place 3 of/);
      await shot(page, "16-keyboard-arrange");
      await page.keyboard.press("Space");
      await settle(page, 300);
      assert.deepEqual(savedGrid(layoutPuts(calls).at(-1).body).slice(0, 3), ["a:immich", "a:nextcloud", "a:jellyfin"]);
      // Escape puts a picked-up app back.
      await page.keyboard.press("Space");
      await page.keyboard.press("ArrowLeft");
      await settle(page, 300);
      await page.keyboard.press("Escape");
      await settle(page, 400);
      assert.deepEqual((await grid(page)).slice(0, 3), ["a:immich", "a:nextcloud", "a:jellyfin"]);
      await page.keyboard.press("Escape"); // ends arrange mode
      await settle(page, 300);
      assert.equal(await page.locator("[data-arrange-done]").count(), 0);
      // Rename a folder by keys.
      await page.locator(`${tileSel("f:f-papers")} [data-tile-button]`).focus();
      await page.keyboard.press("Shift+F10");
      await settle(page, 200);
      await page.locator('[data-menu-item="rename"]').focus();
      await page.keyboard.press("Enter");
      await settle(page, 800);
      await page.keyboard.type("Papers");
      await page.keyboard.press("Enter");
      await settle(page, 300);
      assert.equal(layoutPuts(calls).at(-1).body.folders.find((folder) => folder.id === "f-papers").name, "Papers");
      // Pin the folder with the panel's button, by keys.
      await page.locator("[data-folder-pin]").focus();
      await page.keyboard.press("Enter");
      await settle(page, 300);
      assert.deepEqual(calls.filter((call) => call.path === "/api/v1/apps/drawer/pins").at(-1).body.pins.at(-1), { kind: "folder", id: "f-papers" });
      assert.equal(await page.locator("[data-folder-pin]").getAttribute("aria-pressed"), "true");
      await page.keyboard.press("Escape");
      await settle(page, 600);
      assert.equal(await focused(), "f:f-papers", "closing the folder gives focus back to its tile");
      // Move an app to a folder by keys.
      await page.locator(`${tileSel("a:notes")} [data-tile-button]`).focus();
      await page.keyboard.press("Shift+F10");
      await settle(page, 200);
      await page.locator('[data-menu-item="to:f-media"]').focus();
      await page.keyboard.press("Enter");
      await settle(page, 600);
      assert.deepEqual(members(layoutPuts(calls).at(-1).body, "f-media"), ["sonarr", "radarr", "bazarr", "notes"]);
      await done(opened);
    });

    await t.test("opening an app records it and goes there; search finds apps and Market apps", async () => {
      const opened = await fresh();
      const { page } = opened;
      const search = page.getByRole("searchbox", { name: "Search apps" });
      await search.fill("med");
      await settle(page, 300);
      const hits = await page.evaluate(() => [...document.querySelectorAll('[data-zone-list="search"] > [data-flip-key]')].map((el) => el.dataset.flipKey));
      assert.deepEqual(hits, ["a:audiobookshelf", "a:immich", "a:jellyfin", "a:navidrome"], "by name or category, A to Z");
      await shot(page, "17-search");
      await search.fill("zzz");
      await settle(page, 200);
      assert.match(await page.locator("[data-all-apps]").textContent(), /No apps match “zzz”\.\s*Look in the Market/);
      await page.keyboard.press("Escape");
      assert.equal(await search.inputValue(), "", "Escape clears the search first");
      await Promise.all([
        page.waitForURL(/\/app\/jellyfin$/),
        page.locator(`${tileSel("a:jellyfin")} [data-tile-button]`).click(),
      ]);
      assert.ok(calls.some((call) => call.method === "POST" && call.path === "/api/v1/apps/jellyfin/opened"), "the open is recorded");
      await done(opened);
    });

    await t.test("in its frame: Escape asks the host to close, Ctrl+K asks for the drawer search, hiding resets the page", async () => {
      reset();
      calls.length = 0;
      const opened = await openPage(browser, origin, { path: "/?host=1" });
      const { page } = opened;
      const frame = page.frames().find((each) => each.url().includes("frame=1"));
      await frame.waitForSelector('[data-zone-list="grid"] > [data-flip-key]');
      await settle(page, 400);
      await page.evaluate(() => window.__show(true));
      await settle(page, 600);
      assert.equal(await frame.evaluate(() => document.activeElement?.type), "search", "the search takes focus with a mouse");
      await shot(page, "18-framed-on-wallpaper");
      await frame.locator("input[type=search]").fill("jelly");
      await page.keyboard.press("Control+k");
      await settle(page, 200);
      assert.deepEqual(await page.evaluate(() => window.__host.at(-1)), { type: "youeye:overlay-command", command: "open-drawer", focus: "search" });
      await frame.locator("input[type=search]").fill("");
      await frame.locator(`${tileSel("a:jellyfin")} [data-tile-button]`).focus();
      await page.keyboard.press("Escape");
      await settle(page, 700); // the box closes first, then asks the host
      assert.deepEqual(await page.evaluate(() => window.__host.at(-1)), { type: "youeye:close" });
      await page.evaluate(() => window.__show(true));
      await settle(page, 600);
      await frame.locator(`${tileSel("f:f-media")} [data-tile-button]`).click();
      await settle(page, 600);
      await frame.locator("[data-tidy]").count();
      await page.evaluate(() => window.__show(false));
      await settle(page, 600);
      await gone(frame, "[data-folder-panel]"); // hidden: the open folder closes
      await page.evaluate(() => window.__show(true));
      await settle(page, 600);
      await page.evaluate(() => { window.__host.length = 0; });
      await frame.locator("[data-close]").click();
      await page.waitForFunction(() => window.__host.some((each) => each.type === "youeye:close"), null, { timeout: 3000 });
      await done(opened);
    });

    // ── The floating box ──
    /** All apps in its host's frame on the wallpaper, shown; returns the frame too. */
    const framed = async (options = {}) => {
      reset();
      calls.length = 0;
      const opened = await openPage(browser, origin, { ...options, path: `/?host=1${options.dark ? "&dark=1" : ""}` });
      const frame = opened.page.frames().find((each) => each.url().includes("frame=1"));
      await frame.waitForSelector('[data-zone-list="grid"] > [data-flip-key]');
      await settle(opened.page, 300);
      await opened.page.evaluate(() => window.__show(true));
      await settle(opened.page, 700);
      return { ...opened, frame };
    };
    const rectOf = (where, selector) => where.evaluate((s) => {
      const r = document.querySelector(s)?.getBoundingClientRect();
      return r && { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom) };
    }, selector);
    const closes = (page) => page.evaluate(() => window.__host.filter((each) => each.type === "youeye:close").length);

    await t.test("the box sits below the host's header on a computer and a tablet, over the phone bar on a phone, with the page around it", async () => {
      const sizes = [
        { name: "computer", width: 1440, height: 900, box: { left: 132, top: 68, right: 1308, bottom: 880 }, radius: "28px" },
        { name: "tablet", width: 1024, height: 768, box: { left: 20, top: 64, right: 1004, bottom: 748 }, radius: "28px" },
        { name: "phone", width: 390, height: 844, mobile: true, box: { left: 8, top: 8, right: 382, bottom: 836 }, radius: "22px" },
      ];
      for (const size of sizes) {
        for (const dark of [false, true]) {
          const opened = await framed({ width: size.width, height: size.height, mobile: size.mobile, dark });
          const { page, frame } = opened;
          assert.deepEqual(await rectOf(frame, "[data-all-apps-box]"), size.box, `${size.name}: where the box sits`);
          const look = await frame.evaluate(() => {
            const root = document.querySelector("[data-all-apps]");
            const box = document.querySelector("[data-all-apps-box]");
            const material = box.querySelector(":scope > [aria-hidden]");
            return {
              root: [getComputedStyle(root).backgroundColor, getComputedStyle(root).backdropFilter],
              dim: getComputedStyle(document.querySelector("[data-all-apps-dim]")).backgroundColor,
              radius: getComputedStyle(box).borderTopLeftRadius,
              transform: getComputedStyle(box).transform,
              filter: getComputedStyle(box).backdropFilter,
              moving: box.getAnimations().length,
              material: [getComputedStyle(material).backgroundColor, getComputedStyle(material).backdropFilter],
              dark: document.documentElement.classList.contains("dark"),
            };
          });
          assert.deepEqual(look.root, ["rgba(0, 0, 0, 0)", "none"], "nothing covers the host's page but the dim");
          assert.match(look.dim, dark ? /^(rgba\(0, 0, 0, 0\.36\)|oklab\(0 0 0 \/ 0\.36\))$/ : /^(rgba\(0, 0, 0, 0\.16\)|oklab\(0 0 0 \/ 0\.16\))$/, "a light dim");
          assert.equal(look.radius, size.radius);
          assert.equal(look.transform, "none", "the open ends with no transform on the box");
          assert.equal(look.filter, "none", "no blur on the box itself (menus are placed against the window)");
          assert.equal(look.moving, 0);
          assert.match(look.material[1], /blur\(30px\)/, "the drawer's material");
          assert.equal(look.dark, dark);
          await shot(page, `30-box-${size.name}-${dark ? "dark" : "light"}`);
          await done(opened);
        }
      }
    });

    await t.test("the box opens from 96 %, a click on the dim closes it after its movement, a click in the box does not, Escape closes", async () => {
      reset();
      calls.length = 0;
      const opened = await openPage(browser, origin, { path: "/?host=1" });
      const { page } = opened;
      const frame = page.frames().find((each) => each.url().includes("frame=1"));
      await frame.waitForSelector('[data-zone-list="grid"] > [data-flip-key]');
      await settle(page, 300);
      await page.evaluate(() => window.__show(true));
      const opening = await frame.evaluate(() => document.querySelector("[data-all-apps-box]").getAnimations().map((a) => a.effect.getKeyframes().map((k) => `${Number(k.opacity)} ${k.transform}`)));
      assert.equal(opening.length, 1);
      assert.match(opening[0].join(" → "), /^0 scale\(0?\.96\) → 1 none$/, "from 96 % and transparent");
      assert.equal(await frame.evaluate(() => document.querySelector("[data-all-apps-dim]").getAnimations().length), 1, "the dim fades in");
      await settle(page, 700);
      const box = await rectOf(frame, "[data-all-apps-box]");
      await page.mouse.click(box.left + 300, box.top + 30); // the header, between the title and the search
      await page.mouse.click(box.left + 300, box.bottom - 30); // the grid's empty end
      await settle(page, 700);
      assert.equal(await closes(page), 0, "a click in the box does not close it");
      await page.mouse.click(40, 450); // the dim
      await settle(page, 60);
      assert.equal(await closes(page), 0, "the box plays its movement first");
      assert.ok(await frame.evaluate(() => document.querySelector("[data-all-apps-box]").getAnimations().length === 1), "the box is closing");
      await page.waitForFunction(() => window.__host.some((each) => each.type === "youeye:close"), null, { timeout: 3000 });
      assert.equal(await closes(page), 1);
      await page.evaluate(() => window.__show(false));
      await settle(page, 600);
      assert.equal(await frame.evaluate(() => document.querySelector("[data-all-apps-box]").getAnimations().length), 0, "the box is back (unseen) for the next open");
      await page.evaluate(() => window.__show(true));
      await settle(page, 700);
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => window.__host.filter((each) => each.type === "youeye:close").length === 2, null, { timeout: 3000 });
      // A host that never says it hides the page: the box comes back by itself.
      await settle(page, 600);
      assert.equal(await frame.evaluate(() => document.querySelector("[data-all-apps-box]").getAnimations().length), 0);
      // An open folder: a click outside the box closes the folder only.
      await page.evaluate(() => window.__show(true));
      await settle(page, 700);
      await frame.locator(`${tileSel("f:f-media")} [data-tile-button]`).click();
      await settle(page, 700);
      await page.mouse.click(40, 450);
      await gone(frame, "[data-folder-panel]");
      await settle(page, 700);
      assert.equal(await closes(page), 2, "the dim closes the folder first");
      // The host hides the page while the box is closing (it shows something else): no late close for it.
      await page.keyboard.press("Escape");
      await settle(page, 60);
      await page.evaluate(() => window.__show(false));
      await settle(page, 1000);
      assert.equal(await closes(page), 2, "no close after the host hid the page");
      assert.equal(await frame.evaluate(() => document.querySelector("[data-all-apps-box]").getAnimations().length), 0, "the box is back for the next open");
      await done(opened);
    });

    await t.test("an open folder and the message with Undo stay inside the box; menus are placed against the window", async () => {
      const opened = await fresh();
      const { page } = opened;
      const box = await rectOf(page, "[data-all-apps-box]");
      await page.locator(`${tileSel("f:f-media")} [data-tile-button]`).click();
      await settle(page, 700);
      assert.deepEqual(await rectOf(page, "[data-folder-scrim]"), box, "the folder's scrim covers the box only");
      const panel = await rectOf(page, "[data-folder-panel]");
      assert.ok(panel.left >= box.left && panel.right <= box.right && panel.top >= box.top && panel.bottom <= box.bottom, "the folder lies in the box");
      assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector("[data-all-apps-box]")).overflow), "hidden", "with the box's corners");
      await shot(page, "31-box-folder");
      await page.keyboard.press("Escape");
      await gone(page, "[data-folder-panel]");
      await page.locator("[data-tidy]").click();
      await page.locator('[data-menu-item="az"]').click();
      await page.waitForSelector("[data-message-action]");
      await settle(page, 500);
      const message = await rectOf(page, "[role=status] > div");
      assert.ok(message.left >= box.left && message.right <= box.right && message.top >= box.top, "the message lies in the box");
      assert.ok(Math.abs(message.bottom - (box.bottom - 24)) <= 1, `at the box's bottom (${message.bottom} vs ${box.bottom - 24})`);
      await shot(page, "32-box-undo");
      await page.locator("[data-message-action]").click();
      await settle(page, 600);
      const at = await centre(plate(page, "a:notes"));
      await page.mouse.click(at.x, at.y, { button: "right" });
      await page.waitForSelector("[role=menu]");
      const menu = await page.locator("[role=menu]").boundingBox();
      assert.ok(Math.abs(menu.x - at.x) <= 1 || Math.abs(menu.x + menu.width - at.x) <= 1, `the menu at the pointer (${menu.x} vs ${at.x})`);
      assert.ok(Math.abs(menu.y - at.y) <= 12 || Math.abs(menu.y + menu.height - at.y) <= 12, `the menu at the pointer (${menu.y} vs ${at.y})`);
      await page.keyboard.press("Escape");
      await done(opened);
    });

    await t.test("a drag resting near the box's bottom edge scrolls the grid", async () => {
      const opened = await fresh({ more: 40, width: 1280, height: 720 });
      const { page } = opened;
      const box = await rectOf(page, "[data-all-apps-box]");
      assert.equal(await page.evaluate(() => document.querySelector("[data-all-apps-scroller]").scrollTop), 0);
      const from = await centre(plate(page, "a:jellyfin"));
      await dragTo(page, from, { x: from.x + 40, y: box.bottom - 10 }, { release: false, rest: 900 });
      const scrolled = await page.evaluate(() => document.querySelector("[data-all-apps-scroller]").scrollTop);
      assert.ok(scrolled > 60, `the grid scrolls (${scrolled})`);
      await page.mouse.up();
      await settle(page, 700);
      await done(opened);
    });

    await t.test("one look for the icons: pictures stand bare, symbols on a filled tile, light and dark, phone and computer", async () => {
      const drive = app("platform-drive", "Drive", 20, { icon: "HardDrive", platform: true, url: "https://drive.box.example.test/" });
      const night = logo("#e5e7eb", disc);
      for (const [width, height] of [[390, 844], [1280, 800]]) for (const dark of [false, true]) {
        const opened = await fresh({ width, height, mobile: width === 390, path: dark ? "/?dark=1" : "/" }, () => {
          box.apps.push(drive);
          Object.assign(box.apps.find((each) => each.id === "vaultwarden"), { icon_dark: night });
          Object.assign(box.apps.find((each) => each.id === "actual"), { icon_dark: "tile" });
        });
        const { page } = opened;
        const looks = await iconLooks(page, Object.fromEntries(["vaultwarden", "actual", "notes", "platform-drive", "platform-settings"]
          .map((id) => [id, `${tileSel(`a:${id}`)} [data-plate]`])));
        const at = `${width} px, ${dark ? "dark" : "light"}`;
        // Vaultwarden has a second picture for the dark; Drive is known by its id.
        assert.deepEqual([looks.vaultwarden.boxed, looks.vaultwarden.fills, looks.vaultwarden.padding], [false, true, 0], `Vaultwarden is bare: ${at}`);
        assert.deepEqual(looks.vaultwarden.pictures, [dark ? night : logo("#1f2937", disc)], `Vaultwarden's picture for the theme: ${at}`);
        assert.deepEqual([looks["platform-drive"].boxed, looks["platform-drive"].fills, looks["platform-drive"].pictures.length], [false, true, 1], `Drive is bare: ${at}`);
        // Nobody has checked Actual Budget's picture for the dark: a light tile there, bare in the light.
        assert.equal(looks.actual.boxed, dark, `Actual Budget: ${at}`);
        assert.ok(dark ? looks.actual.padding > 3 : looks.actual.padding === 0);
        for (const id of ["notes", "platform-settings"]) {
          assert.match(looks[id].tile, /^rgb\(/, `${id} has a filled tile: ${at}`);
          assert.deepEqual([looks[id].boxed, looks[id].fills, looks[id].pictures.length], [false, true, 0], `${id}: only the tile: ${at}`);
        }
        // A folder keeps its own soft plate; the pictures on it are bare and small.
        const mini = await iconLooks(page, { sonarr: '[data-mini][data-flip-key="m:sonarr"]' });
        assert.deepEqual([mini.sonarr.boxed, mini.sonarr.fills], [false, true], `on a folder: ${at}`);
        await shot(page, `40-icons-${width}-${dark ? "dark" : "light"}`);
        await done(opened);
      }
    });

    await t.test("dark", async () => {
      const opened = await fresh({ path: "/?dark=1" });
      const { page } = opened;
      await shot(page, "19-desktop-dark");
      await page.locator(`${tileSel("f:f-media")} [data-tile-button]`).click();
      await settle(page, 700);
      await shot(page, "20-folder-dark");
      await page.keyboard.press("Escape");
      await settle(page, 500);
      await page.locator(`${tileSel("a:notes")} [data-plate]`).click({ button: "right" });
      await settle(page, 300);
      await shot(page, "21-menu-dark");
      await done(opened);
    });

    await t.test("phone: the box, four columns, the close button beside Tidy up, search under the title, a touch hold opens More", async () => {
      for (const dark of [false, true]) {
        const opened = await fresh({ width: 390, height: 844, mobile: true, path: dark ? "/?dark=1" : "/" });
        const { page } = opened;
        const tops = await page.evaluate(() => [...document.querySelectorAll('[data-zone-list="grid"] > [data-flip-key]')].map((el) => el.offsetTop));
        assert.equal(tops.filter((top) => top === tops[0]).length, 4, "four columns");
        assert.equal(await page.locator("[data-back]").count(), 0, "no Back in the box");
        const close = await page.locator("[data-close]").boundingBox();
        const tidyUp = await page.locator("[data-tidy]").boundingBox();
        const title = await page.getByRole("heading", { name: "All apps" }).boundingBox();
        assert.ok(close.x > tidyUp.x + tidyUp.width - 1 && close.x + close.width > 390 - 8 - 30, "the close button at the top right, beside Tidy up");
        assert.ok(Math.abs((close.y + close.height / 2) - (tidyUp.y + tidyUp.height / 2)) < 2 && title.y > close.y + close.height - 2, "the title under them");
        const search = await page.getByRole("searchbox").boundingBox();
        assert.ok(search.y > title.y + title.height - 2, "search under the title");
        assert.equal(await page.evaluate(() => document.activeElement?.type), undefined, "no keyboard pops up by itself");
        await shot(page, dark ? "23-phone-dark" : "22-phone-light");
        if (!dark) {
          const cdp = await page.context().newCDPSession(page);
          const at = await centre(plate(page, "a:nextcloud"));
          await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: at.x, y: at.y }] });
          await page.waitForTimeout(650);
          await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
          await settle(page, 300);
          assert.equal(await page.locator("[role=menu]").count(), 1, "a touch hold opens More");
          await shot(page, "24-phone-hold-menu");
          await page.locator('[data-menu-item="arrange"]').tap();
          await settle(page, 300);
          // In arrange mode a short hold picks the app up; the finger moves it.
          const from = await centre(plate(page, "a:jellyfin"));
          const to = await gap(page, "a:nextcloud", "a:notes");
          await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: from.x, y: from.y }] });
          await page.waitForTimeout(260);
          for (let i = 1; i <= 12; i++) {
            await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: from.x + ((to.x - from.x) * i) / 12, y: from.y + ((to.y - from.y) * i) / 12 }] });
            await page.waitForTimeout(16);
          }
          await page.waitForTimeout(450);
          await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
          await settle(page, 700);
          assert.deepEqual((await grid(page)).slice(0, 3), ["a:immich", "a:nextcloud", "a:jellyfin"], "a touch drag reorders");
          await page.locator(`${tileSel("f:f-media")} [data-tile-button]`).tap();
          await settle(page, 700);
          await shot(page, "25-phone-folder");
        }
        await done(opened);
      }
    });

    await t.test("Reduce Motion: no wiggle, no moves, and everything still works", async () => {
      const opened = await fresh({ reducedMotion: true });
      const { page } = opened;
      const from = await centre(plate(page, "a:jellyfin"));
      const to = await gap(page, "a:notes", "a:vaultwarden");
      await dragTo(page, from, to, { release: false, rest: 400 });
      assert.equal(await page.evaluate(() => [...document.querySelectorAll('[data-zone-list="grid"] > li')].some((el) => el.getAnimations().some((a) => a.effect?.getKeyframes().some((k) => k.transform && k.transform !== "none")))), false, "no tile slides");
      await page.mouse.up();
      await settle(page, 400);
      assert.deepEqual((await grid(page)).slice(0, 4), ["a:immich", "a:nextcloud", "a:notes", "a:jellyfin"]);
      assert.equal(await page.locator(".ye-jiggle").count(), 0, "no wiggle");
      assert.equal(await page.locator("[data-arrange-done]").count(), 1);
      // A folder still forms and opens at once.
      const a = await centre(plate(page, "a:navidrome"));
      const b = await centre(plate(page, "a:audiobookshelf"));
      await dragTo(page, a, b, { release: true, rest: 650 });
      await settle(page, 300);
      assert.equal(await page.locator("[data-folder-name-input]").inputValue(), "Media");
      await shot(page, "26-reduced-motion");
      await done(opened);
      // The box fades in and out over 150 ms, without moving.
      const boxed = await framed({ reducedMotion: true });
      await boxed.page.evaluate(() => window.__show(false));
      await settle(boxed.page, 200);
      await boxed.page.evaluate(() => window.__show(true));
      const motion = await boxed.frame.evaluate(() => document.querySelector("[data-all-apps-box]").getAnimations().map((a) => ({
        duration: a.effect.getTiming().duration, moves: a.effect.getKeyframes().some((k) => k.transform),
      })));
      assert.deepEqual(motion, [{ duration: 150, moves: false }], "a 150 ms fade");
      await settle(boxed.page, 400);
      await boxed.frame.locator("[data-close]").click();
      await boxed.page.waitForFunction(() => window.__host.some((each) => each.type === "youeye:close"), null, { timeout: 1000 });
      await done(boxed);
    });
  });
});

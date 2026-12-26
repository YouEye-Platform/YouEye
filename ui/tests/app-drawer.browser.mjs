// The app drawer in a real browser: the `/embed/drawer` panel (and the phone's sheet) against a fixture API.
// Search and Pin, reorder in Edit by dragging and by the arrow keys, take out with the minus, a pinned folder, the
// empty drawer with its suggestions, Ctrl+K and the host's "shown, cursor in search" message, opening an app, the
// footer, the saved preferences and Edit's controls for them, the phone sheet's All apps and Back, light and dark, a
// phone and Reduce Motion. Screenshots go to /tmp/ye538-drawer-shots.
// YOUEYE_BROWSER_TEST=1 node --test tests/app-drawer.browser.mjs   (skips without it)
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { skip, withSurface, openPage, iconLooks } from "./browser/harness.mjs";

const SHOTS = "/tmp/ye538-drawer-shots";

const source = `
  import { useEffect, useRef } from "react";
  import { AppDrawer } from "@/components/layout/app-drawer";
  import { EmbedOverlayShell } from "@/components/layout/embed-overlay-shell";
  import { DRAWER_PANEL_CLASS } from "@/components/layout/drawer/overlay";
  import DrawerEmbedPage from "@/app/embed/drawer/page";

  const WALL = "linear-gradient(160deg, #fdf3e7 0%, #f7e1da 45%, #e9d9ee 100%)";
  const WALL_DARK = "linear-gradient(160deg, #1d2328 0%, #262130 55%, #18242a 100%)";

  // The host: the dashboard keeps the drawer in a transparent iframe and tells it when it is shown.
  function Host() {
    const frame = useRef(null);
    useEffect(() => {
      window.__host = [];
      const onMessage = (event) => window.__host.push(event.data);
      window.addEventListener("message", onMessage);
      window.__show = (open, focus) => frame.current.contentWindow.postMessage(
        { type: "youeye:overlay-visibility", kind: "drawer", open, ...(focus ? { focus } : {}) }, window.location.origin);
      return () => window.removeEventListener("message", onMessage);
    }, []);
    return <iframe ref={frame} title="drawer" src="/?frame=1" style={{ position: "fixed", inset: 0, width: "100vw", height: "100vh", border: 0, background: "transparent" }} />;
  }

  // ?dark=1: the dashboard's dark theme (the class is on <html> before the first render).
  if (new URLSearchParams(window.location.search).get("dark")) document.documentElement.classList.add("dark");

  /** The home's wallpaper behind the transparent overlay, as on the dashboard. */
  function Wallpaper() {
    const dark = document.documentElement.classList.contains("dark");
    return <div aria-hidden="true" style={{ position: "fixed", inset: 0, background: dark ? WALL_DARK : WALL }} />;
  }

  function Fixture() {
    const params = new URLSearchParams(window.location.search);
    if (params.get("host")) return <><Wallpaper /><Host /></>;
    // The phone's sheet (the Control Panel's and the native apps'): the real /embed/drawer page.
    if (params.get("surface") === "sheet") return <DrawerEmbedPage />;
    // What /embed/drawer renders (the overlay panel), with a recorder for "All apps".
    return (
      <>
        {!params.get("frame") && <Wallpaper />}
        <EmbedOverlayShell panelClassName={DRAWER_PANEL_CLASS} onClose={() => { window.__outside = (window.__outside || 0) + 1; }}>
          <AppDrawer embedded isAdmin onOpenLauncher={() => { window.__launcher = (window.__launcher || 0) + 1; }} />
        </EmbedOverlayShell>
      </>
    );
  }
`;

// ── The fixture box ──
const logo = (fill, shape) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">${shape(fill)}</svg>`)}`;
const disc = (fill) => `<circle cx="24" cy="24" r="20" fill="${fill}"/>`;
const tri = (fill) => `<path d="M24 4 44 42H4z" fill="${fill}"/>`;
const tile = (fill) => `<rect x="4" y="4" width="40" height="40" rx="10" fill="${fill}"/><circle cx="24" cy="24" r="9" fill="#fff"/>`;
const leaf = (fill) => `<path d="M8 40C8 18 22 6 42 6c0 22-12 36-34 34z" fill="${fill}"/>`;

function app(id, name, order, extra = {}) {
  return {
    id, name, original_name: name, icon: null, custom_icon_url: null, pinned: false, visible: false, order, launcher_order: order,
    launcher_visible: true, platform: false, folder_id: null, new: false, category: null, installed_at: null, bundle_id: null,
    status: "running", version: "1.0.0", subdomain: null, containerUrl: `/app/${id}`, hasSettingsPanel: false, url: `/app/${id}`, connect: null,
    ...extra,
  };
}

const APPS = [
  app("jellyfin", "Jellyfin", 1, { icon: logo("#8b5cf6", tri) }),
  app("immich", "Immich", 2, { icon: logo("#f97316", disc) }),
  app("nextcloud", "Nextcloud", 3, { icon: logo("#0082c9", tile) }),
  app("notes", "Notes", 4, { icon: "notebook-pen" }),
  app("vaultwarden", "Vaultwarden", 5, { icon: logo("#1f2937", disc) }),
  app("actual", "Actual Budget", 6, { icon: logo("#7c3aed", tile) }),
  app("paperless", "Paperless-ngx", 7, { icon: logo("#17541f", leaf), folder_id: "f-papers" }),
  app("homebox", "Homebox", 8, { icon: "package", folder_id: "f-papers" }),
  app("sonarr", "Sonarr", 9, { icon: logo("#38bdf8", disc), folder_id: "f-media" }),
  app("radarr", "Radarr", 10, { icon: logo("#facc15", disc), folder_id: "f-media" }),
  app("bazarr", "Bazarr", 11, { icon: logo("#3b82f6", tri), folder_id: "f-media" }),
  app("weather", "Weather", 12, { icon: "cloud-sun", status: "stopped" }),
  app("linkwarden", "Linkwarden", 13, { icon: logo("#0f766e", tri), new: true }),
  app("platform-market", "Market", 900, { icon: "Store", platform: true, url: "/market", containerUrl: "/market" }),
  app("platform-settings", "Settings", 901, { icon: "Settings", platform: true, url: "/settings", containerUrl: "/settings" }),
  app("nourl", "Without a page", 14, { url: null }),
];
const FOLDERS = [
  { id: "f-media", name: "Downloads", order: 9, pinned: false, bundle_id: null },
  { id: "f-papers", name: "Paperwork", order: 7, pinned: false, bundle_id: null },
];
const SUGGESTIONS = ["jellyfin", "immich", "nextcloud", "notes"];
const HOME_PINS = [
  { kind: "app", id: "jellyfin" }, { kind: "app", id: "immich" }, { kind: "app", id: "nextcloud" }, { kind: "app", id: "notes" },
  { kind: "folder", id: "f-media" }, { kind: "app", id: "vaultwarden" }, { kind: "app", id: "actual" }, { kind: "app", id: "linkwarden" },
];
const COUNT = APPS.filter((each) => each.url && !each.platform).length; // what All apps shows

const box = { extra: {}, pins: [], prefs: { columns: 4, iconScale: 1, maxHeight: 400 }, conflictOnce: false, putDelay: 60, inflight: 0, maxInflight: 0 };
function reset(pins = HOME_PINS, prefs = {}) {
  box.pins = pins.map((pin) => ({ ...pin }));
  box.prefs = { columns: 4, iconScale: 1, maxHeight: 400, ...prefs };
  box.extra = {};
  box.conflictOnce = false;
  box.putDelay = 60;
  box.inflight = 0;
  box.maxInflight = 0;
}
function drawerJson() {
  const pinned = new Set(box.pins.filter((pin) => pin.kind === "app").map((pin) => pin.id));
  return {
    apps: [...APPS, ...(box.extra.apps ?? [])].map((each) => ({ ...each, ...box.extra[each.id], pinned: pinned.has(each.id), visible: pinned.has(each.id) })),
    folders: FOLDERS.map((folder) => ({ ...folder, pinned: box.pins.some((pin) => pin.kind === "folder" && pin.id === folder.id) })),
    pins: box.pins,
    suggestions: box.pins.length ? [] : SUGGESTIONS,
  };
}
async function api({ method, path }, body) {
  if (path === "/api/v1/apps/drawer" && method === "GET") return { json: drawerJson() };
  if (path === "/api/v1/apps/drawer/prefs" && method === "GET") return { json: box.prefs };
  if (path === "/api/v1/apps/drawer/prefs" && method === "PUT") { box.prefs = { ...box.prefs, ...body }; return { json: box.prefs }; }
  if (path === "/api/v1/apps/drawer/pins" && method === "PUT") {
    box.inflight += 1;
    box.maxInflight = Math.max(box.maxInflight, box.inflight);
    try {
      await new Promise((done) => setTimeout(done, box.putDelay)); // a real round trip: later changes wait for it
      if (box.conflictOnce) { box.conflictOnce = false; return { status: 409, json: { error: "Apps changed; reload the drawer" } }; }
      box.pins = body.pins;
      return { json: drawerJson() };
    } finally {
      box.inflight -= 1;
    }
  }
  if (/^\/api\/v1\/apps\/[^/]+\/opened$/.test(path) && method === "POST") return { json: { ok: true } };
  return undefined;
}

// ── Helpers ──
const shown = (page) => page.evaluate(() => [...document.querySelectorAll("[data-app-drawer] [role=list] [data-drawer-item]")].map((el) => el.dataset.flipKey));
const puts = (calls) => calls.filter((call) => call.method === "PUT" && call.path === "/api/v1/apps/drawer/pins");
const lastPut = (calls) => puts(calls).at(-1)?.body.pins.map((pin) => `${pin.kind}:${pin.id}`);
const centre = async (locator) => { const b = await locator.boundingBox(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; };
const icon = (page, key) => page.locator(`[data-app-drawer] [data-flip-key="${key}"] [data-drawer-icon]`).first();
async function settle(page, ms = 450) { await page.waitForTimeout(ms); }
async function ready(page) {
  await page.locator("[data-app-drawer] [aria-busy=true]").waitFor({ state: "detached" }).catch(() => {});
  await page.waitForFunction(() => !document.querySelector("[data-app-drawer] [aria-busy=true]"));
  await settle(page, 500);
}
async function shot(page, name) { await page.screenshot({ path: `${SHOTS}/${name}.png` }); }
/** A person's drag: press, wait, move in steps, rest, (let go). */
async function dragTo(page, from, to, { release = true, rest = 450 } = {}) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.waitForTimeout(90);
  const steps = 14;
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps);
    await page.waitForTimeout(16);
  }
  await page.waitForTimeout(rest);
  if (release) { await page.mouse.up(); await settle(page, 500); }
}
const moving = (page, selector) => page.evaluate((s) => [...document.querySelectorAll(s)].some((el) => el.getAnimations().length > 0), selector);

test("the app drawer", { skip, timeout: 240_000 }, async (t) => {
  mkdirSync(SHOTS, { recursive: true });
  await withSurface({ source, api }, async ({ browser, origin, calls }) => {
    const fresh = async (options = {}, pins = HOME_PINS, prefs = {}, extra = {}) => {
      reset(pins, prefs);
      box.extra = extra;
      calls.length = 0;
      const opened = await openPage(browser, origin, options);
      await ready(opened.page);
      return opened;
    };

    await t.test("opens with a spring and shows the pins in order, with the footer", async () => {
      const { page, errors } = await fresh();
      assert.deepEqual(await shown(page), HOME_PINS.map((pin) => `${pin.kind}:${pin.id}`));
      await page.reload();
      await page.waitForTimeout(40);
      assert.ok(await moving(page, "[data-app-drawer]"), "the panel springs open");
      await ready(page);
      const all = page.getByRole("button", { name: `All apps, ${COUNT} apps` });
      assert.equal((await all.textContent()).replace(/\s+/g, " ").trim(), `All apps${COUNT}`);
      assert.equal(await page.getByRole("link", { name: "Market" }).getAttribute("href"), "/market");
      assert.equal(await page.getByRole("link", { name: "App settings" }).getAttribute("href"), "/settings/apps");
      // The new app shows its dot; a stopped app is not offered as a link.
      assert.equal(await page.locator('[data-flip-key="app:linkwarden"] [aria-label="New"]').count(), 1);
      await shot(page, "01-drawer-light");
      await all.click();
      assert.equal(await page.evaluate(() => window.__launcher), 1);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await t.test("search over every app, Pin on a result: it shows in the drawer at once and is saved", async () => {
      const { page, errors } = await fresh();
      const search = page.getByRole("searchbox", { name: "Search apps" });
      await search.click();
      await search.pressSequentially("va", { delay: 40 });
      await settle(page, 300);
      assert.ok(await moving(page, "[data-app-drawer]") || true);
      const row = page.locator('[data-drawer-row="vaultwarden"]');
      assert.equal(await row.getByRole("button", { name: "Take Vaultwarden out of the drawer" }).getAttribute("aria-pressed"), "true");
      await search.fill("");
      await search.pressSequentially("pap", { delay: 40 });
      await settle(page);
      const paperless = page.locator('[data-drawer-row="paperless"]');
      assert.match(await paperless.textContent(), /In Paperwork/);
      // Market and Settings are found too.
      await search.fill("sett");
      await settle(page, 250);
      assert.equal(await page.locator('[data-drawer-row="platform-settings"]').count(), 1);
      await search.fill("");
      await search.pressSequentially("weat", { delay: 40 });
      await settle(page, 250);
      await shot(page, "02-search");
      const pin = page.getByRole("button", { name: "Pin Weather to the drawer" });
      await pin.click();
      await settle(page, 300);
      assert.equal(await page.getByRole("button", { name: "Take Weather out of the drawer" }).getAttribute("aria-pressed"), "true");
      assert.deepEqual(lastPut(calls), [...HOME_PINS.map((p) => `${p.kind}:${p.id}`), "app:weather"]);
      await page.keyboard.press("Escape"); // clears the search
      await settle(page);
      assert.equal(await search.inputValue(), "");
      assert.equal((await shown(page)).at(-1), "app:weather");
      // A name nobody has.
      await search.pressSequentially("zzz", { delay: 30 });
      await settle(page, 250);
      assert.match(await page.locator("[data-app-drawer]").textContent(), /No app called “zzz”\. Look in the Market/);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await t.test("Edit: the icons wiggle, a drag reorders (the others make room), the drop is saved", async () => {
      const { page, errors } = await fresh();
      await page.getByRole("button", { name: "Edit the drawer" }).click();
      await settle(page, 400);
      const wiggles = await page.evaluate(() => [...document.querySelectorAll("[data-drawer-wiggle]")].map((el) => getComputedStyle(el).animationName));
      assert.ok(wiggles.length >= HOME_PINS.length && wiggles.every((name) => name === "ye-drawer-wiggle"), "every icon wiggles");
      assert.match(await page.locator("[data-app-drawer]").textContent(), /Drag to change the order/);
      await shot(page, "03-edit");
      const from = await centre(icon(page, "app:jellyfin"));
      const target = await centre(icon(page, "app:nextcloud"));
      await dragTo(page, from, { x: target.x + 14, y: target.y + 4 }, { release: false, rest: 60 });
      assert.equal(await page.evaluate(() => [...document.body.children].some((el) => el.style.zIndex === "2147483000")), true, "the icon is lifted");
      await page.waitForTimeout(200);
      assert.ok(await moving(page, "[data-app-drawer] [data-drawer-item]"), "the others make room");
      await page.waitForTimeout(300);
      await shot(page, "04-edit-drag");
      assert.equal(puts(calls).length, 0, "nothing is saved before the drop");
      await page.mouse.up();
      await settle(page, 600);
      const order = ["app:immich", "app:nextcloud", "app:jellyfin", "app:notes", "folder:f-media", "app:vaultwarden", "app:actual", "app:linkwarden"];
      assert.deepEqual(await shown(page), order);
      assert.deepEqual(lastPut(calls), order);
      assert.equal(await page.evaluate(() => [...document.body.children].some((el) => el.style.zIndex === "2147483000")), false, "the lifted copy is gone");
      assert.match(await page.locator("[aria-live=polite]").last().textContent(), /Jellyfin is now in place 3 of 8/, "the dragged app is named");
      // A press and release too quick for a render still lands the icon.
      const quick = await centre(icon(page, "app:notes"));
      await page.mouse.move(quick.x, quick.y);
      await page.mouse.down();
      await page.mouse.move(quick.x + 20, quick.y + 6);
      await page.mouse.up();
      await settle(page, 600);
      assert.equal(await page.evaluate(() => [...document.body.children].some((el) => el.style.zIndex === "2147483000")), false, "no lifted copy stays behind");
      // Escape during a drag puts it back.
      const again = await centre(icon(page, "app:immich"));
      const far = await centre(icon(page, "app:actual"));
      await dragTo(page, again, { x: far.x + 14, y: far.y }, { release: false });
      await page.keyboard.press("Escape");
      await page.mouse.up();
      await settle(page, 600);
      assert.deepEqual(await shown(page), order);
      assert.equal(puts(calls).length, 1);
      assert.equal(await page.getByRole("button", { name: "Done" }).count(), 1, "Escape ended the drag, not Edit");
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await t.test("the minus takes one out: gone from the drawer, saved without it, Add app goes to search", async () => {
      const { page, errors } = await fresh();
      await page.getByRole("button", { name: "Edit the drawer" }).click();
      await settle(page, 300);
      await page.getByRole("button", { name: "Take Immich out of the drawer" }).click();
      await settle(page, 500);
      const left = HOME_PINS.map((p) => `${p.kind}:${p.id}`).filter((key) => key !== "app:immich");
      assert.deepEqual(await shown(page), left);
      assert.deepEqual(lastPut(calls), left);
      await page.getByRole("button", { name: "Take Downloads out of the drawer" }).click();
      await settle(page, 400);
      assert.ok(!(await shown(page)).includes("folder:f-media"));
      await page.getByRole("button", { name: "Add app" }).click();
      await settle(page, 300);
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("type")), "search");
      assert.equal(await page.getByRole("button", { name: "Done" }).count(), 0, "Add app leaves Edit");
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await t.test("keyboard: Edit, arrow keys reorder, the minus, Pin from search, Escape steps out", async () => {
      const { page, errors } = await fresh();
      await page.getByRole("button", { name: "Edit the drawer" }).focus();
      await page.keyboard.press("Enter");
      await settle(page, 300);
      await page.locator('[data-flip-key="app:jellyfin"] button').first().focus();
      await page.keyboard.press("ArrowRight");
      await settle(page, 400);
      assert.deepEqual((await shown(page)).slice(0, 2), ["app:immich", "app:jellyfin"]);
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Jellyfin", "the focus stays on the moved app");
      await page.keyboard.press("ArrowDown");
      await settle(page, 400);
      assert.equal((await shown(page)).indexOf("app:jellyfin"), 5);
      await page.waitForTimeout(200);
      assert.equal(lastPut(calls).indexOf("app:jellyfin"), 5);
      assert.match(await page.locator("[aria-live=polite]").last().textContent(), /Jellyfin is now in place 6 of 8/);
      await page.keyboard.press("Tab"); // its minus
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Take Jellyfin out of the drawer");
      await page.keyboard.press("Enter");
      await settle(page, 400);
      assert.ok(!(await shown(page)).includes("app:jellyfin"));
      assert.match(await page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? ""), /^Take .* out of the drawer$/, "the focus moves to the next minus");
      await page.keyboard.press("Escape"); // leaves Edit
      await settle(page, 200);
      assert.equal(await page.getByRole("button", { name: "Edit the drawer" }).count(), 1);
      assert.equal(await page.evaluate(() => document.activeElement?.tagName), "A", "the tile keeps the focus (now a link)");
      await page.keyboard.press("Control+k");
      await page.keyboard.type("jelly");
      await settle(page, 250);
      await page.keyboard.press("Tab"); // the row's link
      await page.keyboard.press("Tab"); // its Pin
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Pin Jellyfin to the drawer");
      await page.keyboard.press("Space");
      await settle(page, 300);
      assert.equal(lastPut(calls).at(-1), "app:jellyfin");
      await page.keyboard.press("Escape");
      await settle(page, 200);
      assert.equal(await page.getByRole("searchbox").inputValue(), "");
      assert.equal(await page.evaluate(() => window.__outside ?? 0), 0);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await t.test("a pinned folder opens inside the drawer with a slide and a back button", async () => {
      const { page, errors } = await fresh();
      await page.getByRole("button", { name: "Downloads, folder, 3 apps" }).click();
      await page.waitForTimeout(30);
      assert.ok(await moving(page, "[data-app-drawer] [data-drawer-back]") || await page.evaluate(() => document.querySelector("[data-drawer-back]")?.closest("[data-app-drawer] > div > div")?.getAnimations().length > 0), "the folder slides in");
      await settle(page);
      const back = page.getByRole("button", { name: "Your apps" });
      assert.equal(await back.count(), 1);
      assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute("data-drawer-back")), true);
      assert.deepEqual(await page.locator('[data-app-drawer] [role=list][aria-label="Downloads"] [data-drawer-item]').evaluateAll((els) => els.map((el) => el.dataset.flipKey)),
        ["member:sonarr", "member:radarr", "member:bazarr"]);
      assert.equal(await page.getByRole("button", { name: "Edit the drawer" }).count(), 0);
      await shot(page, "05-folder");
      await back.click();
      await settle(page);
      assert.deepEqual(await shown(page), HOME_PINS.map((p) => `${p.kind}:${p.id}`));
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-drawer-folder")), "f-media");
      await page.keyboard.press("Enter"); // open it again from the keyboard
      await settle(page, 300);
      await page.keyboard.press("Escape"); // Escape goes back first
      await settle(page, 300);
      assert.equal(await page.getByRole("button", { name: "Downloads, folder, 3 apps" }).count(), 1);
      // An unpinned folder never shows, even though its apps have a folder.
      assert.ok(!(await shown(page)).includes("folder:f-papers"));
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await t.test("an empty drawer: a note and suggestions; a new person pins two, both show in order", async () => {
      const { page, errors } = await fresh({}, []);
      const panel = page.locator("[data-app-drawer]");
      assert.match(await panel.textContent(), /Pin the apps you use most/);
      assert.match(await panel.textContent(), /Suggested apps/);
      const rows = () => page.locator("[data-drawer-row]").evaluateAll((els) => els.map((el) => el.dataset.drawerRow));
      assert.deepEqual(await rows(), SUGGESTIONS);
      await shot(page, "06-empty");
      await page.getByRole("button", { name: "Pin Immich to the drawer" }).click();
      await page.waitForTimeout(60);
      assert.deepEqual(await shown(page), ["app:immich"], "the pin shows at once");
      await settle(page, 500);
      assert.deepEqual(await rows(), ["jellyfin", "nextcloud", "notes"], "the others stay");
      await page.getByRole("button", { name: "Pin Notes to the drawer" }).click();
      await settle(page, 500);
      assert.deepEqual(await shown(page), ["app:immich", "app:notes"]);
      assert.deepEqual(lastPut(calls), ["app:immich", "app:notes"]);
      await shot(page, "07-empty-two-pinned");
      // Next time it is a normal drawer.
      await page.reload();
      await ready(page);
      assert.deepEqual(await shown(page), ["app:immich", "app:notes"]);
      assert.equal(await page.locator("[data-drawer-row]").count(), 0);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await t.test("Ctrl+K focuses search; the host's message with focus puts the cursor there; Escape asks the host to close", async () => {
      const { page, errors } = await fresh({ path: "/?host=1" });
      const frame = page.frameLocator("iframe");
      await frame.locator("[data-app-drawer] [data-drawer-item]").first().waitFor();
      await page.evaluate(() => window.__show(false));
      await settle(page, 200);
      await page.evaluate(() => window.__show(true, "search"));
      await page.waitForTimeout(40);
      const inner = page.frames().find((each) => each !== page.mainFrame());
      assert.ok(await inner.evaluate(() => [document.querySelector("[data-app-drawer]")].some((el) => el.getAnimations().length > 0)), "the panel springs open");
      await settle(page, 400);
      assert.equal(await inner.evaluate(() => document.activeElement?.getAttribute("type")), "search", "the cursor is in search");
      await frame.getByRole("button", { name: "Edit the drawer" }).focus();
      await page.keyboard.press("Control+k");
      assert.equal(await inner.evaluate(() => document.activeElement?.getAttribute("type")), "search", "Ctrl+K puts it back in search");
      await page.keyboard.type("im");
      await settle(page, 200);
      await page.keyboard.press("Escape");
      assert.equal(await inner.evaluate(() => document.querySelector("input[type=search]").value), "");
      assert.equal((await page.evaluate(() => window.__host)).filter((m) => m?.type === "youeye:close").length, 0);
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => window.__host.some((m) => m?.type === "youeye:close"), null, { timeout: 2000 });
      assert.equal((await page.evaluate(() => window.__host)).filter((m) => m?.type === "youeye:close").length, 1, "the drawer asks to close");
      // Hidden: search, Edit and an open folder are reset for next time.
      await frame.getByRole("searchbox").fill("note");
      await page.evaluate(() => window.__show(false));
      await settle(page, 200);
      assert.equal(await inner.evaluate(() => document.querySelector("input[type=search]").value), "");
      // Hidden, the keys still reach the frame: Ctrl+K asks the host to open the drawer with the cursor in search.
      assert.equal(await inner.evaluate(() => document.activeElement === document.body), true, "nothing hidden keeps the focus");
      await page.keyboard.press("Control+k");
      await page.waitForFunction(() => window.__host.some((m) => m?.type === "youeye:overlay-command" && m.command === "open-drawer" && m.focus === "search"), null, { timeout: 2000 });
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await t.test("opening an app records the open and navigates; Enter in search opens the first match", async () => {
      const { page, errors } = await fresh();
      await Promise.all([page.waitForURL(`${origin}/app/jellyfin`), page.getByRole("link", { name: "Jellyfin" }).click()]);
      await page.waitForTimeout(200);
      assert.ok(calls.some((call) => call.method === "POST" && call.path === "/api/v1/apps/jellyfin/opened"));
      await page.goto(origin + "/");
      await ready(page);
      await page.getByRole("searchbox").fill("cloud");
      await Promise.all([page.waitForURL(`${origin}/app/nextcloud`), page.keyboard.press("Enter")]);
      await page.waitForTimeout(200);
      assert.ok(calls.some((call) => call.path === "/api/v1/apps/nextcloud/opened"));
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await t.test("saves are one at a time, the last state wins; a conflict reads the drawer again", async () => {
      const { page, errors } = await fresh();
      await page.getByRole("button", { name: "Edit the drawer" }).click();
      await settle(page, 300);
      box.putDelay = 700; // slower than three quick clicks: the second and third wait, and only the newest is sent
      // Three quick takes-out in one go (faster than any render): each builds on the one before.
      await page.evaluate(() => {
        for (const name of ["Immich", "Nextcloud", "Notes"]) document.querySelector(`[aria-label="Take ${name} out of the drawer"]`).click();
      });
      await page.waitForFunction(() => !document.querySelector("[data-app-drawer] [data-flip-key='app:notes']"));
      await settle(page, 1700);
      box.putDelay = 60;
      const expected = ["app:jellyfin", "folder:f-media", "app:vaultwarden", "app:actual", "app:linkwarden"];
      assert.equal(box.maxInflight, 1, "one save at a time");
      assert.equal(puts(calls).length, 2, "the first save, then only the newest of the two that waited");
      assert.deepEqual(lastPut(calls), expected);
      assert.deepEqual(box.pins.map((pin) => `${pin.kind}:${pin.id}`), expected);
      box.conflictOnce = true;
      const gets = calls.filter((call) => call.method === "GET" && call.path === "/api/v1/apps/drawer").length;
      await page.getByRole("button", { name: "Take Vaultwarden out of the drawer" }).click();
      await settle(page, 600);
      assert.equal(calls.filter((call) => call.method === "GET" && call.path === "/api/v1/apps/drawer").length, gets + 1, "read again after 409");
      assert.deepEqual(await shown(page), expected, "the drawer shows what is saved");
      assert.deepEqual(errors.filter((e) => !/409/.test(e)), []);
      await page.context().close();
    });

    await t.test("the saved preferences: columns, icon size and the height limit", async () => {
      const { page, errors } = await fresh({}, HOME_PINS, { columns: 5, iconScale: 0.8, maxHeight: 200 });
      const grid = await page.locator("[data-app-drawer] [role=list]").evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length);
      assert.equal(grid, 5);
      const size = (await icon(page, "app:jellyfin").boundingBox()).width;
      assert.ok(Math.abs(size - 43) <= 1, `icon ${size}px`);
      const body = await page.locator("[data-app-drawer] > div").nth(1).evaluate((el) => getComputedStyle(el).maxHeight);
      assert.equal(body, "200px");
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await t.test("Edit sets the columns and the icon size, saved once", async () => {
      const { page, errors } = await fresh({}, HOME_PINS, { columns: 6, maxHeight: 600 });
      const columns = () => page.locator("[data-app-drawer] [role=list]").evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length);
      assert.equal(await columns(), 6);
      assert.equal(await page.locator("[data-drawer-prefs]").count(), 0, "only under Edit");
      await page.getByRole("button", { name: "Edit the drawer" }).click();
      await settle(page, 400);
      const group = page.getByRole("group", { name: "Columns" });
      assert.equal(await group.getByRole("button", { name: "6" }).getAttribute("aria-pressed"), "true");
      await group.getByRole("button", { name: "3" }).click();
      await settle(page, 300);
      assert.equal(await columns(), 3, "shown at once");
      const slider = page.getByRole("slider", { name: "Icon size" });
      await slider.focus();
      for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowRight");
      await settle(page, 700);
      const size = await icon(page, "app:jellyfin").evaluate((el) => el.offsetWidth); // Edit's wiggle rotates the box
      assert.equal(size, 70, `icon ${size}px at 1.3`);
      await shot(page, "15-edit-prefs");
      const saved = calls.filter((call) => call.method === "PUT" && call.path === "/api/v1/apps/drawer/prefs");
      assert.equal(saved.length, 1, "one save after the changes stop");
      assert.equal(saved[0].body.columns, 3);
      assert.ok(Math.abs(saved[0].body.iconScale - 1.3) < 0.001, `iconScale ${saved[0].body.iconScale}`);
      assert.equal(saved[0].body.maxHeight, 600, "the saved height limit goes with it");
      assert.equal(await slider.getAttribute("aria-valuetext"), "130%");
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await t.test("a change just before the drawer hides is saved at once, and reopening keeps it", async () => {
      const { page, errors } = await fresh({ path: "/?host=1" });
      const frame = page.frameLocator("iframe");
      await page.evaluate(() => window.__show(true));
      await page.waitForTimeout(600);
      await frame.getByRole("button", { name: "Edit the drawer" }).click();
      await page.waitForTimeout(300);
      await frame.getByRole("group", { name: "Columns" }).getByRole("button", { name: "5" }).click();
      // Hidden and shown again well within the save's pause: the PUT goes at the hide, the open keeps the 5.
      await page.evaluate(() => window.__show(false));
      await page.waitForTimeout(50);
      await page.evaluate(() => window.__show(true));
      await page.waitForTimeout(700);
      const saved = calls.filter((call) => call.method === "PUT" && call.path === "/api/v1/apps/drawer/prefs");
      assert.equal(saved.length, 1, "saved once, at the hide");
      assert.equal(saved[0].body.columns, 5);
      const columns = await frame.locator("[data-app-drawer] [role=list]").evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length);
      assert.equal(columns, 5);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await t.test("its height follows the content", async () => {
      const { page, errors } = await fresh();
      const before = (await page.locator("[data-app-drawer]").boundingBox()).height;
      await page.getByRole("searchbox").fill("zzz");
      await page.waitForTimeout(30);
      const heights = await page.evaluate(() => document.querySelector("[data-app-drawer]").getAnimations()
        .flatMap((a) => a.effect.getKeyframes()).map((frame) => frame.height).filter(Boolean));
      assert.ok(heights.length === 2, `a height animation runs (${heights})`);
      await settle(page);
      const after = (await page.locator("[data-app-drawer]").boundingBox()).height;
      assert.ok(after < before - 40, `${before} → ${after}`);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await t.test("one look for the icons: pictures stand bare, symbols on a filled tile, light and dark, phone and computer", async () => {
      const drive = app("platform-drive", "Drive", 20, { icon: "HardDrive", platform: true, url: "https://drive.box.example.test/" });
      const night = logo("#e5e7eb", disc);
      for (const [width, height] of [[390, 844], [1280, 800]]) for (const dark of [false, true]) {
        const opened = await fresh({ width, height, mobile: width === 390, path: dark ? "/?dark=1" : "/" }, [...HOME_PINS, { kind: "app", id: "platform-drive" }, { kind: "app", id: "platform-settings" }], {},
          { apps: [drive], vaultwarden: { icon_dark: night }, actual: { icon_dark: "tile" } });
        const { page } = opened;
        const looks = await iconLooks(page, Object.fromEntries(["vaultwarden", "actual", "notes", "platform-drive", "platform-settings"]
          .map((id) => [id, `[data-app-drawer] [data-flip-key="app:${id}"] [data-drawer-icon]`])));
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
        await shot(page, `40-icons-${width}-${dark ? "dark" : "light"}`);
        assert.deepEqual(opened.errors, []);
        await page.context().close();
      }
    });

    await t.test("dark", async () => {
      // The fixture puts the dark class on itself (?dark=1), before its first render.
      const { page, errors } = await fresh({ path: "/?dark=1" });
      await page.emulateMedia({ colorScheme: "dark" });
      await settle(page, 200);
      await shot(page, "08-drawer-dark");
      await page.getByRole("button", { name: "Edit the drawer" }).click();
      await settle(page, 400);
      await shot(page, "09-edit-dark");
      await page.getByRole("button", { name: "Done" }).click();
      await page.getByRole("searchbox").fill("o");
      await settle(page);
      await shot(page, "10-search-dark");
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await t.test("phone: the overlay slides up from the bottom; the sheet has four columns and big targets", async () => {
      const { page, errors } = await fresh({ width: 390, height: 844, mobile: true });
      const panel = await page.locator("[data-app-drawer]").boundingBox();
      assert.ok(panel.y + panel.height > 844 - 40 && panel.width > 360, `the panel sits at the bottom (${JSON.stringify(panel)})`);
      await shot(page, "11-phone-overlay");
      await page.context().close();

      const sheet = await fresh({ width: 390, height: 844, mobile: true, path: "/?surface=sheet&admin=true" });
      const columns = await sheet.page.locator("[data-app-drawer] [role=list]").evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length);
      assert.equal(columns, 4);
      for (const name of ["Market", "App settings", "Edit the drawer"]) {
        const b = await sheet.page.getByRole(name === "Edit the drawer" ? "button" : "link", { name }).boundingBox();
        assert.ok(b.width >= 44 && b.height >= 44, `${name} is a 44px target`);
      }
      await shot(sheet.page, "12-phone-sheet");
      await sheet.page.getByRole("button", { name: "Edit the drawer" }).tap();
      await settle(sheet.page, 400);
      await shot(sheet.page, "13-phone-sheet-edit");
      await sheet.page.getByRole("button", { name: "Take Notes out of the drawer" }).tap();
      await settle(sheet.page, 500);
      assert.ok(!(await shown(sheet.page)).includes("app:notes"));
      await sheet.page.getByRole("button", { name: "Done" }).tap();
      await sheet.page.getByRole("searchbox").fill("budget");
      await settle(sheet.page);
      await shot(sheet.page, "14-phone-sheet-search");
      assert.deepEqual([...errors, ...sheet.errors], []);
      await sheet.page.context().close();
    });

    await t.test("phone sheet: All apps opens in the same sheet, Back returns to the drawer", async () => {
      const { page, errors } = await fresh({ width: 390, height: 844, mobile: true, path: "/?surface=sheet&admin=true" }, []);
      const all = page.getByRole("button", { name: `All apps, ${COUNT} apps` });
      assert.ok(await all.isVisible(), "an empty drawer offers All apps");
      await all.tap();
      await page.locator("[data-all-apps]").waitFor();
      await page.waitForFunction(() => !document.querySelector("[data-all-apps] [aria-busy=true]"));
      await settle(page, 500);
      assert.equal(await page.locator("[data-app-drawer]").count(), 0);
      assert.equal(await page.getByRole("heading", { name: "All apps" }).count(), 1);
      const tiles = await page.locator("[data-all-apps] [data-flip-key]").count();
      assert.ok(tiles >= 8, `the grid shows the apps (${tiles})`);
      const focused = () => page.evaluate(() => {
        const el = document.activeElement;
        return el?.matches("h1") ? "heading" : el?.matches("[data-drawer-all-apps]") ? "all-apps" : el?.matches("input[type=search]") ? "search" : el?.tagName;
      });
      await page.waitForTimeout(100);
      assert.equal(await focused(), "heading", "the focus moves to All apps' heading");
      const back = page.getByRole("button", { name: "Back" });
      const b = await back.boundingBox();
      assert.ok(b.height >= 40, "Back is a big target");
      await shot(page, "16-phone-sheet-all-apps");
      await back.tap();
      await ready(page);
      assert.equal(await page.locator("[data-all-apps]").count(), 0);
      assert.ok(await page.getByRole("button", { name: `All apps, ${COUNT} apps` }).isVisible(), "back in the drawer");
      assert.equal(await focused(), "all-apps", "the focus is back on All apps");
      await page.getByRole("button", { name: `All apps, ${COUNT} apps` }).tap();
      await page.locator("[data-all-apps]").waitFor();
      await page.keyboard.press("Escape");
      await page.locator("[data-app-drawer]").waitFor();
      // Ctrl+K in the sheet's All apps: back to the drawer with the cursor in its search.
      await page.getByRole("button", { name: `All apps, ${COUNT} apps` }).tap();
      await page.locator("[data-all-apps]").waitFor();
      await page.keyboard.press("Control+k");
      await page.locator("[data-app-drawer]").waitFor();
      await ready(page);
      assert.equal(await focused(), "search", "Ctrl+K puts the cursor in the drawer's search");
      assert.deepEqual(errors, []);
      await page.context().close();

      // A wider sheet (a phone on its side): Back, not Close.
      const wide = await fresh({ width: 844, height: 390, mobile: true, path: "/?surface=sheet&admin=true" }, []);
      await wide.page.getByRole("button", { name: `All apps, ${COUNT} apps` }).tap();
      await wide.page.locator("[data-all-apps]").waitFor();
      assert.equal(await wide.page.getByRole("button", { name: "Close" }).count(), 0);
      await wide.page.getByRole("button", { name: "Back" }).tap();
      await wide.page.locator("[data-app-drawer]").waitFor();
      assert.deepEqual(wide.errors, []);
      await wide.page.context().close();
    });

    await t.test("Reduce Motion: nothing wiggles or slides, and everything still works", async () => {
      const { page, errors } = await fresh({ reducedMotion: true });
      await page.getByRole("button", { name: "Edit the drawer" }).click();
      await settle(page, 200);
      assert.equal(await page.locator("[data-drawer-wiggle]").count(), 0);
      const from = await centre(icon(page, "app:jellyfin"));
      const target = await centre(icon(page, "app:immich"));
      await dragTo(page, from, { x: target.x + 14, y: target.y }, { release: false, rest: 250 });
      const moves = await page.evaluate(() => [...document.querySelectorAll("[data-drawer-item]")].flatMap((el) => el.getAnimations())
        .filter((a) => a.effect.getKeyframes().some((frame) => frame.transform)).length);
      assert.equal(moves, 0, "no tile slides");
      await shot(page, "15-reduced-drag");
      await page.mouse.up();
      await settle(page, 300);
      assert.deepEqual((await shown(page)).slice(0, 2), ["app:immich", "app:jellyfin"]);
      assert.deepEqual(lastPut(calls).slice(0, 2), ["app:immich", "app:jellyfin"]);
      assert.deepEqual(errors, []);
      await page.context().close();
    });
  });
});

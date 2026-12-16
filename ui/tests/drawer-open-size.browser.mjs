// The app drawer opens at its own size, in a real browser. A person who saved 6 columns and icons at 125% opens the
// drawer: the panel is first shown at that size (never the default size first, then a snap to theirs), the open plays
// from it, the height never steps, and it settles where it is drawn. The same on a reopen, on a phone's width, and
// when the saved size arrives late (a slow box). A size that changes while it is open (saved elsewhere) moves width
// and height together. The phone's sheet keeps its full width.
//
// The host here does what the dashboard's frame does (platform-overlay-frame.tsx): the frame stays loaded and is
// shown (opacity 1) once it is active and has loaded, and it tells the drawer with `youeye:overlay-visibility`.
// The panel is sampled every animation frame: its layout box (offsetWidth/offsetHeight; the open's scale shrinks the
// on-screen rectangle for a moment, from the final size) and whether it can be seen.
// YOUEYE_BROWSER_TEST=1 node --test tests/drawer-open-size.browser.mjs   (skips without it)
import test from "node:test";
import assert from "node:assert/strict";
import { skip, withSurface, openPage } from "./browser/harness.mjs";

const source = `
  import { useEffect, useRef, useState } from "react";
  import { AppDrawer } from "@/components/layout/app-drawer";
  import { EmbedOverlayShell } from "@/components/layout/embed-overlay-shell";
  import { DRAWER_PANEL_CLASS } from "@/components/layout/drawer/overlay";
  import DrawerEmbedPage from "@/app/embed/drawer/page";

  // The dashboard's host: the frame is mounted (warm, or at the first open), shown once active and loaded, and told.
  function Host() {
    const frame = useRef(null);
    const [mounted, setMounted] = useState(false);
    const [active, setActive] = useState(false);
    const [loaded, setLoaded] = useState(false);
    useEffect(() => {
      window.__mount = () => setMounted(true);
      window.__show = (open) => { setMounted(true); setActive(open); };
    }, []);
    useEffect(() => {
      if (!mounted || !loaded) return;
      frame.current.contentWindow.postMessage({ type: "youeye:overlay-visibility", kind: "drawer", open: active }, window.location.origin);
    }, [active, loaded, mounted]);
    if (!mounted) return null;
    return (
      <iframe
        ref={frame}
        title="drawer"
        src="/?frame=1"
        onLoad={() => requestAnimationFrame(() => setLoaded(true))}
        style={{ position: "fixed", inset: 0, width: "100vw", height: "100vh", border: 0, background: "transparent", opacity: active && loaded ? 1 : 0 }}
      />
    );
  }

  function Fixture() {
    const params = new URLSearchParams(window.location.search);
    if (params.get("host")) return <Host />;
    if (params.get("surface") === "sheet") return <DrawerEmbedPage />;
    return (
      <EmbedOverlayShell panelClassName={DRAWER_PANEL_CLASS} onClose={() => {}}>
        <AppDrawer embedded isAdmin onOpenLauncher={() => {}} />
      </EmbedOverlayShell>
    );
  }
`;

function app(id, name, order) {
  return {
    id, name, original_name: name, icon: null, custom_icon_url: null, pinned: true, visible: true, order, launcher_order: order,
    launcher_visible: true, platform: false, folder_id: null, new: false, category: null, installed_at: null, bundle_id: null,
    status: "running", version: "1.0.0", subdomain: null, containerUrl: `/app/${id}`, hasSettingsPanel: false, url: `/app/${id}`, connect: null,
  };
}
const NAMES = ["Jellyfin", "Immich", "Nextcloud", "Notes", "Vaultwarden", "Actual", "Paperless", "Homebox", "Sonarr", "Radarr", "Bazarr", "Weather", "Wiki", "Search"];
const APPS = NAMES.map((name, index) => app(name.toLowerCase(), name, index + 1));
const DEFAULTS = { columns: 4, iconScale: 1, maxHeight: 400 };

const box = { prefs: { ...DEFAULTS }, prefsDelay: 0, drawerDelay: 0, drawerFailures: 0 };
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
async function api({ method, path }, body) {
  if (path === "/api/v1/apps/drawer" && method === "GET") {
    await wait(box.drawerDelay);
    if (box.drawerFailures > 0) { box.drawerFailures--; return { status: 500, json: {} }; }
    return { json: { apps: APPS, folders: [], pins: APPS.map((each) => ({ kind: "app", id: each.id })), suggestions: [] } };
  }
  if (path === "/api/v1/apps/drawer/prefs" && method === "GET") {
    await wait(box.prefsDelay);
    return { json: box.prefs };
  }
  if (path === "/api/v1/apps/drawer/prefs" && method === "PUT") { box.prefs = { ...box.prefs, ...body }; return { json: box.prefs }; }
  if (path === "/api/v1/apps/drawer/pins" && method === "PUT") return { json: {} };
  return undefined;
}

/** Starts sampling the panel in the frame every animation frame; `stop()` returns the samples. */
async function startSampling(page) {
  await page.evaluate(() => {
    window.__samples = [];
    window.__sampling = true;
    const tick = () => {
      if (!window.__sampling) return;
      // Looked up each frame: at a first open the click itself makes the frame.
      const frame = document.querySelector("iframe");
      const panel = frame?.contentDocument?.querySelector("[data-app-drawer]");
      const frameShown = frame && Number(getComputedStyle(frame).opacity) > 0;
      if (panel) {
        const style = frame.contentWindow.getComputedStyle(panel);
        window.__samples.push({
          t: performance.now(),
          width: panel.offsetWidth,
          height: panel.offsetHeight,
          seen: frameShown && style.visibility !== "hidden",
        });
      } else {
        window.__samples.push({ t: performance.now(), seen: false });
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  return async () => page.evaluate(() => { window.__sampling = false; return window.__samples; });
}

/** The panel's size once it has settled. */
const settled = (page) => page.evaluate(() => {
  const panel = document.querySelector("iframe").contentDocument.querySelector("[data-app-drawer]");
  return { width: panel.offsetWidth, height: panel.offsetHeight, animations: panel.getAnimations().length };
});

/** Checks one open: every frame it can be seen is at the settled width, the height moves by ≤ 4 px a frame. */
function checkOpen(samples, final, label) {
  const seen = samples.filter((sample) => sample.seen);
  assert.ok(seen.length > 10, `${label}: the panel was seen (${seen.length} frames)`);
  const widths = [...new Set(seen.map((sample) => sample.width))];
  assert.deepEqual(widths, [final.width], `${label}: the width never changes while it opens (${widths.join(", ")} px; settled ${final.width})`);
  let worst = 0;
  for (let i = 1; i < seen.length; i++) worst = Math.max(worst, Math.abs(seen[i].height - seen[i - 1].height));
  assert.ok(worst <= 4, `${label}: the height never steps by more than 4 px between frames (worst ${worst} px)`);
  // Nothing changed while it opened, so the open plays from the final size: the height does not move either.
  const heights = [...new Set(seen.map((sample) => sample.height))];
  assert.ok(heights.every((height) => Math.abs(height - final.height) <= 1), `${label}: the open starts from the final height (${heights.join(", ")}; settled ${final.height})`);
  const last = seen.at(-1);
  assert.ok(Math.abs(last.width - final.width) <= 1 && Math.abs(last.height - final.height) <= 1,
    `${label}: the last frame is the settled size (${last.width}x${last.height} vs ${final.width}x${final.height})`);
  // And that size is the person's: 6 columns at 125% is wider than the default 4 at 100%.
  assert.ok(final.width > 600, `${label}: the settled width is the saved size (${final.width} px)`);
}

test("the drawer opens at its own size", { skip, timeout: 240_000 }, async (t) => {
  await withSurface({ source, api }, async ({ browser, origin }) => {
    async function open(viewport, { mountFirst = true, prefsDelay = 0, drawerDelay = 0 } = {}) {
      box.prefs = { ...DEFAULTS };
      box.prefsDelay = 0;
      box.drawerDelay = 0;
      box.drawerFailures = 0;
      const { page, errors } = await openPage(browser, origin, { ...viewport, path: "/?host=1" });
      // The person saves 6 columns and icons at 125% (as Edit does).
      await page.evaluate(() => fetch("/api/v1/apps/drawer/prefs", {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ columns: 6, iconScale: 1.25, maxHeight: 400 }),
      }));
      box.prefsDelay = prefsDelay;
      box.drawerDelay = drawerDelay;
      if (mountFirst) {
        // Warm: the frame loads hidden, as the dashboard and the apps preload it.
        await page.evaluate(() => window.__mount());
        await page.waitForTimeout(1200);
      }
      return { page, errors };
    }

    async function sampleOpen(page, ms = 1300) {
      const stop = await startSampling(page);
      await page.evaluate(() => window.__show(true));
      await page.waitForTimeout(ms);
      const samples = await stop();
      return { samples, final: await settled(page) };
    }

    for (const [name, viewport] of [["a computer", { width: 1440, height: 900 }], ["a phone", { width: 390, height: 844, mobile: true }]]) {
      await t.test(`first open and reopen on ${name}`, async () => {
        const { page, errors } = await open(viewport);
        const first = await sampleOpen(page);
        checkOpenFor(name, first, "first open");
        await page.evaluate(() => window.__show(false));
        await page.waitForTimeout(500);
        const again = await sampleOpen(page);
        checkOpenFor(name, again, "reopen");
        // Closed with a search typed (a short list of results) and opened again at once: the drawer is back to the
        // person's pins at their height from the open's first frame, not growing from the results' height.
        await page.frameLocator("iframe").getByRole("searchbox").fill("zzz");
        await page.waitForTimeout(500);
        await page.evaluate(() => window.__show(false));
        await page.waitForTimeout(80);
        const quick = await sampleOpen(page);
        checkOpenFor(name, quick, "quick reopen after a search");
        assert.deepEqual(errors, []);
        await page.context().close();
      });
    }

    await t.test("a slow box: opened before the saved size arrives, it is first shown at that size", async () => {
      // The frame is made by the click itself (not warm), and the saved size takes 700 ms to come.
      const { page, errors } = await open({ width: 1440, height: 900 }, { mountFirst: false, prefsDelay: 700, drawerDelay: 300 });
      const { samples, final } = await sampleOpen(page, 2200);
      checkOpen(samples, final, "slow open");
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await t.test("closed again before it was drawn: the open is dropped and the hidden frame takes no focus", async () => {
      const { page, errors } = await open({ width: 1440, height: 900 }, { mountFirst: false, prefsDelay: 900 });
      await page.evaluate(() => window.__show(true));
      // The frame has the open and waits, hidden, for the saved size.
      await page.waitForFunction(() => document.querySelector("iframe")?.contentDocument?.querySelector("[data-app-drawer][aria-busy='true']"));
      await page.waitForTimeout(150);
      await page.evaluate(() => window.__show(false));
      await page.waitForTimeout(1500);
      const focus = await page.evaluate(() => {
        const inner = document.querySelector("iframe").contentDocument;
        return { tag: inner.activeElement?.tagName ?? null, drawn: inner.querySelector("[data-app-drawer]").getAttribute("aria-busy") !== "true" };
      });
      assert.ok(focus.drawn, "the panel was drawn meanwhile");
      assert.notEqual(focus.tag, "INPUT", "the hidden frame's search field has no cursor");
      assert.deepEqual(errors.filter((error) => !/500/.test(error)), []);
      await page.context().close();
    });

    await t.test("Try again after a failed load keeps the panel on screen", async () => {
      const { page, errors } = await open({ width: 1440, height: 900 }, { mountFirst: false });
      box.drawerFailures = 2; // the frame's first read and the open's read both fail, quickly
      await page.evaluate(() => window.__show(true));
      const again = page.frameLocator("iframe").getByRole("button", { name: "Try again" });
      await again.waitFor({ timeout: 5000 });
      box.drawerDelay = 600;
      const stop = await startSampling(page);
      await again.click();
      await page.waitForTimeout(1000);
      const samples = await stop();
      const hidden = samples.filter((sample) => !sample.seen).length;
      assert.equal(hidden, 0, `the panel stays seen while it loads again (${hidden} of ${samples.length} frames hidden)`);
      assert.ok(await page.frameLocator("iframe").getByText("Jellyfin").first().isVisible(), "the apps came");
      assert.deepEqual(errors.filter((error) => !/500/.test(error)), []);
      await page.context().close();
    });

    await t.test("a size saved elsewhere while it was closed: width and height move together on the next open", async () => {
      const { page, errors } = await open({ width: 1440, height: 900 });
      await page.evaluate(() => window.__show(true));
      await page.waitForTimeout(900);
      await page.evaluate(() => window.__show(false));
      await page.waitForTimeout(400);
      box.prefs = { ...DEFAULTS }; // another device went back to 4 columns at 100%
      const { samples, final } = await sampleOpen(page, 1500);
      const seen = samples.filter((sample) => sample.seen);
      const widths = seen.map((sample) => sample.width);
      const from = widths[0];
      assert.ok(from > final.width + 100, `it opened at the last size it had (${from} px) and became narrower (${final.width} px)`);
      let worst = 0;
      for (let i = 1; i < seen.length; i++) worst = Math.max(worst, Math.abs(seen[i].width - seen[i - 1].width));
      assert.ok(worst < (from - final.width) / 3, `the width moves, it does not jump (worst step ${worst} px of ${from - final.width})`);
      const between = seen.filter((sample) => sample.width < from && sample.width > final.width);
      assert.ok(between.length >= 3, `several frames on the way (${between.length})`);
      assert.ok(between.some((sample) => sample.height !== seen[0].height && sample.height !== final.height) || seen[0].height === final.height,
        "the height moves along with the width");
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await t.test("the phone's sheet keeps the full width from its first frame", async () => {
      box.prefs = { columns: 6, iconScale: 1.25, maxHeight: 400 };
      box.prefsDelay = 400;
      const { page, errors } = await openPage(browser, origin, { width: 390, height: 844, mobile: true, path: "/?surface=sheet" });
      const widths = await page.evaluate(() => new Promise((done) => {
        const seen = [];
        const start = performance.now();
        const tick = () => {
          const panel = document.querySelector("[data-app-drawer]");
          if (panel) seen.push(panel.offsetWidth);
          if (performance.now() - start < 1200) requestAnimationFrame(tick);
          else done([...new Set(seen)]);
        };
        requestAnimationFrame(tick);
      }));
      assert.equal(widths.length, 1, `one width throughout (${widths.join(", ")})`);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    function checkOpenFor(name, { samples, final }, label) {
      if (name === "a phone") {
        // The phone's panel spans the screen, so the saved columns do not set its width there.
        const seen = samples.filter((sample) => sample.seen);
        assert.ok(seen.length > 10, `${label}: the panel was seen`);
        assert.deepEqual([...new Set(seen.map((sample) => sample.width))], [final.width], `${label}: one width on a phone`);
        let worst = 0;
        for (let i = 1; i < seen.length; i++) worst = Math.max(worst, Math.abs(seen[i].height - seen[i - 1].height));
        assert.ok(worst <= 4, `${label} on a phone: the height never steps by more than 4 px (worst ${worst})`);
        assert.ok(Math.abs(seen.at(-1).height - final.height) <= 1, `${label} on a phone: it ends at the settled height`);
        const heights = [...new Set(seen.map((sample) => sample.height))];
        assert.ok(heights.every((height) => Math.abs(height - final.height) <= 1), `${label} on a phone: the open starts from the final height (${heights.join(", ")})`);
        return;
      }
      checkOpen(samples, final, label);
    }
  });
});

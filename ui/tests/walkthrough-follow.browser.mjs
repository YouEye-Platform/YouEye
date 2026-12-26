// YOUEYE_BROWSER_TEST=1 node --test tests/walkthrough-follow.browser.mjs
// The walkthrough on a home that changes under it: the light stays on Drive's tile while installs come, go and end
// above it, never lands on something that covers the tile, and the tour starts at once in a wide installed window.
import assert from "node:assert/strict";
import test from "node:test";
import { skip, withSurface } from "./browser/harness.mjs";

const source = `
  import { Navbar } from "@/components/layout/navbar";
  import { PhoneHome } from "@/components/dashboard/phone-home";
  import { Walkthrough } from "@/components/walkthrough/walkthrough";
  import Drawer from "@/app/embed/drawer/page";
  const W = (widgetType, positionX, positionY, order) => ({ id: "w-" + widgetType, widgetType, appId: null, positionX, positionY,
    width: 20, height: 8, settings: {}, order, page: 0 });
  const defaults = [W("server-name", 40, 18, 0), W("greeting", 30, 32, 1), W("clock", 82, 5, 2), W("bookmarks", 25, 80, 3)];
  function Fixture() {
    if (location.pathname === "/embed/drawer") return <Drawer />;
    if (location.pathname.startsWith("/embed/")) return null;
    return <>
      <Navbar username="Sam" email="person@example.test" isAdmin siteName="Maple" hideOnPhone />
      <main style={{ position: "fixed", inset: 0, background: "#e0ecf2" }}>
        {innerWidth <= 640 && <PhoneHome isAdmin widgets={defaults} initialLayout={null} renderWidgetGallery={() => null}
          onOpenWallpaper={() => {}} onOpenSettings={() => {}} />}
      </main>
      <Walkthrough name="Sam" isAdmin unseen={false} unfinished={false} />
    </>;
  }
`;

const app = (id, name, order) => ({ id, name, order, launcher_order: order, launcher_visible: true,
  icon: id === "platform-drive" ? "/icons/drive.svg" : null, url: "/app/" + id, status: "running", folder_id: null });
const job = (appId, state) => ({ id: "job-" + appId, kind: "install", appId, name: appId[0].toUpperCase() + appId.slice(1), state,
  queuedAt: new Date().toISOString(),
  ...(state === "done" || state === "failed" ? { endedAt: new Date().toISOString() } : {}),
  ...(state === "failed" ? { error: "The download did not finish. Check the internet connection and try again." } : {}) });

/** The box behind the page: its apps and its install queue, changed by the test. */
let apps, queue, revision = 1;
const base = () => [app("nextcloud", "Nextcloud", 1), app("platform-drive", "Drive", 99999),
  app("platform-market", "Market", 100000), app("platform-settings", "Settings", 100000)];
function send(jobs) {
  queue = { schema: "youeye.install-queue/1", bootId: "11111111-2222", revision: ++revision, blockedBy: null, jobs };
}
const api = ({ path }) => {
  if (path.endsWith("/install-queue")) return { json: queue };
  if (path.endsWith("/header/config")) return { json: { branding: { site_name: "Maple" } } };
  if (path.endsWith("/apps/drawer")) {
    return { json: { apps, pins: [], suggestions: apps.filter((a) => a.order < 99999).map((a) => a.id).slice(0, 4), folders: [] } };
  }
  return { json: { unread_count: 0, notifications: [] } };
};

const button = (page, name) => page.locator(".ye-tour-panel").getByRole("button", { name, exact: true });
/** What is on screen: the stop, the light, Drive's tile, the pages' box and the row. */
const look = (page) => page.evaluate(() => {
  const box = (el) => { if (!el) return null; const { left, top, right, bottom } = el.getBoundingClientRect(); return { left, top, right, bottom }; };
  return { stop: document.querySelector("[data-stop]")?.dataset.stop, light: box(document.querySelector(".ye-tour-light")),
    drive: box(document.querySelector('[data-home-key="a:platform-drive"]')), pages: box(document.querySelector('[aria-label="Home pages"]')),
    row: box(document.querySelector("[data-install-row]")) };
});
/** The light is on Drive's whole tile, 8px around it, and the tile is in view. */
function onDrive({ stop, light, drive, pages }) {
  return stop === "drive" && Math.abs(light.left - (drive.left - 8)) <= 2 && Math.abs(light.right - (drive.right + 8)) <= 2
    && Math.abs(light.top - (drive.top - 8)) <= 2 && Math.abs(light.bottom - (drive.bottom + 8)) <= 2
    && drive.top >= pages.top - 1 && drive.bottom <= pages.bottom + 1;
}

async function open(browser, origin, width, height, { standalone = false } = {}) {
  const mobile = width <= 640;
  const context = await browser.newContext({ viewport: { width, height }, isMobile: mobile, hasTouch: mobile });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  if (standalone) {
    // Chromium cannot emulate an installed window here: its media query is made to match, in scripts and in the stylesheet.
    await page.addInitScript(() => {
      const media = window.matchMedia.bind(window);
      window.matchMedia = (query) => media(query.replaceAll("(display-mode: standalone)", "(min-width: 1px)"));
    });
    await page.route("**/app.css", async (route) => {
      const answer = await route.fetch();
      await route.fulfill({ response: answer, body: (await answer.text()).replace(/\(display-mode:\s*standalone\)/g, "(min-width: 1px)") });
    });
  }
  await page.goto(origin + "/?walkthrough=1");
  await page.locator('[data-stop="welcome"]').waitFor();
  await page.waitForTimeout(1000);
  return page;
}
async function toDrive(page) {
  await button(page, "Show me").click();
  await page.locator('[data-stop="apps"]').waitFor();
  await page.waitForTimeout(500);
  await button(page, "Next").click();
  await page.locator('[data-stop="drive"]').waitFor();
}
/** The home reads its queue again, as when it comes back into view. */
const readAgain = (page) => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));

test("the light stays on Drive's tile while installs change the home under the open stop", { skip, timeout: 120000 }, async (t) => {
  await withSurface({ source, api }, async ({ browser, origin }) => {
    const two = [job("immich", "running"), job("jellyfin", "waiting")];
    for (const [what, before, after, added] of [
      ["an install ends and its app sorts before Drive", two, [job("immich", "done"), job("jellyfin", "running")], [app("immich", "Immich", 2)]],
      ["the row goes", two, [], []],
      ["an install fails, so the row grows", two, [job("immich", "failed"), job("jellyfin", "running")], []],
      ["the row comes", [], two, []],
    ]) await t.test(what, async () => {
      apps = base();
      send(before);
      const page = await open(browser, origin, 430, 932);
      await toDrive(page);
      // Longer than the time the opening of a stop is followed.
      await page.waitForTimeout(3000);
      const start = await look(page);
      assert.ok(onDrive(start), `${what}, before: ${JSON.stringify(start)}`);
      apps = [...apps, ...added];
      send(after);
      await readAgain(page);
      await page.waitForFunction((from) => {
        const tile = document.querySelector('[data-home-key="a:platform-drive"]')?.getBoundingClientRect();
        return tile && (Math.abs(tile.top - from.top) > 4 || Math.abs(tile.left - from.left) > 4);
      }, start.drive, { timeout: 8000 });
      await page.waitForTimeout(1800);
      const end = await look(page);
      assert.ok(onDrive(end), `${what}, after: ${JSON.stringify({ start, end })}`);
      await page.context().close();
    });
  });
});

test("a Drive tile below the pages' edge is brought into view, never lit through the bar", { skip, timeout: 60000 }, async () => {
  await withSurface({ source, api }, async ({ browser, origin }) => {
    apps = [...base(), ...Array.from({ length: 5 }, (_, i) => app("app" + i, "App " + i, 10 + i))].sort((a, b) => a.order - b.order);
    send([job("immich", "running"), job("jellyfin", "waiting"), job("vaultwarden", "waiting")]);
    const page = await open(browser, origin, 412, 915);
    const hidden = await look(page);
    assert.ok(hidden.drive.bottom > hidden.pages.bottom + 1, `the tile starts below the edge: ${JSON.stringify(hidden)}`);
    assert.match(await page.locator("#tour-text").innerText(), /in 4 stops/);
    await toDrive(page);
    await page.waitForTimeout(1200);
    const lit = await look(page);
    assert.ok(onDrive(lit), JSON.stringify(lit));
    await page.context().close();
  });
});

test("an installed window wider than a phone starts its tour at once", { skip, timeout: 60000 }, async () => {
  await withSurface({ source, api }, async ({ browser, origin }) => {
    apps = base();
    send([]);
    for (const [width, height] of [[1024, 768], [1440, 900]]) {
      const page = await open(browser, origin, width, height, { standalone: true });
      const text = await page.locator("#tour-text").innerText();
      assert.match(text, /in 3 stops/, `${width}x${height}`);
      // Timed in the page itself, so a slow test machine's own steps do not count.
      const waited = await page.evaluate(() => new Promise((done) => {
        const pressed = performance.now();
        document.querySelector(".ye-tour-panel [data-primary]").click();
        (function check() {
          if (document.querySelector('[data-stop="apps"]')) done(performance.now() - pressed);
          else requestAnimationFrame(check);
        })();
      }));
      assert.ok(waited < 600, `${width}x${height}: the first stop after ${Math.round(waited)} ms`);
      for (const id of ["apps", "more", "you"]) {
        await page.locator(`[data-stop="${id}"]`).waitFor();
        await button(page, id === "you" ? "Done" : "Next").click();
      }
      await page.context().close();
    }
  });
});

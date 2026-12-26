// YOUEYE_BROWSER_TEST=1 node --test tests/walkthrough-button.browser.mjs
// "Show me around" on a new person's home, over the real widget grid and phone home: it comes after the welcome, stays
// after Not now, Skip, Esc and a reload in the middle, and goes for good once the tour is finished or it is put away,
// in the other tab too. It covers no tile, widget, dot or install row, and steps aside while the home is edited.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { skip, withSurface, openPage } from "./browser/harness.mjs";

const source = `
  import { useEffect, useState } from "react";
  import { Navbar } from "@/components/layout/navbar";
  import { WidgetGrid } from "@/components/dashboard/widget-grid";
  import { Walkthrough } from "@/components/walkthrough/walkthrough";
  import Drawer from "@/app/embed/drawer/page";
  const W = (widgetType, positionX, positionY, order) => ({ id: "w-" + widgetType, widgetType, appId: null, positionX, positionY,
    width: 20, height: 8, settings: {}, order, page: 0 });
  // What a new person gets (the dashboard's default home).
  const defaults = [W("server-name", 40, 18, 0), W("greeting", 30, 32, 1), W("clock", 82, 5, 2), W("bookmarks", 25, 80, 3)];
  function Home() {
    const [person, setPerson] = useState(null);
    useEffect(() => { fetch("/api/person").then((r) => r.json()).then(setPerson); }, []);
    if (!person) return null;
    return <div className="relative min-h-screen max-[640px]:h-dvh max-[640px]:min-h-0 max-[640px]:overflow-hidden">
      <Navbar username="Sam" email="person@example.test" isAdmin={person.admin} siteName="Maple" hideOnPhone />
      <main className="ye-phone-home relative h-[calc(100vh-3.5rem)] overflow-hidden max-[640px]:h-dvh">
        <WidgetGrid widgets={defaults} username="Sam" isAdmin={person.admin} />
      </main>
      <Walkthrough name="Sam" isAdmin={person.admin} unseen={!person.seen} unfinished={!person.done} />
    </div>;
  }
  function Fixture() {
    if (location.pathname === "/embed/drawer") return <Drawer />;
    return location.pathname.startsWith("/embed/") ? null : <Home />;
  }
`;

const app = (id, order) => ({ id, name: id === "platform-drive" ? "Drive" : "App " + id, order, launcher_order: order, launcher_visible: true,
  icon: null, url: "/app/" + id, status: "running", folder_id: null });
/** One box per test: a person, their apps and the install queue. */
function box({ admin = true, count = 6, queue = [], seen = false, done = false } = {}) {
  const person = { admin, seen, done };
  const apps = [app("platform-drive", 0), ...Array.from({ length: count }, (_, i) => app("a" + i, i + 1))];
  const api = ({ method, path }) => {
    if (path === "/api/person") return { json: person };
    if (path.endsWith("/walkthrough-seen")) { const first = !person.seen; person.seen = true; return { json: { first } }; }
    if (path.endsWith("/walkthrough-done")) { person.done = true; return { json: { done: true } }; }
    if (path.endsWith("/header/config")) return { json: { branding: { site_name: "Maple" } } };
    if (path.endsWith("/apps/drawer")) return { json: { apps, pins: [], suggestions: apps.slice(0, 4).map((a) => a.id), folders: [] } };
    if (path.endsWith("/install-queue")) return { json: { schema: "youeye.install-queue/1", bootId: "11111111-2222", revision: 1, blockedBy: null, jobs: queue } };
    return method === "GET" ? { json: { unread_count: 0, notifications: [] } } : { json: { ok: true } };
  };
  return { person, api };
}

const dir = process.env.WALKTHROUGH_SHOTS;
const shot = async (page, name) => { if (dir) { mkdirSync(dir, { recursive: true }); await page.screenshot({ path: join(dir, name + ".png") }); } };
const inTour = (page, name) => page.locator(".ye-tour-panel").getByRole("button", { name, exact: true });
const theButton = (page) => page.getByRole("button", { name: "Show me around", exact: true });
const focusOn = (page, name) => page.waitForFunction((is) => document.activeElement?.dataset.walkthrough === is, name);
const welcome = (page) => page.locator('[data-stop="welcome"]').waitFor();
async function finish(page) {
  await inTour(page, "Show me").click();
  while (await inTour(page, "Done").count() === 0) {
    const at = await page.locator("[data-stop]").getAttribute("data-stop");
    if (at !== "welcome") await inTour(page, "Next").click();
    await page.waitForFunction((from) => document.querySelector("[data-stop]")?.dataset.stop !== from, at);
  }
  await inTour(page, "Done").click();
  await page.locator(".ye-tour").waitFor({ state: "detached" });
}
const sizes = { computer: { width: 1280, height: 800 }, phone: { width: 390, height: 844, mobile: true } };

for (const [surface, size] of Object.entries(sizes)) for (const admin of [true, false]) {
  test(`${admin ? "an admin" : "a member"} on a ${surface}: Not now, Skip, Esc, a reload, then Done`, { skip, timeout: 60000 }, async () => {
    const { person, api } = box({ admin });
    await withSurface({ source, api }, async ({ browser, origin }) => {
      const { page, errors } = await openPage(browser, origin, size);
      page.setDefaultTimeout(6000);
      const picture = surface === "phone" ? "you" : "picture";
      assert.equal(await theButton(page).count(), 0, "the welcome comes first");
      await welcome(page);
      assert.equal(person.seen, true);
      assert.equal(await theButton(page).count(), 0);

      await inTour(page, "Not now").click();
      await page.locator(".ye-tour-note").getByText("Settings, Profile").waitFor();
      await theButton(page).waitFor();
      await focusOn(page, picture);
      await page.waitForTimeout(300);
      await shot(page, `${surface}-note`);
      await inTour(page, "OK").click();
      await shot(page, `${surface}-button`);

      await theButton(page).click();
      await welcome(page);
      await inTour(page, "Show me").click();
      await page.locator('[data-stop="apps"]').waitFor();
      await inTour(page, "Skip").click();
      await theButton(page).waitFor();
      await focusOn(page, picture);

      await theButton(page).click();
      await welcome(page);
      await page.keyboard.press("Escape");
      await theButton(page).waitFor();

      // A reload in the middle keeps the tour within reach, and the welcome doesn't come back by itself.
      await theButton(page).click();
      await inTour(page, "Show me").click();
      await page.locator('[data-stop="apps"]').waitFor();
      await page.reload();
      await theButton(page).waitFor();
      await page.waitForTimeout(1100);
      assert.equal(await page.locator(".ye-tour").count(), 0);
      assert.equal(person.done, false);

      await theButton(page).click();
      await finish(page);
      assert.equal(await theButton(page).count(), 0);
      assert.equal(await page.locator(".ye-tour-note").count(), 0);
      await focusOn(page, picture);
      await page.waitForTimeout(100);
      assert.equal(person.done, true);
      await page.reload();
      await page.locator(`[data-walkthrough="${picture}"]`).waitFor();
      await page.waitForTimeout(1100);
      assert.equal(await page.locator("[data-tour-button], .ye-tour").count(), 0);

      // Settings, Profile leads here: the tour opens, and nothing stays behind.
      await page.goto(origin + "/?walkthrough=1");
      await welcome(page);
      assert.equal(new URL(page.url()).search, "");
      await inTour(page, "Not now").click();
      await page.locator(".ye-tour-note").waitFor();
      assert.equal(await theButton(page).count(), 0);
      assert.deepEqual(errors, []);
    });
  });
}

test("two tabs: one welcome, and the button goes in both", { skip, timeout: 60000 }, async () => {
  const { api } = box();
  await withSurface({ source, api }, async ({ browser, origin, calls }) => {
    const { page: one } = await openPage(browser, origin, sizes.computer);
    const two = await one.context().newPage();
    await two.goto(origin);
    await one.waitForTimeout(1500);
    const open = [await one.locator(".ye-tour").count(), await two.locator(".ye-tour").count()];
    assert.equal(open[0] + open[1], 1);
    const [first, other] = open[0] ? [one, two] : [two, one];
    await theButton(other).waitFor();
    await inTour(first, "Not now").click();
    await theButton(first).waitFor();
    await theButton(first).hover();
    await first.getByRole("button", { name: "Hide this", exact: true }).click();
    assert.equal(await theButton(first).count(), 0);
    await theButton(other).waitFor({ state: "detached" });
    assert.equal(calls.filter((c) => c.path.endsWith("/walkthrough-done")).length, 1);
  });
});

test("put away: the × on hover and for the keyboard, Hide this on a long press", { skip, timeout: 60000 }, async () => {
  const { person, api } = box({ seen: true });
  await withSurface({ source, api }, async ({ browser, origin }) => {
    const { page } = await openPage(browser, origin, sizes.computer);
    const cross = page.locator("[data-tour-hide]");
    await theButton(page).waitFor();
    const opacity = () => cross.evaluate((el) => getComputedStyle(el).opacity);
    assert.equal(await opacity(), "0");
    await theButton(page).hover();
    assert.equal(await opacity(), "1");
    await shot(page, "computer-hover");
    await page.mouse.move(600, 300);
    assert.equal(await opacity(), "0");
    await theButton(page).focus();
    await page.keyboard.press("Tab");
    assert.equal(await opacity(), "1");
    await page.keyboard.press("Enter");
    assert.equal(await theButton(page).count(), 0);
    await focusOn(page, "picture");
    await page.waitForTimeout(100);
    assert.equal(person.done, true);

    person.done = false;
    const { page: phone } = await openPage(browser, origin, sizes.phone);
    await theButton(phone).waitFor();
    const cdp = await phone.context().newCDPSession(phone);
    const { x, y, width, height } = await theButton(phone).boundingBox();
    const press = async (ms) => {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x + width / 2, y: y + height / 2 }] });
      await phone.waitForTimeout(ms);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await phone.waitForTimeout(300);
    };
    await press(700);
    const ask = phone.locator("[data-tour-ask]");
    assert.equal(await ask.innerText(), "Hide this");
    assert.equal(await phone.locator(".ye-tour").count(), 0, "a long press doesn't start the tour");
    await shot(phone, "phone-hold");
    await phone.touchscreen.tap(200, 200);
    assert.equal(await ask.count(), 0);
    await press(700);
    await ask.tap();
    assert.equal(await theButton(phone).count(), 0);
    await phone.waitForTimeout(100);
    assert.equal(person.done, true);
  });
});

test("it covers no tile, widget, dot, bar or install row, and steps aside while the home is edited", { skip, timeout: 90000 }, async () => {
  const job = (appId, state) => ({ id: "job-" + appId, kind: "install", appId, name: appId, state, queuedAt: new Date().toISOString() });
  const { api, person } = box({ seen: true, count: 45 });
  const { api: installing } = box({ seen: true, count: 45, queue: [job("immich", "running"), job("jellyfin", "waiting")] });
  let current = api;
  await withSurface({ source, api: (...request) => current(...request) }, async ({ browser, origin }) => {
    for (const busy of [false, true]) {
      current = busy ? installing : api;
      await Promise.all([[360, 640], [390, 844], [412, 915], [430, 932], [1280, 800], [700, 600]].map(async ([width, height]) => {
        const mobile = width <= 640;
        const { page } = await openPage(browser, origin, { width, height, mobile });
        await theButton(page).waitFor();
        await page.locator(mobile ? "[data-home-apps-known]" : "[data-tour-button]").waitFor();
        if (busy) await page.locator("[data-install-row]").waitFor();
        await page.waitForTimeout(700);
        await shot(page, `${width}x${height}${busy ? "-installing" : ""}`);
        const found = await page.evaluate(() => {
          const r = (el) => el.getBoundingClientRect();
          const b = r(document.querySelector("[data-tour-open]"));
          const pages = document.querySelector("[data-home-pages]");
          const edge = pages ? r(pages).bottom : innerHeight;
          const things = [...document.querySelectorAll("[data-home-key], [data-widget-id], [data-install-row], [data-page-marker], [data-page-marker] ~ *, .ye-shell")]
            .filter((el) => !el.closest("[data-tour-button]") && r(el).width);
          return { size: [b.width, b.height], tiles: things.length, inside: b.left >= 0 && b.right <= innerWidth && b.bottom <= innerHeight,
            covered: things.filter((el) => {
              const o = r(el), bottom = el.matches("[data-home-key]") ? Math.min(o.bottom, edge) : o.bottom;
              return o.left < b.right && o.right > b.left && o.top < b.bottom - .5 && bottom > b.top + .5;
            }).map((el) => el.outerHTML.slice(0, 160)) };
        });
        assert.deepEqual(found.size, [44, 44]);
        assert.ok(found.inside && (!mobile || found.tiles > 10), JSON.stringify(found));
        assert.deepEqual(found.covered, [], `${width}x${height}${busy ? ", installing" : ""}`);
        await page.evaluate(() => window.dispatchEvent(new CustomEvent("youeye:edit-home")));
        await page.locator("[data-home-editing]").waitFor();
        assert.equal(await page.locator("[data-tour-button]").isVisible(), false);
        await page.locator("[data-home-editing]").getByRole("button", { name: "Done", exact: true }).click();
        await page.locator("[data-tour-button]").waitFor({ state: "visible" });
        await page.context().close();
      }));
    }
    assert.equal(person.done, false);
  });
});

// "Your apps" on an admin's phone home in a real browser (docs/home.md): the row takes its room from the pages, which
// scroll down to their last rows then; every tile keeps its place, nothing moves under the finger while one is held, an
// app installed while the home is edited (or before the first snapshot) becomes a tile, the row comes back after the
// dashboard restarted, and an installed app's tile gets its address whenever the row shows it.
// YOUEYE_BROWSER_TEST=1 node --test tests/install-row.browser.mjs   (skips without it)
import test from "node:test";
import assert from "node:assert/strict";
import { skip, withSurface, openPage } from "./browser/harness.mjs";

const W = 390;
const H = 844;
const BOOT = "11111111-2222-4333-8444-555555555555";

// The app list's order is a0…a25; the first page is full on this screen without the row, two more apps on the second.
const source = `
  import { PhoneHome } from "@/components/dashboard/phone-home";
  const at = (n, first, columns = 4) => ({ key: "a:a" + n, row: Math.floor((n - first) / columns), col: (n - first) % columns });
  const range = (from, to) => Array.from({ length: to - from }, (_, i) => from + i);
  const layout = (perPage, second) => ({ version: 2, sizes: {}, hidden: [],
    pages: [range(0, perPage).map((n) => at(n, 0)), range(perPage, perPage + second).map((n) => at(n, perPage))] });
  function Fixture() {
    const query = new URLSearchParams(location.search);
    const perPage = Number(query.get("full"));
    const second = Number(query.get("second") ?? 2);
    return <PhoneHome isAdmin widgets={[]} initialLayout={layout(perPage, second)} renderWidgetGallery={() => null} onOpenWallpaper={() => {}} onOpenSettings={() => {}} />;
  }
`;

let saves = [];
let queue = null;
let apps = [];
let drawerFails = 0;
/** How the next reads of the app list go, one entry each. */
let drawer = [];
const app = (id) => ({ id, name: `App ${id}`, icon: null, custom_icon_url: null, url: `/opened-${id}`, status: "running", order: apps.length });
const job = (appId, state, more = {}) => ({
  id: `job-${appId}`, kind: "install", appId, name: `App ${appId}`, state, queuedAt: new Date(Date.now() - 60_000).toISOString(),
  ...(state === "done" || state === "failed" ? { endedAt: new Date().toISOString() } : {}), ...more,
});
let revision = 1;
const send = (jobs) => { queue = { schema: "youeye.install-queue/1", bootId: BOOT, revision: (revision += 1), blockedBy: null, jobs }; };
const api = ({ method, path }, body) => {
  if (method === "PUT" && path === "/api/v1/home/phone") { saves.push(body); return { json: { ok: true } }; }
  if (path === "/api/v1/apps/install-queue") return { json: queue };
  if (path === "/api/v1/apps/drawer") {
    const next = drawer.shift();
    if (next) return new Promise((done) => setTimeout(() => done(next.ok ? { json: { apps } } : { status: 503, json: {} }), next.ms));
    if (drawerFails > 0) { drawerFails -= 1; return { status: 503, json: {} }; }
    return { json: { apps } };
  }
  if (method === "GET") return { json: {} };
  return undefined;
};

/** Touch through CDP, each event stamped with its time (see phone-home.browser.mjs). */
function touch(cdp) {
  let t = Date.now() / 1000;
  const event = (type, points, ms) => { t += ms / 1000; return cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points, timestamp: t }); };
  return {
    start: (x, y) => event("touchStart", [{ x, y, id: 1 }], 0),
    move: (x, y) => event("touchMove", [{ x, y, id: 1 }], 16),
    end: () => event("touchEnd", [], 16),
    async path(x0, y0, x1, y1, steps) {
      for (let i = 1; i <= steps; i++) await event("touchMove", [{ x: x0 + ((x1 - x0) * i) / steps, y: y0 + ((y1 - y0) * i) / steps, id: 1 }], 16);
    },
    async wait(page, ms) { await page.waitForTimeout(ms); t += ms / 1000; },
  };
}
const boxOf = (page, id) => page.locator(`[data-home-key="a:${id}"]`).boundingBox();
const centre = (b) => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
const rowsShown = (page) => page.evaluate(() => Math.round((document.querySelector("[data-home-grid]").offsetHeight + 14) / 100));
async function until(page, fn, what, ms = 4000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await page.waitForTimeout(40);
  }
  assert.fail(`${what} (last: ${JSON.stringify(last)})`);
}
const places = (layout) => Object.fromEntries(layout.pages.flatMap((spots, page) => spots.map((s) => [s.key, `${page}:${s.row}:${s.col}`])));

async function measureFull(browser, origin, height = H) {
  send([]);
  apps = [app("a0")];
  const { page } = await openPage(browser, origin, { width: W, height, mobile: true, path: "/?full=4" });
  await page.locator('[data-home-key="a:a0"]').waitFor();
  const rows = await rowsShown(page);
  await page.context().close();
  return rows;
}

async function open(browser, origin, perPage, jobs, { height = H, second = 2 } = {}) {
  saves = [];
  drawerFails = 0;
  apps = [];
  for (let n = 0; n < perPage + second; n++) apps.push(app(`a${n}`));
  send(jobs);
  const opened = await openPage(browser, origin, { width: W, height, mobile: true, path: `/?full=${perPage}&second=${second}` });
  await opened.page.locator('[data-home-key="a:a1"] a').waitFor();
  return { ...opened, finger: touch(await opened.page.context().newCDPSession(opened.page)) };
}

const PAGES = '[aria-label="Home pages"]';
const counts = (layout) => layout.pages.map((spots) => spots.length);
const pageCount = (page) => page.locator(`${PAGES} section`).count();
const scrollTop = (page) => page.evaluate((sel) => document.querySelector(sel).scrollTop, PAGES);
const turnTo = (page, n) => page.evaluate(([sel, left]) => document.querySelector(sel).scrollTo({ left, behavior: "instant" }), [PAGES, n * W]);
const noSnapshot = { schema: "youeye.install-queue/1", bootId: "none-yet", revision: 0, blockedBy: null, jobs: [] };
const editHome = async (page) => {
  await page.evaluate(() => window.dispatchEvent(new Event("youeye:edit-home")));
  await page.getByRole("button", { name: "Done" }).waitFor();
};
/** A hold may save the home, but only as it was: `perPage` apps in order, then the second page's. */
const assertUnmoved = (perPage, second) => {
  for (const layout of saves) {
    assert.deepEqual(counts(layout), [perPage, second], "as many apps on each page as before");
    const now = places(layout);
    for (let n = 0; n < perPage + second; n++) {
      const at = n < perPage ? n : n - perPage;
      assert.equal(now[`a:a${n}`], `${n < perPage ? 0 : 1}:${Math.floor(at / 4)}:${at % 4}`, `a${n} keeps its place`);
    }
  }
};
/** Every app on the page in view that cannot be brought wholly into the pages' box by a finger that scrolls down
 *  (a script also scrolls a box with hidden overflow, a finger does not). */
const unreachable = (page, n) => page.evaluate(([sel, index]) => {
  const pages = document.querySelector(sel);
  const before = pages.scrollTop;
  const scrolls = getComputedStyle(pages).overflowY === "auto";
  const lost = [...pages.querySelectorAll("section")[index].querySelectorAll("[data-home-key]")].filter((el) => {
    const box = pages.getBoundingClientRect();
    if (scrolls) pages.scrollTop += el.getBoundingClientRect().top - box.top - 4;
    const r = el.getBoundingClientRect();
    return r.top < box.top - 1 || r.bottom > box.bottom + 1;
  }).map((el) => el.dataset.homeKey);
  pages.scrollTop = before;
  return lost;
}, [PAGES, n]);

test("the row of installs on an admin's phone home", { skip }, async () => {
  await withSurface({ source, api }, async ({ browser, origin }) => {
    const full = await measureFull(browser, origin);
    const perPage = full * 4;
    const installing = [job("zz", "running")];
    const withRow = async (jobs = installing, options = {}) => {
      const opened = await open(browser, origin, options.perPage ?? perPage, jobs, options);
      await opened.page.locator("[data-install-row]").waitFor();
      return opened;
    };
    const saved = async (page) => { await until(page, () => saves.length, "the home is saved"); return saves.at(-1); };
    /** A finger pushes the pages up until they are at their end. */
    const panDown = async (page, finger) => {
      const b = await page.locator(PAGES).boundingBox();
      await finger.start(W / 2, b.y + b.height - 60);
      await finger.path(W / 2, b.y + b.height - 60, W / 2, b.y + 20, 20);
      await finger.end();
      await until(page, async () => (await scrollTop(page)) > 40, "the pages scroll down");
      await page.waitForTimeout(500);
    };

    await test.test("an app moved while the row shows: every other app keeps its page and place; nothing moves under the finger", async () => {
      const { page, errors, finger } = await withRow();
      assert.equal(await rowsShown(page), full, "the grid is the home's own");
      assert.equal(await pageCount(page), 2, "no page more than saved");
      const from = await boxOf(page, "a0");
      const still = await boxOf(page, "a6");
      const to = await boxOf(page, "a1");
      const p = centre(from);
      await finger.start(p.x, p.y);
      await finger.wait(page, 650);
      await page.getByRole("button", { name: "Done" }).waitFor({ timeout: 2000 });
      await page.waitForTimeout(500);
      assert.equal(await page.locator("[data-install-row]").count(), 0, "the row is gone while editing");
      const held = await boxOf(page, "a6");
      assert.ok(Math.abs(held.y - still.y) < 3 && Math.abs(held.x - still.x) < 3, `the grid stays under the finger (${still.y} → ${held.y})`);
      await finger.path(p.x, p.y, centre(to).x, p.y, 8);
      await finger.wait(page, 400);
      await finger.end();
      const layout = await saved(page);
      assert.deepEqual(counts(layout), [perPage, 2], "as many apps on each page as before");
      const now = places(layout);
      assert.equal(now["a:a0"], "0:0:1", "the app is where it was dropped");
      assert.equal(now["a:a1"], "0:0:0", "the one in its way took the free place");
      for (let n = 2; n < perPage; n++) assert.equal(now[`a:a${n}`], `0:${Math.floor(n / 4)}:${n % 4}`, `a${n} keeps its place`);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("an app in the last row: a finger scrolls to it; a hold that only trembles leaves it; it is dragged up from there", async () => {
      const { page, errors, finger } = await withRow();
      const last = `a${perPage - 1}`;
      await panDown(page, finger);
      const p = centre(await boxOf(page, last));
      const box = await page.locator(PAGES).boundingBox();
      assert.ok(p.y < box.y + box.height, "the last row is in view");
      await finger.start(p.x, p.y);
      await finger.wait(page, 650);
      await finger.move(p.x - 3, p.y + 2);
      await finger.wait(page, 400);
      const held = centre(await boxOf(page, last));
      assert.ok(Math.abs(held.y - p.y) < 12, `it stays under the finger (${p.y} → ${held.y})`);
      await finger.end();
      await page.waitForTimeout(900);
      assertUnmoved(perPage, 2);
      saves = [];
      await page.getByRole("button", { name: "Done" }).click();
      await page.locator("[data-install-row]").waitFor();
      await page.waitForTimeout(400);

      await panDown(page, finger);
      const q = centre(await boxOf(page, last));
      await finger.start(q.x, q.y);
      await finger.wait(page, 650);
      await finger.path(q.x, q.y, q.x, q.y - 200, 10);
      await finger.wait(page, 400);
      await finger.end();
      const layout = await saved(page);
      assert.deepEqual(counts(layout), [perPage, 2]);
      assert.equal(places(layout)[`a:${last}`], `0:${full - 3}:3`, "two rows higher");
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("held at the right side with a finger that hardly moves, an app still goes to the next page", async () => {
      const { page, finger } = await open(browser, origin, perPage, []);
      const b = await boxOf(page, "a3");
      const x = W - 32;
      await finger.start(x, b.y + 30);
      await finger.wait(page, 650);
      await finger.move(x + 3, b.y + 31);
      await finger.wait(page, 500);
      await until(page, () => page.evaluate(([sel, w]) => document.querySelector(sel).scrollLeft >= w - 1, [PAGES, W]), "the page turns");
      await finger.wait(page, 250);
      await finger.end();
      const layout = await saved(page);
      assert.match(places(layout)["a:a3"], /^1:/, "dropped on the second page");
      await page.context().close();
    });

    /** × on an app whose shrinking away is held open until `finish`. */
    const takeOff = (page, id) => page.evaluate((key) => {
      const animate = Element.prototype.animate;
      Element.prototype.animate = function (frames, options) {
        const animation = animate.call(this, frames, options);
        if (this.matches(`[data-home-key="${key}"]`) && options?.fill === "forwards") { animation.pause(); window.__finish = () => animation.finish(); }
        return animation;
      };
      document.querySelector(`[data-home-key="${key}"] button`).click();
    }, `a:${id}`);

    await test.test("an app taken off and Done tapped at once: the row is back, the others keep their saved places", async () => {
      const { page } = await withRow();
      await editHome(page);
      await takeOff(page, "a1");
      await page.getByRole("button", { name: "Done" }).click();
      await page.locator("[data-install-row]").waitFor();
      await page.evaluate(() => window.__finish());
      assert.deepEqual(counts(await saved(page)), [perPage - 1, 2]);
      await page.context().close();
    });

    await test.test("an app taken off, and another picked up before it had gone: it stays off, the others keep their pages", async () => {
      const { page, finger } = await withRow();
      await editHome(page);
      await page.waitForTimeout(500);
      await takeOff(page, "a1");
      const p = centre(await boxOf(page, "a4"));
      await finger.start(p.x, p.y);
      await finger.wait(page, 400);
      await finger.move(p.x + 6, p.y);
      await page.evaluate(() => window.__finish());
      await finger.wait(page, 200);
      await finger.path(p.x + 6, p.y, centre(await boxOf(page, "a5")).x, p.y, 8);
      await finger.wait(page, 400);
      await finger.end();
      await page.waitForTimeout(800);
      const layout = saves.at(-1);
      assert.equal(places(layout)["a:a1"], undefined, "it is not back");
      assert.deepEqual(counts(layout), [perPage - 1, 2]);
      assert.equal(places(layout)["a:a4"], "0:1:1", "the other one was moved");
      assert.equal(await page.locator('[data-home-key="a:a1"]').count(), 0);
      await page.context().close();
    });

    await test.test("an app taken off with the keyboard while another is held with the row's room kept: the pages stay as saved", async () => {
      const { page, finger } = await withRow();
      const p = centre(await boxOf(page, "a0"));
      await finger.start(p.x, p.y);
      await finger.wait(page, 650);
      await page.getByRole("button", { name: "Done" }).waitFor({ timeout: 2000 });
      await page.evaluate(() => document.querySelector('[data-home-key="a:a5"] button').click());
      await finger.wait(page, 600);
      await finger.end();
      await page.waitForTimeout(800);
      assert.deepEqual(counts(saves.at(-1)), [perPage - 1, 2]);
      assert.equal(places(saves.at(-1))["a:a5"], undefined);
      await page.context().close();
    });

    for (const move of [false, true]) {
      await test.test(`Esc while an app is held${move ? " and moved" : ""}: once it is let go the row is back and every app can be reached`, async () => {
        const { page, errors, finger } = await withRow();
        const p = centre(await boxOf(page, "a0"));
        await finger.start(p.x, p.y);
        await finger.wait(page, 650);
        await page.getByRole("button", { name: "Done" }).waitFor({ timeout: 2000 });
        if (move) { await finger.path(p.x, p.y, centre(await boxOf(page, "a1")).x, p.y, 8); await finger.wait(page, 300); }
        await page.keyboard.press("Escape");
        await page.waitForTimeout(100);
        assert.equal(await page.locator("[data-install-row]").count(), 0, "the row waits until the app is let go");
        await finger.end();
        await page.locator("[data-install-row]").waitFor();
        await page.waitForTimeout(700);
        assert.deepEqual(await unreachable(page, 0), []);
        assert.equal(await rowsShown(page), full);
        if (move) assert.deepEqual(counts(await saved(page)), [perPage, 2]);
        else assert.equal(saves.length, 0);
        assert.deepEqual(errors, []);
        await page.context().close();
      });
    }

    for (const hold of [true, false]) await test.test(`the row comes while an app is pressed (${hold ? "a hold" : "a tap"}): nothing is picked up, opened or saved`, async () => {
      const { page, errors, finger } = await open(browser, origin, perPage, []);
      const p = centre(await boxOf(page, "a12"));
      await finger.start(p.x, p.y);
      send(installing);
      await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
      await page.locator("[data-install-row]").waitFor({ timeout: 400 });
      if (hold) await finger.wait(page, 700);
      assert.equal(await page.getByRole("button", { name: "Done" }).count(), 0, "not picked up");
      await finger.end();
      await page.waitForTimeout(600);
      assert.equal(new URL(page.url()).pathname, "/", "the app under the finger now is not opened");
      assert.equal(saves.length, 0);
      assert.deepEqual(errors, []);
      // The next tap opens an app as ever.
      const q = centre(await boxOf(page, "a4"));
      await finger.start(q.x, q.y);
      await finger.end();
      await page.waitForURL("**/opened-a4", { timeout: 3000 });
      await page.context().close();
    });

    await test.test("the first list of apps shows although a second read, asked for by an install that ended, fails", async () => {
      send([job("a0", "done")]);
      apps = [app("a0"), app("a1")];
      drawer = [{ ms: 500, ok: true }, { ms: 0, ok: false }];
      const { page } = await openPage(browser, origin, { width: W, height: H, mobile: true, path: "/?full=2&second=0" });
      await page.locator('[data-home-key="a:a1"] a').waitFor({ timeout: 1800 });
      await page.context().close();
    });

    await test.test("an app still gliding to its place can be picked up again", async () => {
      const { page, finger } = await open(browser, origin, perPage, []);
      await editHome(page);
      await page.waitForTimeout(400);
      const p = centre(await boxOf(page, "a5"));
      await finger.start(p.x, p.y);
      await finger.wait(page, 400);
      await finger.path(p.x, p.y, p.x, p.y + 42, 6);
      await finger.end();
      await finger.wait(page, 30);
      await finger.start(p.x, p.y + 10);
      await finger.wait(page, 450);
      assert.equal(await page.locator('[data-home-key="a:a5"].outline-dashed').count(), 1, "held");
      await finger.end();
      await page.context().close();
    });

    const long = "The download stopped: the server that holds this app's files did not answer in time, and the box tried it three times.";
    const failures = ["x1", "x2", "x3"].map((id) => job(id, "failed", { error: long }));
    for (const height of [568, 667, H]) {
      await test.test(`${W}x${height}: every app can be scrolled to, whatever the row holds, and the scroll ends with the row`, async () => {
        const fits = (await measureFull(browser, origin, height)) * 4;
        for (const jobs of [installing, failures.slice(0, 1), [...installing, ...failures]]) {
          const { page, errors } = await withRow(jobs, { perPage: fits, height, second: fits });
          await page.waitForTimeout(200);
          assert.equal(await pageCount(page), 2);
          const room = (await page.locator(PAGES).boundingBox()).height;
          assert.ok(room >= 86 * 2, `two rows of apps fit the pages (${room} px, ${jobs.length} in the row)`);
          for (const n of [0, 1]) { await turnTo(page, n); assert.deepEqual(await unreachable(page, n), [], `page ${n + 1}`); }
          await page.evaluate((sel) => { document.querySelector(sel).scrollTop = 500; }, PAGES);
          assert.ok((await scrollTop(page)) > 0, "scrolled");
          send([]);
          await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
          await page.locator("[data-install-row]").waitFor({ state: "detached" });
          await until(page, async () => (await scrollTop(page)) === 0, "the pages are whole again");
          assert.deepEqual(errors, []);
          await page.context().close();
        }
      });
    }

    await test.test("568x320: with the row there is room for a whole app, and every one can be scrolled to", async () => {
      apps = Array.from({ length: 12 }, (_, n) => app(`a${n}`));
      send([...installing, ...failures]);
      const { page, errors } = await openPage(browser, origin, { width: 568, height: 320, mobile: true, path: "/?full=12&second=0" });
      await page.locator("[data-install-row]").waitFor();
      await page.locator('[data-home-key="a:a1"] a').waitFor();
      await page.waitForTimeout(300);
      assert.deepEqual(await unreachable(page, 0), []);
      assert.ok((await page.locator("[data-install-row]").boundingBox()).height >= 60, "the row can still be read");
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("a small phone with two full pages: an app held still, or by a finger that trembles, is not moved", async () => {
      const small = 667;
      const fits = (await measureFull(browser, origin, small)) * 4;
      const { page, errors, finger } = await withRow(installing, { perPage: fits, height: small, second: fits });
      const last = `a${fits * 2 - 1}`;
      for (const tremble of [false, true]) {
        await turnTo(page, 1);
        await page.waitForTimeout(200);
        await panDown(page, finger);
        const p = centre(await boxOf(page, last));
        await finger.start(p.x, p.y);
        await finger.wait(page, 650);
        await page.getByRole("button", { name: "Done" }).waitFor({ timeout: 2000 });
        if (tremble) await finger.move(p.x - 3, p.y + 2);
        await finger.wait(page, 500);
        await finger.end();
        await page.waitForTimeout(900);
        if (!tremble) assert.equal(saves.length, 0, "held still: nothing is saved");
        assertUnmoved(fits, fits);
        await page.getByRole("button", { name: "Done" }).click();
        await page.locator("[data-install-row]").waitFor();
        assert.equal(await pageCount(page), 2, "no new page");
      }
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("the first answer had no installs (the dashboard restarted): an app that ended before the next one is a tile", async () => {
      saves = [];
      drawerFails = 0;
      apps = [app("a0"), app("a1")];
      queue = noSnapshot;
      const { page, errors } = await openPage(browser, origin, { width: W, height: H, mobile: true, path: "/?full=2&second=0" });
      await page.locator('[data-home-key="a:a1"] a').waitFor();
      await page.waitForTimeout(300);
      apps.push(app("zz"));
      send([job("zz", "done"), job("yy", "running")]);
      await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
      await page.locator('[data-home-key="a:zz"]').waitFor({ state: "attached", timeout: 3000 });
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("the dashboard restarted during an install: the row is asked for again, and the app becomes a tile", async () => {
      const { page, errors } = await withRow([job("x1", "failed", { error: "No answer." })]);
      queue = noSnapshot;
      await page.locator("[data-install-row]").waitFor({ state: "detached", timeout: 7000 });
      apps.push(app("zz"));
      send([job("zz", "done"), job("yy", "running")]);
      await page.locator("[data-install-row]").waitFor({ timeout: 7000 });
      await page.locator('[data-home-key="a:zz"]').waitFor({ state: "attached", timeout: 3000 });
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("an app installed while the home is edited becomes a tile", async () => {
      const { page, errors } = await withRow();
      await editHome(page);
      apps.push(app("zz"));
      send([job("zz", "done")]);
      await page.locator('[data-home-key="a:zz"]').waitFor({ state: "attached", timeout: 9000 });
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("an installed app's tile gets its address whenever the row shows it, also after a read that failed", async () => {
      const { page } = await open(browser, origin, perPage, [job("a0", "done")]);
      await page.waitForTimeout(500);
      assert.equal(await page.locator("[data-install-row]").count(), 0, "all installed: no row");
      send([job("a0", "done"), job("zz", "running")]);
      drawerFails = 1;
      await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
      await page.locator("[data-install-row]").waitFor();
      await page.locator('[data-install-row] a[href="/opened-a0"]').waitFor({ timeout: 9000 });
      assert.equal(await page.locator('[data-tile-state="done"]').textContent(), "Open");
      await page.context().close();
    });
  });
});

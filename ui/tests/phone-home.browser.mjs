// The phone's home by touch in a real browser (Chromium's touch input through CDP, so the pages' own scrolling
// takes part): a press shrinks a tile at once, a quick swipe from an app turns the page and the dots' marker follows,
// a hold picks an app up without scrolling, dragged onto another app it takes its place and lifting the finger opens
// nothing, held at the side it goes to the next page, a widget's side dragged in makes it smaller and a tap on its
// corner steps its size; every change of layout moves the tiles with a spring (FLIP), and with Reduce Motion nothing
// moves. A tap opens the app from its icon and the way back shrinks into it.
// YOUEYE_BROWSER_TEST=1 node --test tests/phone-home.browser.mjs   (skips without it)
import test from "node:test";
import assert from "node:assert/strict";
import { skip, withSurface, openPage } from "./browser/harness.mjs";

const W = 390;
const H = 844;

const source = `
  import { PhoneHome } from "@/components/dashboard/phone-home";
  const widgets = [
    { id: "a", widgetType: "clock", positionX: 10, positionY: 10, width: 20, height: 10, order: 0, page: 0, settings: { homeKey: "a" } },
  ];
  const at = (key, row, col) => ({ key, row, col });
  const layout = {
    version: 2,
    pages: [
      [at("w:a", 0, 0), at("a:a1", 2, 0), at("a:a2", 2, 1), at("a:a3", 2, 2), at("a:a4", 2, 3), at("a:a5", 3, 0)],
      [at("a:b1", 0, 0), at("a:b2", 0, 1)],
    ],
    sizes: { "w:a": "4x2" },
    hidden: [],
  };
  function Fixture() {
    return <PhoneHome widgets={widgets} initialLayout={layout} renderWidgetGallery={() => null} onOpenWallpaper={() => {}} onOpenSettings={() => {}} nameOf={(w) => w.widgetType} />;
  }
`;

const ids = ["a1", "a2", "a3", "a4", "a5", "b1", "b2"];
const phoneSaves = [];
const api = ({ method, path }, body) => {
  if (method === "PUT" && path === "/api/v1/home/phone") { phoneSaves.push(body); return { json: { ok: true } }; }
  if (path === "/api/v1/apps/drawer") {
    return { json: { apps: ids.map((id, order) => ({ id, name: `App ${id}`, icon: null, custom_icon_url: null, url: `/opened-${id}`, status: "running", order })) } };
  }
  if (method === "GET") return { json: {} };
  return undefined;
};

/** Touch through CDP: each dispatch waits for a frame, so every event says when it happened, `ms` apart. */
function touch(cdp) {
  let t = Date.now() / 1000;
  const send = (type, points, ms) => { t += ms / 1000; return cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points, timestamp: t }); };
  return {
    start: (x, y) => send("touchStart", [{ x, y, id: 1 }], 0),
    move: (x, y, ms = 16) => send("touchMove", [{ x, y, id: 1 }], ms),
    end: (ms = 16) => send("touchEnd", [], ms),
    /** Moves from (x0, y0) to (x1, y1) in `steps` moves, `ms` apart. */
    async path(x0, y0, x1, y1, steps, ms = 16) {
      for (let i = 1; i <= steps; i++) await send("touchMove", [{ x: x0 + ((x1 - x0) * i) / steps, y: y0 + ((y1 - y0) * i) / steps, id: 1 }], ms);
    },
    /** Lets real time pass for timers in the page; the next event is stamped that much later. */
    async wait(page, ms) { await page.waitForTimeout(ms); t += ms / 1000; },
  };
}

const centre = async (page, key) => {
  const b = await page.locator(`[data-home-key="${key}"]`).boundingBox();
  return { x: b.x + b.width / 2, y: b.y + b.height / 2, box: b };
};
const scrollLeft = (page) => page.evaluate(() => document.querySelector('[aria-label="Home pages"]')?.scrollLeft ?? -1);
async function until(page, fn, what, ms = 3000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await page.waitForTimeout(40);
  }
  assert.fail(`${what} (last: ${JSON.stringify(last)})`);
}
async function nextSave(page, since) {
  await until(page, () => phoneSaves.length > since, "the home is saved");
  return phoneSaves.at(-1);
}
const spot = (layout, key) => {
  for (const [page, spots] of layout.pages.entries()) {
    const s = spots.find((x) => x.key === key);
    if (s) return { page, row: s.row, col: s.col };
  }
  return null;
};
/** Running animations that move an element under the pages (transform), by tile key. */
const movingTiles = (page) => page.evaluate(() => [...document.querySelectorAll("[data-home-key]")]
  .filter((el) => el.getAnimations().some((a) => a.effect?.getKeyframes().some((k) => k.transform && k.transform !== "none")))
  .map((el) => el.getAttribute("data-home-key")));

async function home(browser, origin, options = {}) {
  const opened = await openPage(browser, origin, { width: W, height: H, mobile: true, ...options });
  await opened.page.locator('[data-home-key="a:a1"] a').waitFor();
  const cdp = await opened.page.context().newCDPSession(opened.page);
  return { ...opened, cdp, finger: touch(cdp) };
}

test("the phone's home by touch in a real browser", { skip }, async () => {
  await withSurface({ source, api }, async ({ browser, origin }) => {
    await test.test("a press shrinks an app at once and lets go when the finger moves", async () => {
      const { page, errors, finger } = await home(browser, origin);
      const a1 = await centre(page, "a:a1");
      const face = page.locator('[data-home-key="a:a1"] [data-tile-face]');
      await finger.start(a1.x, a1.y);
      assert.equal(await face.evaluate((el) => el.style.transform), "scale(0.94)", "shrunk at once, no transition in");
      await finger.move(a1.x, a1.y + 14);
      assert.equal(await face.evaluate((el) => el.style.transform), "", "let go past 10 px");
      await finger.end();
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("a quick swipe from an app turns the page; the dots' marker follows the pages as they move", async () => {
      const { page, errors, finger } = await home(browser, origin);
      const a2 = await centre(page, "a:a2");
      const marker = () => page.evaluate(() => new DOMMatrixReadOnly(getComputedStyle(document.querySelector("[data-page-marker]")).transform).m41);
      assert.equal(await marker(), 0);
      await finger.start(a2.x, a2.y);
      await finger.path(a2.x, a2.y, a2.x - 70, a2.y, 4);
      const mid = await marker();
      assert.ok(mid > 0 && mid < 15, `mid-swipe the marker is between the dots (${mid})`);
      await finger.path(a2.x - 70, a2.y, a2.x - 110, a2.y, 2);
      await finger.end();
      await until(page, async () => Math.abs((await scrollLeft(page)) - W) <= 1, "on page 2");
      await until(page, async () => Math.abs((await marker()) - 15) < 0.5, "the marker on the second dot");
      assert.equal(new URL(page.url()).pathname, "/", "the swipe opened nothing");
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("a hold picks an app up without scrolling; onto another app it takes its place; lifting opens nothing", async () => {
      const { page, errors, finger } = await home(browser, origin);
      const a1 = await centre(page, "a:a1");
      const a5 = await centre(page, "a:a5"); // the row below, first column
      await finger.start(a1.x, a1.y);
      await finger.wait(page, 650);
      await page.getByRole("button", { name: "Done" }).waitFor({ timeout: 2000 });
      // Down onto a5: a move that a page would take as a scroll.
      await finger.path(a1.x, a1.y, a5.x, a5.y, 8);
      const lifted = await page.evaluate(() => {
        const ghost = [...document.querySelectorAll("body > div[aria-hidden='true']")].find((el) => el.style.transformOrigin);
        return ghost ? new DOMMatrixReadOnly(getComputedStyle(ghost).transform).a : null;
      });
      assert.ok(lifted > 1.05 && lifted <= 1.125, `the app is lifted (scale ${lifted})`);
      await finger.wait(page, 350);
      const moving = await movingTiles(page);
      assert.ok(moving.includes("a:a5"), `a5 moves out of the way with a spring (moving: ${moving})`);
      assert.equal(await page.evaluate(() => document.scrollingElement.scrollTop), 0, "the document never scrolled");
      assert.equal(await scrollLeft(page), 0, "the pages never scrolled");
      const since = phoneSaves.length;
      await finger.end();
      const saved = await nextSave(page, since);
      assert.deepEqual(spot(saved, "a:a1"), { page: 0, row: 3, col: 0 }, "a1 took a5's place");
      await page.waitForTimeout(500);
      assert.equal(new URL(page.url()).pathname, "/", "letting go after a hold opened nothing");
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("held at the right side, a carried app goes to the next page", async () => {
      const { page, errors, finger } = await home(browser, origin);
      const a3 = await centre(page, "a:a3");
      await finger.start(a3.x, a3.y);
      await finger.wait(page, 650);
      await finger.path(a3.x, a3.y, W - 8, a3.y, 6);
      await until(page, async () => Math.abs((await scrollLeft(page)) - W) <= 1, "the pages turned to page 2");
      // Away from the side before it turns again, and rest over a place there.
      await finger.path(W - 8, a3.y, W / 2, a3.y, 4);
      await finger.wait(page, 400);
      const since = phoneSaves.length;
      await finger.end();
      const saved = await nextSave(page, since);
      assert.equal(spot(saved, "a:a3")?.page, 1, "a3 is on the second page");
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("a widget's side dragged in makes it smaller; a tap on its corner steps its size", async () => {
      const { page, errors, finger } = await home(browser, origin);
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("youeye:edit-home")));
      const grip = page.locator('[data-home-key="w:a"] > div[data-cell-action][aria-hidden="true"]').nth(1); // right
      await grip.waitFor();
      const g = await grip.boundingBox();
      const step = (await centre(page, "w:a")).box.width / 4;
      let since = phoneSaves.length;
      await finger.start(g.x + g.width / 2, g.y + g.height / 2);
      await finger.path(g.x + g.width / 2, g.y + g.height / 2, g.x + g.width / 2 - 2 * step, g.y + g.height / 2, 10);
      await finger.wait(page, 150);
      assert.ok((await movingTiles(page)).includes("w:a"), "the widget morphs to its new size with a spring");
      await finger.end();
      let saved = await nextSave(page, since);
      assert.equal(saved.sizes["w:a"], "2x2");
      since = phoneSaves.length;
      const corner = page.getByRole("button", { name: /^Change the size of/ }).first();
      const c = await corner.boundingBox();
      await finger.start(c.x + c.width / 2, c.y + c.height / 2);
      await finger.end(60);
      saved = await nextSave(page, since);
      assert.notEqual(saved.sizes["w:a"], "2x2", `a tap steps to the next size (${saved.sizes["w:a"]})`);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("two apps taken off in quick succession both stay off", async () => {
      const { page, errors } = await home(browser, origin);
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("youeye:edit-home")));
      const one = page.getByRole("button", { name: "Take App a1 off home" });
      const two = page.getByRole("button", { name: "Take App a2 off home" });
      await one.waitFor();
      const since = phoneSaves.length;
      // Both × within the first one's shrink (a tap's press-up is all it takes).
      await Promise.all([one.dispatchEvent("click"), two.dispatchEvent("click")]);
      await until(page, () => phoneSaves.length > since, "saved");
      await page.waitForTimeout(800);
      const saved = phoneSaves.at(-1);
      assert.equal(spot(saved, "a:a1"), null, "a1 is off the pages");
      assert.equal(spot(saved, "a:a2"), null, "a2 is off the pages");
      assert.ok(saved.hidden.includes("a:a1") && saved.hidden.includes("a:a2"), `both hidden (${saved.hidden})`);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("a tap opens the app from its icon; back on the home it shrinks into the icon", async () => {
      const { page, errors, finger } = await home(browser, origin);
      // The app is a page of its own (not this test's home).
      await page.route("**/opened-*", (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>App</title><p>App</p>" }));
      const a2 = await centre(page, "a:a2");
      await finger.start(a2.x, a2.y);
      await finger.end(60);
      await page.waitForURL((url) => url.pathname === "/opened-a2", { timeout: 3000 });
      const note = await page.evaluate(() => JSON.parse(sessionStorage.getItem("youeye:app-launch") ?? "null"));
      assert.equal(note?.app, "a2", "the tap left the note for the way back");
      assert.equal(note?.page, 0);
      // Every overlay the home shows, from the document's start: the way back can be quick.
      await page.addInitScript(() => {
        window.__launches = [];
        new MutationObserver((records) => {
          for (const r of records) for (const n of r.addedNodes) {
            if (n.nodeType === 1 && n.hasAttribute("data-app-launch")) {
              const seen = { icon: false, scales: [] };
              window.__launches.push(seen);
              // The cover goes up first; the icon joins it once the home finds it.
              const look = () => { if (!n.isConnected) return; seen.icon ||= !!n.firstElementChild; seen.scales.push(new DOMMatrixReadOnly(getComputedStyle(n).transform).a); requestAnimationFrame(look); };
              requestAnimationFrame(look);
            }
          }
        }).observe(document, { childList: true, subtree: true });
      });
      await page.goBack();
      await until(page, () => page.evaluate(() => window.__launches?.length > 0 && !document.querySelector("[data-app-launch]")), "an overlay over the home, gone once it reached the icon");
      const [back] = await page.evaluate(() => window.__launches);
      assert.ok(back.icon, "it carries the app's icon (it shrinks, not a fade)");
      assert.ok(back.scales.length > 3 && back.scales[0] > back.scales.at(-1) && back.scales.at(-1) < 0.5, `it shrinks toward the icon (${back.scales.map((x) => x.toFixed(2))})`);
      assert.equal(await page.evaluate(() => sessionStorage.getItem("youeye:app-launch")), null, "the note is used once");
      // The test's app is on the home's own origin (a real app is on its own): the cross-document fade and the
      // fixture's missing answer for the open count are the test's.
      assert.deepEqual(errors.filter((e) => !/Transition was skipped|status of 404/.test(e)), []);
      await page.context().close();
    });

    await test.test("restored from the back/forward cache the way back plays; an open that never left gives the page back and forgets its note", async () => {
      const { page, errors, finger } = await home(browser, origin);
      // The open never leaves this page (as a blocked one): the default of the tap's click is prevented after
      // the home's own handler has run.
      await page.evaluate(() => window.addEventListener("click", (event) => event.preventDefault()));
      const a3 = await centre(page, "a:a3");
      await finger.start(a3.x, a3.y);
      await finger.end(60);
      await until(page, () => page.evaluate(() => !!document.querySelector('[data-app-launch="open"]')), "the open grows from the icon");
      // The page comes back from the cache (the event a restore sends): the opening overlay goes, the way back plays.
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
      const shown = await page.evaluate(() => ({
        open: document.querySelectorAll('[data-app-launch="open"]').length,
        back: document.querySelector('[data-app-launch="return"]')?.firstElementChild ? "shrink" : document.querySelector('[data-app-launch="return"]') ? "fade" : "none",
      }));
      assert.deepEqual(shown, { open: 0, back: "shrink" });
      await until(page, () => page.evaluate(() => !document.querySelector("[data-app-launch]")), "the way back ends");

      await finger.start(a3.x, a3.y);
      await finger.end(60);
      await until(page, () => page.evaluate(() => !!sessionStorage.getItem("youeye:app-launch")), "the note");
      await page.waitForTimeout(6600);
      assert.equal(await page.evaluate(() => document.querySelectorAll("[data-app-launch]").length), 0, "the page is given back");
      assert.equal(await page.evaluate(() => sessionStorage.getItem("youeye:app-launch")), null, "nothing to come back from later");
      // The fixture has no answer for the open count an app tap sends.
      assert.deepEqual(errors.filter((e) => !/status of 404/.test(e)), []);
      await page.context().close();
    });

    // A fresh load back from an app (no back/forward cache) while the apps are still loading: the screen is covered
    // at once, and the cover shrinks into the icon once the apps answer, or fades when they take too long.
    for (const [delay, expected] of [[250, "shrink"], [2000, "fade"]]) {
      await test.test(`back on a fresh load with the apps answering after ${delay} ms: covered at once, then it ${expected}s`, async () => {
        const { page, errors } = await home(browser, origin);
        await page.evaluate(() => sessionStorage.setItem("youeye:app-launch", JSON.stringify({ app: "a2", page: 0, time: Date.now() })));
        await page.route("**/api/v1/apps/drawer", async (route) => { await new Promise((r) => setTimeout(r, delay)); await route.continue(); });
        await page.addInitScript(() => {
          window.__launches = [];
          new MutationObserver((records) => {
            for (const r of records) for (const n of r.addedNodes) {
              if (n.nodeType === 1 && n.hasAttribute("data-app-launch")) {
                const seen = { at: performance.now(), tilesThen: !!document.querySelector("[data-home-key] a"), icon: false, scales: [], opacities: [], taps: [] };
                window.__launches.push(seen);
                const look = () => {
                  if (!n.isConnected) return;
                  seen.icon ||= !!n.firstElementChild;
                  const style = getComputedStyle(n);
                  seen.scales.push(new DOMMatrixReadOnly(style.transform).a);
                  seen.opacities.push(Number(style.opacity));
                  seen.taps.push(style.pointerEvents);
                  requestAnimationFrame(look);
                };
                look();
              }
            }
          }).observe(document, { childList: true, subtree: true });
        });
        await page.reload();
        await until(page, () => page.evaluate(() => window.__launches?.length > 0 && !document.querySelector("[data-app-launch]")), "the way back ends", 6000);
        const launches = await page.evaluate(() => window.__launches);
        assert.equal(launches.length, 1, "one cover");
        const [back] = launches;
        assert.equal(back.tilesThen, false, "the cover is up before the apps are known");
        assert.equal(back.taps[0], "auto", "while it hides the home, taps stop at the cover");
        assert.equal(back.taps.at(-1), "none", "once it moves, they reach the home");
        if (expected === "shrink") {
          assert.ok(back.icon, "it carries the app's icon once the apps answer");
          assert.ok(back.scales.at(-1) < 0.5, `it shrinks toward the icon (${back.scales.map((x) => x.toFixed(2))})`);
          assert.ok(back.scales.filter((x) => x === 1).length > 5, "it waits whole until the icon is there");
        } else {
          assert.equal(back.icon, false, "no icon: it fades");
          assert.ok(back.scales.every((x) => x === 1) && back.opacities.at(-1) < 0.5, `it fades in place (${back.opacities.map((x) => x.toFixed(2))})`);
        }
        assert.equal(await page.evaluate(() => sessionStorage.getItem("youeye:app-launch")), null, "the note is used once");
        assert.deepEqual(errors, []);
        await page.context().close();
      });
    }

    await test.test("Reduce Motion: a press, a carried app and the tiles making room do not move", async () => {
      const { page, errors, finger } = await home(browser, origin, { reducedMotion: true });
      const a1 = await centre(page, "a:a1");
      const a5 = await centre(page, "a:a5");
      await finger.start(a1.x, a1.y);
      assert.equal(await page.locator('[data-home-key="a:a1"] [data-tile-face]').evaluate((el) => el.style.transform), "", "no press shrink");
      await finger.wait(page, 650);
      await finger.path(a1.x, a1.y, a5.x, a5.y, 8);
      await finger.wait(page, 350);
      assert.deepEqual(await movingTiles(page), [], "nothing moves");
      const since = phoneSaves.length;
      await finger.end();
      const saved = await nextSave(page, since);
      assert.deepEqual(spot(saved, "a:a1"), { page: 0, row: 3, col: 0 });
      assert.deepEqual(await movingTiles(page), [], "the drop does not glide either");
      assert.deepEqual(errors, []);
      await page.context().close();
    });
  });
});

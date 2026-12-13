// Settings on a phone in a real browser (Chromium's touch input through CDP): a section slides in from the right
// over a copy of the list (inert, hidden from screen readers) that moves a third to the left; Back by history slides
// it away again; in the installed app a swipe from the left edge drags the screen 1:1 and goes back past half the
// width, slides back before it, and does nothing in a browser tab; with Reduce Motion nothing slides.
// YOUEYE_BROWSER_TEST=1 node --test tests/settings-stack.browser.mjs   (skips without it)
// Requires the lockfile-pinned Playwright browser. This is not installed acceptance.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { join, resolve } from "node:path";

const skip = process.env.YOUEYE_BROWSER_TEST !== "1";
const W = 390;
const H = 844;
/** How often the list's frame has loaded: a copy of the screen must not load it again. */
const frames = { count: 0 };

// The shell's stack hook on a page of its own: a list of sections and a section page, with links that push history
// the way the router's do, and the browser's Back.
async function withSettings(run) {
  const root = resolve(import.meta.dirname, "../..");
  const require = createRequire(join(root, "control-panel/package.json"));
  const { build } = require("esbuild");
  const { chromium } = require(join(root, "node_modules/.pnpm/playwright@1.59.1/node_modules/playwright"));
  const compiled = await build({
    stdin: { resolveDir: join(root, "control-panel"), loader: "tsx", contents: `
      import React, { useEffect, useRef, useState } from "react";
      import { createRoot } from "react-dom/client";
      import { useSettingsStack } from "./src/components/settings-shell/settings-slide";
      import { BottomSheet } from "./src/components/control-surface/bottom-sheet";
      const sections = ["/settings/updates", "/settings/system"];
      const here = () => ({ pathname: location.pathname, search: location.search });
      function Fixture() {
        const [at, setAt] = useState(here);
        useEffect(() => { const on = () => setAt(here()); addEventListener("popstate", on); return () => removeEventListener("popstate", on); }, []);
        const navigate = (href) => { history.pushState(null, "", href); setAt(here()); };
        const workspace = useRef(null);
        const [sheet, setSheet] = useState(false);
        const [menu, setMenu] = useState(false);
        useSettingsStack({ workspaceRef: workspace, pathname: at.pathname, search: at.search, sections, navigate });
        const link = (href, text, id) => <a id={id} href={href} style={{ display: "block", padding: 16 }}
          onClick={(e) => { if (e.defaultPrevented) return; e.preventDefault(); navigate(href); }}>{text}</a>;
        return (
          <div ref={workspace} className="settings-workspace" data-screen={at.pathname} style={{ padding: 16 }}>
            {at.pathname === "/settings"
              ? <><h1>Settings</h1><input id="name" defaultValue="x" /><iframe src="/frame" style={{ width: 120, height: 40 }} />{link("/settings/updates", "Updates", "go-updates")}{link("/settings/system", "System")}</>
              : <>{link("/settings", "‹ Settings", "back")}<h1>Updates</h1><p>Automatic updates</p>
                  <button id="open-sheet" onClick={() => setSheet(true)}>Choose</button>
                  <button id="open-menu" onClick={() => setMenu(true)}>More</button>
                  {menu && <div role="menu" data-state="open" style={{ position: "fixed", right: 8, top: 60 }}><button role="menuitem" onClick={() => setMenu(false)}>Done</button></div>}
                  <BottomSheet open={sheet} onClose={() => setSheet(false)} title="Choose" closeLabel="Close">
                    {Array.from({ length: 6 }, (_, i) => <p key={i} style={{ padding: 16, margin: 0 }}>Choice {i + 1}</p>)}
                  </BottomSheet></>}
          </div>
        );
      }
      createRoot(document.getElementById("root")).render(<Fixture />);
    ` },
    bundle: true, platform: "browser", format: "iife", write: false, jsx: "automatic",
    nodePaths: [join(root, "control-panel/node_modules")],
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const script = compiled.outputFiles[0].text;
  const server = createServer((req, res) => {
    const path = new URL(req.url, "http://localhost").pathname;
    if (path === "/frame") { frames.count++; res.setHeader("Content-Type", "text/html"); res.end("<p>frame</p>"); return; }
    if (path === "/app.js") { res.setHeader("Content-Type", "text/javascript"); res.end(script); return; }
    res.setHeader("Content-Type", "text/html");
    res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">' +
      "<style>:root{--background:#fff}body{margin:0;font:16px sans-serif;background:var(--background)}</style></head>" +
      '<body><div id="root"></div><script src="/app.js"></script></body></html>');
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  try {
    await run(browser, origin);
  } finally {
    await browser.close();
    server.close();
  }
}

async function phone(browser, origin, { installed = false, reducedMotion = false } = {}) {
  const context = await browser.newContext({ viewport: { width: W, height: H }, isMobile: true, hasTouch: true, reducedMotion: reducedMotion ? "reduce" : "no-preference" });
  // The installed app on an iPhone says so through navigator.standalone.
  if (installed) await context.addInitScript(() => Object.defineProperty(navigator, "standalone", { value: true }));
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${origin}/settings`);
  await page.locator('[data-screen="/settings"]').waitFor();
  const cdp = await context.newCDPSession(page);
  let t = Date.now() / 1000;
  const send = (type, points, ms) => { t += ms / 1000; return cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points, timestamp: t }); };
  const finger = {
    start: (x, y) => send("touchStart", [{ x, y, id: 1 }], 0),
    async path(x0, y0, x1, y1, steps, ms = 16) {
      for (let i = 1; i <= steps; i++) await send("touchMove", [{ x: x0 + ((x1 - x0) * i) / steps, y: y0 + ((y1 - y0) * i) / steps, id: 1 }], ms);
    },
    end: (ms = 16) => send("touchEnd", [], ms),
    /** Every finger on the screen at once (CDP lists all of them on each event). */
    raw: (type, points, ms = 16) => send(type, points, ms),
    async wait(ms) { await page.waitForTimeout(ms); t += ms / 1000; },
  };
  return { context, page, errors, finger };
}

const shiftOf = (page, selector) => page.evaluate((s) => {
  const el = document.querySelector(s);
  return el ? new DOMMatrixReadOnly(getComputedStyle(el).transform).m41 : null;
}, selector);
const layers = (page) => page.evaluate(() => document.querySelectorAll("[data-settings-stack]").length);
async function until(page, fn, what, ms = 3000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await page.waitForTimeout(30);
  }
  assert.fail(`${what} (last: ${JSON.stringify(last)})`);
}
const settled = (page) => until(page, async () => (await layers(page)) === 0 && (await shiftOf(page, ".settings-workspace")) === 0, "the slide settles");

test("Settings slides like a phone's own settings and swipes back in the installed app", { skip, timeout: 90000 }, () =>
  withSettings(async (browser, origin) => {
    await test.test("a section slides in over a copy of the list; Back by history slides it away", async () => {
      const { context, page, errors } = await phone(browser, origin);
      const length = await page.evaluate(() => history.length);
      await until(page, () => frames.count > 0, "the list's frame loaded");
      const loads = frames.count;
      await page.locator("#go-updates").click();
      const mid = await until(page, async () => {
        const x = await shiftOf(page, ".settings-workspace");
        return x > 20 && x < W - 20 ? x : null;
      }, "the section is on its way in from the right");
      const copy = await page.evaluate(() => {
        const el = document.querySelector("[data-settings-stack] .settings-workspace");
        const layer = el?.parentElement;
        return el && {
          inert: el.hasAttribute("inert"), hidden: el.getAttribute("aria-hidden"), screen: el.getAttribute("data-screen"),
          ids: el.querySelectorAll("[id]").length, shift: new DOMMatrixReadOnly(getComputedStyle(layer).transform).m41,
        };
      });
      assert.ok(copy, `a copy of the list underneath (mid-slide at ${mid})`);
      assert.equal(await page.evaluate(() => document.querySelectorAll("[data-settings-stack] iframe").length), 0, "the copy holds no live frame");
      assert.equal(copy.inert, true);
      assert.equal(copy.hidden, "true");
      assert.equal(copy.screen, "/settings");
      assert.equal(copy.ids, 0, "no ids twice in the page");
      assert.ok(copy.shift < 0 && copy.shift >= -W / 3 - 1, `the list moves left, a third at most (${copy.shift})`);
      await settled(page);
      assert.equal(new URL(page.url()).pathname, "/settings/updates");

      // Every frame of the layer the section's copy moves in (the click itself may take the slide's time).
      await page.evaluate(() => {
        window.__away = [];
        new MutationObserver((records) => {
          for (const r of records) for (const n of r.addedNodes) {
            if (n.nodeType !== 1 || !n.hasAttribute("data-settings-stack") || !n.querySelector("[data-screen='/settings/updates']")) continue;
            const look = () => { if (!n.isConnected) return; window.__away.push(new DOMMatrixReadOnly(getComputedStyle(n).transform).m41); requestAnimationFrame(look); };
            look();
          }
        }).observe(document.body, { childList: true });
      });
      await page.locator("#back").click();
      await settled(page);
      assert.equal(new URL(page.url()).pathname, "/settings");
      const away = await page.evaluate(() => window.__away);
      assert.ok(away.length > 3 && away[0] < 1 && away.at(-1) > W - 40 && away.every((x, i) => i === 0 || x >= away[i - 1] - 0.5), `the section's copy slides away to the right (${away.map(Math.round)})`);
      assert.equal(await page.evaluate(() => history.length), length + 1, "Back went by history: no new entry");
      await page.waitForTimeout(200);
      assert.equal(frames.count, loads + 1, "the frame loaded once more for the real list, never for its copies");
      assert.deepEqual(errors, []);
      await context.close();
    });

    await test.test("installed: a swipe from the edge follows the finger and goes back past half the width", async () => {
      const { context, page, errors, finger } = await phone(browser, origin, { installed: true });
      await page.locator("#go-updates").click();
      await settled(page);
      await finger.start(8, 400);
      await finger.path(8, 400, 108, 404, 6, 20);
      const followed = await shiftOf(page, ".settings-workspace");
      assert.ok(Math.abs(followed - 100) <= 2, `1:1 with the finger (${followed})`);
      assert.equal(await page.evaluate(() => document.querySelector("[data-settings-stack] [data-screen='/settings']") !== null), true, "the list's copy underneath");
      await finger.path(108, 404, 0.6 * W + 8, 404, 6, 30);
      await finger.wait(120);
      await finger.end();
      await until(page, async () => new URL(page.url()).pathname === "/settings", "back on the list");
      await settled(page);
      assert.equal(await page.locator('[data-screen="/settings"]').count(), 1);
      assert.deepEqual(errors, []);
      await context.close();
    });

    await test.test("installed: let go before half the width and it slides back; a quick flick goes back", async () => {
      const { context, page, errors, finger } = await phone(browser, origin, { installed: true });
      await page.locator("#go-updates").click();
      await settled(page);
      await finger.start(8, 400);
      await finger.path(8, 400, 0.3 * W, 400, 8, 30);
      await finger.wait(150);
      await finger.end();
      await settled(page);
      assert.equal(new URL(page.url()).pathname, "/settings/updates", "stayed");
      await finger.start(6, 400);
      await finger.path(6, 400, 0.25 * W, 400, 4, 12);
      await finger.end(12);
      await until(page, async () => new URL(page.url()).pathname === "/settings", "the flick went back");
      await settled(page);
      assert.deepEqual(errors, []);
      await context.close();
    });

    await test.test("installed: a second finger during a swipe slides the screen back and leaves nothing behind", async () => {
      const { context, page, errors, finger } = await phone(browser, origin, { installed: true });
      await page.locator("#go-updates").click();
      await settled(page);
      await finger.start(8, 400);
      await finger.path(8, 400, 120, 400, 6, 20);
      assert.ok((await shiftOf(page, ".settings-workspace")) > 90);
      await finger.raw("touchStart", [{ x: 120, y: 400, id: 1 }, { x: 300, y: 600, id: 2 }]);
      await finger.end();
      await settled(page);
      assert.equal(new URL(page.url()).pathname, "/settings/updates");
      assert.deepEqual(errors, []);
      await context.close();
    });

    await test.test("installed: a swipe from the edge inside an open sheet stays the sheet's", async () => {
      const { context, page, errors, finger } = await phone(browser, origin, { installed: true });
      await page.locator("#go-updates").click();
      await settled(page);
      await page.locator("#open-sheet").click();
      const panel = page.getByRole("dialog", { name: "Choose" });
      await panel.waitFor();
      await page.waitForTimeout(700);
      // The sheet is drawn 8 px in from the edge: a touch at 12 px is on it, inside the edge's zone.
      const box = await panel.boundingBox();
      assert.ok(box.x <= 12, `the sheet reaches into the edge's zone (${box.x})`);
      const y = box.y + box.height - 60;
      await finger.start(12, y);
      await finger.path(12, y, 0.6 * W, y + 4, 8, 20);
      assert.equal(await shiftOf(page, ".settings-workspace"), 0, "Settings does not move");
      assert.equal(await layers(page), 0, "no copy of the list underneath");
      await finger.wait(120);
      await finger.end();
      await page.waitForTimeout(400);
      assert.equal(new URL(page.url()).pathname, "/settings/updates", "stayed");
      // With the sheet open, a swipe from the edge outside it is not Back either (the sheet is closed first).
      await finger.start(4, 120);
      await finger.path(4, 120, 0.6 * W, 124, 8, 20);
      assert.equal(await shiftOf(page, ".settings-workspace"), 0);
      await finger.end();
      await page.waitForTimeout(400);
      assert.equal(new URL(page.url()).pathname, "/settings/updates");
      assert.deepEqual(errors, []);
      await context.close();
    });

    await test.test("installed: with a menu open, a swipe from the edge is not Back", async () => {
      const { context, page, errors, finger } = await phone(browser, origin, { installed: true });
      await page.locator("#go-updates").click();
      await settled(page);
      await page.locator("#open-menu").click();
      await page.getByRole("menu").waitFor();
      await finger.start(8, 400);
      await finger.path(8, 400, 0.6 * W, 404, 8, 20);
      assert.equal(await shiftOf(page, ".settings-workspace"), 0, "Settings does not move");
      await finger.end();
      await page.waitForTimeout(400);
      assert.equal(new URL(page.url()).pathname, "/settings/updates", "stayed");
      // Closed again, the edge is Back once more.
      await page.getByRole("menuitem").click();
      await finger.start(8, 400);
      await finger.path(8, 400, 108, 404, 6, 20);
      assert.ok((await shiftOf(page, ".settings-workspace")) > 90, "follows the finger again");
      await finger.end();
      await settled(page);
      assert.deepEqual(errors, []);
      await context.close();
    });

    await test.test("in a browser tab the edge is the browser's: nothing moves", async () => {
      const { context, page, errors, finger } = await phone(browser, origin);
      await page.locator("#go-updates").click();
      await settled(page);
      await finger.start(8, 400);
      await finger.path(8, 400, 0.6 * W, 400, 8, 20);
      assert.equal(await shiftOf(page, ".settings-workspace"), 0);
      await finger.end();
      await page.waitForTimeout(300);
      assert.equal(new URL(page.url()).pathname, "/settings/updates");
      assert.deepEqual(errors, []);
      await context.close();
    });

    await test.test("Reduce Motion: no slide, no copy", async () => {
      const { context, page, errors } = await phone(browser, origin, { installed: true, reducedMotion: true });
      await page.locator("#go-updates").click();
      await page.locator('[data-screen="/settings/updates"]').waitFor();
      for (let i = 0; i < 5; i++) {
        assert.equal(await layers(page), 0);
        assert.equal(await shiftOf(page, ".settings-workspace"), 0);
        await page.waitForTimeout(30);
      }
      assert.deepEqual(errors, []);
      await context.close();
    });
  }));

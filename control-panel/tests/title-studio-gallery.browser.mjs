// Title Studio in a real browser, with its own CSS: the gallery takes room under the rows on a tablet, so closing it
// must not swallow the press on what lies below it; on a phone the preview and Next stay on the screen.
// YOUEYE_BROWSER_TEST=1 node --import tsx --test tests/title-studio-gallery.browser.mjs
// Requires the lockfile-pinned Playwright browser. This is not installed acceptance.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const skip = process.env.YOUEYE_BROWSER_TEST !== "1";

// The studio on a page of its own (a fixture API, the bundled fonts), handed to run(browser, origin).
async function withStudio(run) {
  const root = resolve(import.meta.dirname, "../..");
  const require = createRequire(join(root, "control-panel/package.json"));
  const { build } = require("esbuild");
  const { chromium } = require(join(root, "node_modules/.pnpm/playwright@1.59.1/node_modules/playwright"));
  const compiled = await build({
    stdin: { resolveDir: root, loader: "tsx", contents: `
      import React, { useState } from "react";
      import { createRoot } from "react-dom/client";
      import { TitleStudio, initialDesign } from "./packages/branding/Studio";
      function Fixture() {
        const [design, setDesign] = useState(() => initialDesign("Treehouse"));
        return <TitleStudio design={design} onChange={setDesign} />;
      }
      createRoot(document.getElementById("root")).render(<Fixture />);
    ` },
    bundle: true, platform: "browser", format: "iife", write: false, jsx: "automatic", outdir: "out",
    nodePaths: [join(root, "control-panel/node_modules")],
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const output = (ext) => compiled.outputFiles.find((file) => file.path.endsWith(ext)).text;
  const script = output(".js");
  const style = output(".css");
  assert.match(style, /t-gallery/, "the studio's own CSS is in the page");
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, "http://localhost").pathname;
    if (path === "/app.js") { res.setHeader("Content-Type", "text/javascript"); res.end(script); return; }
    if (path === "/app.css") { res.setHeader("Content-Type", "text/css"); res.end(style); return; }
    if (path.startsWith("/mytitle/fonts/")) {
      try { res.end(await readFile(join(root, "ui/public", path))); } catch { res.writeHead(404); res.end(); }
      return;
    }
    if (path.startsWith("/api") || path.includes("/api/")) { res.setHeader("Content-Type", "application/json"); res.end("{}"); return; }
    res.setHeader("Content-Type", "text/html");
    res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/app.css"></head>' +
      '<body style="margin:0;padding:24px"><div id="root"></div><script src="/app.js"></script></body></html>');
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

test("on a tablet: clicking away closes the gallery, one press on Next below it reaches the icon, whose top bar title fits", { skip, timeout: 60000 }, () =>
  withStudio(async (browser, origin) => {
      // A tablet: the gallery opens as a panel in the page, under the rows, above Next.
      const page = await browser.newPage({ viewport: { width: 820, height: 1180 } });
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(origin);
      const gallery = page.getByRole("heading", { name: "Choose your font" });
      const next = page.getByRole("button", { name: /^Next: your icon/ });

      // Clicking away (the heading) closes the gallery; the click that opened it does not.
      await page.getByText(/^Browse fonts$/).click();
      await gallery.waitFor();
      await page.getByRole("heading", { name: "Make a name for yourself." }).click();
      await gallery.waitFor({ state: "detached" });

      // A person's press: down, a moment, up. Next sits below the open panel.
      await page.getByText(/^Browse fonts$/).click();
      await gallery.waitFor();
      await next.scrollIntoViewIfNeeded();
      const box = await next.boundingBox();
      const gallerySide = await page.locator(".t-gallery").boundingBox();
      assert.ok(gallerySide && box.y > gallerySide.y, "Next is below the open gallery");
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.waitForTimeout(150);
      await page.mouse.up();
      await page.getByRole("heading", { name: "Now give it an icon." }).waitFor({ timeout: 5000 });
      // "At its real size": the title next to the icon in a top bar fits its place in the bar.
      const fit = await page.evaluate(() => {
        const slot = document.querySelector(".i-topbar-title").getBoundingClientRect();
        const art = document.querySelector(".i-topbar-title svg").getBoundingClientRect();
        return { slot: slot.height, art: art.height, top: art.top - slot.top };
      });
      assert.ok(fit.art <= fit.slot + 0.5 && fit.top >= -0.5, `the top bar's title fits its place (${JSON.stringify(fit)})`);
      assert.deepEqual(errors, []);
  }));

test("on a phone the preview and Next stay on the screen while the page scrolls", { skip, timeout: 60000 }, () =>
  withStudio(async (browser, origin) => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(origin);
    await page.getByRole("button", { name: /^Next: your icon/ }).click();
    await page.getByRole("heading", { name: "Now give it an icon." }).waitFor();
    // Scrolled to the end, the preview is held at the top.
    const room = await page.evaluate(() => document.documentElement.scrollHeight - innerHeight);
    assert.ok(room > 200, `the icon step is taller than the phone's screen (${room} px to scroll)`);
    await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
    await page.waitForTimeout(300);
    const preview = await page.evaluate(() => document.querySelector(".t-screen").getBoundingClientRect().top);
    assert.ok(Math.abs(preview - 8) <= 1, `the preview is held at the top (top ${preview})`);
    // On a short screen (a phone on its side, or with its keyboard up) Next is held at the bottom.
    await page.setViewportSize({ width: 390, height: 500 });
    await page.evaluate(() => scrollTo(0, 0));
    await page.waitForTimeout(300);
    const where = await page.evaluate(() => ({
      next: document.querySelector(".t-actions").getBoundingClientRect().bottom,
      end: document.querySelector(".w-builder").getBoundingClientRect().bottom,
      screen: innerHeight,
      sideways: document.documentElement.scrollWidth - innerWidth,
    }));
    assert.ok(where.end > where.screen + 40, `the studio goes on below the short screen (${where.end})`);
    assert.ok(Math.abs(where.next - where.screen) <= 1, `Next is held at the bottom (bottom ${where.next} of ${where.screen})`);
    assert.ok(where.sideways <= 0, `nothing sticks out sideways (${where.sideways} px)`);
    assert.deepEqual(errors, []);
  }));

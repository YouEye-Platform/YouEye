// The icon, picked from eight side by side: on the real set-up page (tests/helpers/setup-page.mjs) and in every other
// place that uses Title Studio (Settings for the server and for oneself, an app's title, the dashboard's branding page and
// the greeting widget's settings), each with its real component and a stand-in for what it reads and saves.
// YOUEYE_BROWSER_TEST=1 node --import tsx --test tests/setup-icon.browser.mjs
// Requires the lockfile-pinned Playwright browser.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { withSetupPage } from "./helpers/setup-page.mjs";
import { reactCompiler } from "./helpers/react-compiler.mjs";
import { sourceAlias } from "./helpers/source-alias.mjs";
import { defaultDesign, designSchema, fitDesign } from "../../packages/branding/lib/design.ts";

const options = { skip: process.env.YOUEYE_BROWSER_TEST !== "1", timeout: 90000 };
const root = resolve(import.meta.dirname, "../..");
const PHONE = { width: 390, height: 844 };
const COMPUTER = { width: 1280, height: 800 };
const PHOTO = { name: "me.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64") };

/** A saved design whose icon is none of the ones made for its name. */
const DESIGN = fitDesign(designSchema.parse({ ...structuredClone(defaultDesign), name: "Home", icon: { ...defaultDesign.icon, mode: "symbol", symbol: "anchor", shape: "hexagon", rotation: 7 } }));

/** As PostgreSQL gives a saved title back (jsonb): the keys of every level in its own order, shorter ones first. */
const stored = (value) => Array.isArray(value) ? value.map(stored) : value && typeof value === "object"
  ? Object.fromEntries(Object.keys(value).sort((a, b) => a.length - b.length || (a < b ? -1 : 1)).map((key) => [key, stored(value[key])])) : value;

const icons = (page) => page.getByRole("radiogroup", { name: "Icons" }).getByRole("radio");
const picked = (page) => icons(page).evaluateAll((all) => all.map((el) => el.getAttribute("aria-checked") === "true"));
/** What each of them shows, without the ids a drawing gets anew each time it is placed. */
const drawn = (page) => icons(page).evaluateAll((all) => all.map((el) => el.querySelector("svg").outerHTML.replaceAll(/[«:_][^"')\s]*[»:_]|\b(id|href)="[^"]*"|url\([^)]*\)/g, "")));
const first = [true, false, false, false, false, false, false, false];

describe("the icon, eight side by side", { concurrency: 4 }, () => {
  for (const size of [PHONE, COMPUTER]) test(`setup at ${size.width} px: eight, others, one's own, and on`, options, () => withSetupPage(async ({ box, open }) => {
    box.lease = { name: "calm-river", fqdn: "calm-river.names.test", stage: "ready" };
    box.lastName = "Rivera";
    const page = await open(size);
    page.setDefaultTimeout(8000);
    // The title is drawn once its font is there, on the preview and beside the font's and the style's names, also after a change.
    const titles = (count) => page.waitForFunction((least) => {
      const art = [...document.querySelectorAll(".t-builder [data-title-art]")];
      return art.length >= least && art.every((title) => title.querySelector("path"));
    }, count);
    await titles(3);
    await page.getByRole("button", { name: "Random font" }).click();
    await titles(3);
    await page.getByRole("button", { name: /^Next: your icon/ }).click();
    const heading = page.getByRole("heading", { level: 1, name: "Pick an icon for The Riveras" });
    await heading.waitFor();
    assert.ok(await heading.evaluate((el) => el === document.activeElement), "the heading has the focus");
    assert.deepEqual(await picked(page), first);

    // Nothing to press but the eight, the two under them, Back and Continue.
    assert.equal(await icons(page).count(), 8);
    const pressable = await page.locator("button, a, input, select, textarea, summary").evaluateAll((all) => all.filter((el) => el.checkVisibility() && el.getAttribute("role") !== "radio").map((el) => el.textContent.trim()));
    assert.deepEqual(pressable, ["Show others", "Choose myself", "Back", "Continue"]);
    // Four in a row, and all of the page without scrolling.
    const boxes = await icons(page).evaluateAll((all) => all.map((el) => { const r = el.getBoundingClientRect(); return [Math.round(r.top), r.width]; }));
    assert.equal(new Set(boxes.map(([top]) => top)).size, 2);
    assert.equal(boxes.filter(([top]) => top === boxes[0][0]).length, 4);
    assert.ok(boxes.every(([, width]) => width >= 44));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight));

    // Picking one moves nothing.
    const before = await drawn(page);
    assert.equal(new Set(before).size, 8, "eight different ones");
    await icons(page).nth(4).click();
    assert.deepEqual(await drawn(page), before);
    assert.deepEqual((await picked(page)).indexOf(true), 4);
    // By keyboard: one stop, and the arrows go through them, round the ends too.
    await page.keyboard.press("ArrowDown");
    assert.equal((await picked(page)).indexOf(true), 0);
    await page.keyboard.press("ArrowLeft");
    assert.equal((await picked(page)).indexOf(true), 7);
    assert.ok(await icons(page).nth(7).evaluate((el) => el === document.activeElement));
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), "Show others");

    // Others: the picked one first, and seven that were not there, said to a screen reader, each time.
    await page.keyboard.press("Enter");
    const others = await drawn(page);
    assert.equal(others[0], before[7]);
    assert.deepEqual(await picked(page), first);
    assert.equal(others.slice(1).filter((icon) => before.includes(icon)).length, 0);
    const said = page.getByRole("status").filter({ hasText: "other icons" });
    const saidFirst = await said.evaluate((el) => el.textContent);
    await page.getByRole("button", { name: "Show others" }).click();
    assert.notEqual(await said.evaluate((el) => el.textContent), saidFirst);

    // By hand: seen on light and dark. Cancel and Escape change nothing, and the focus goes back.
    const now = await drawn(page);
    const own = page.getByRole("button", { name: "Choose myself" });
    const sheet = page.getByRole("dialog", { name: "Choose the icon yourself" });
    for (const leave of [() => sheet.getByRole("button", { name: "Cancel" }).click(), () => page.keyboard.press("Escape"), () => page.mouse.click(5, 5)]) {
      await own.click();
      await sheet.waitFor();
      await sheet.getByRole("button", { name: "Shape", exact: true }).click();
      await sheet.locator('.t-option[aria-pressed="false"]').first().click();
      await leave();
      await sheet.waitFor({ state: "detached" });
      assert.deepEqual(await drawn(page), now);
      assert.ok(await own.evaluate((el) => el === document.activeElement), "the focus is back on what opened it");
    }
    await own.click();
    assert.equal(await sheet.locator(".i-both svg").count(), 2);
    const place = await sheet.boundingBox();
    if (size === PHONE) assert.ok(place.x === 0 && place.width === 390 && Math.round(place.y + place.height) === 844, "a sheet from the bottom");
    else assert.ok(place.x > 200 && place.y > 20 && place.y + place.height < 780, "a dialog in the middle");
    await sheet.getByRole("button", { name: "Letters", exact: true }).click();
    await sheet.getByRole("textbox", { name: "Letters on the icon" }).fill("RV");
    await sheet.getByRole("button", { name: "Colours", exact: true }).click();
    await sheet.getByRole("button", { name: "Use Your title's colours, dark" }).click();
    await sheet.getByRole("button", { name: "Use this icon" }).click();
    await sheet.waitFor({ state: "detached" });
    assert.deepEqual(await picked(page), first);
    assert.match(await icons(page).first().getAttribute("aria-label"), /^Letters RV, .*Your title's colours, dark$/);
    const after = await drawn(page);
    assert.deepEqual(after.slice(1), now.slice(0, 7), "what was chosen comes first, the others stay");

    // A photo that takes long to read goes on the icon as it is by then.
    await page.evaluate(() => {
      const read = window.createImageBitmap;
      const wait = new Promise((done) => { window.lateRead = () => { window.createImageBitmap = read; done(); }; });
      window.createImageBitmap = async (...given) => { await wait; return read.apply(window, given); };
    });
    await own.click();
    await sheet.getByRole("button", { name: "Your photo", exact: true }).click();
    await sheet.locator('input[type="file"]').setInputFiles(PHOTO);
    await sheet.getByRole("button", { name: "Shape", exact: true }).click();
    const shape = sheet.locator('.t-option[aria-pressed="false"]').first();
    const shapeName = await shape.getAttribute("aria-label");
    await shape.click();
    await page.evaluate(() => window.lateRead());
    await sheet.locator(".i-both image").first().waitFor({ state: "attached" });
    assert.equal(await sheet.locator('.t-option[aria-pressed="true"]').getAttribute("aria-label"), shapeName);
    await sheet.getByRole("button", { name: "Cancel" }).click();
    await sheet.waitFor({ state: "detached" });

    // On to the review, and Back comes to the same icon, picked; Back again to the title.
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("heading", { name: "Ready to set up The Riveras?" }).waitFor();
    // The certificate, which is got meanwhile, is told here too.
    await page.getByText("The certificate for calm-river.names.test is ready.", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Back" }).click();
    await heading.waitFor();
    assert.match(await icons(page).first().getAttribute("aria-label"), /^Letters RV, /);
    assert.deepEqual(await picked(page), first);
    await page.getByRole("button", { name: "Back" }).click();
    await page.getByRole("heading", { name: "Make a name for yourself." }).waitFor();
  }));

  test("the other places: opened and saved the icon is the same; then others, by hand, a photo, and saved", options, () => withPlaces(async ({ saved, open }) => {
    await Promise.all([
      ["server", "Pick an icon for Home", "Save for everyone"],
      ["personal", "Pick an icon for Home", "Save my title"],
      ["app", "Pick an icon for Home", "Save"],
      ["embed", "Pick an icon for Home", "Save title and sticker"],
      ["greeting", "Pick an icon", "Save"],
    ].map(async ([place, title, saveButton], i) => {
      const page = await open(place, i % 2 ? COMPUTER : PHONE);
      const heading = page.getByRole("heading", { name: title, exact: true });
      const toIcon = async () => { await page.getByRole("button", { name: /^Next: your icon/ }).click(); await heading.waitFor(); };
      /** The icon as it was saved, after `Save`. */
      const save = async () => {
        const at = saved[place]?.length ?? 0;
        await page.getByRole("button", { name: saveButton, exact: true }).click();
        for (let tries = 0; (saved[place]?.length ?? 0) === at; tries++) {
          assert.ok(tries < 100, `${place}: saved`);
          await page.waitForTimeout(50);
        }
        return saved[place].at(-1);
      };
      await toIcon();
      assert.ok(await heading.evaluate((el) => el === document.activeElement), `${place}: the heading has the focus`);
      if (place === "server") {
        // Scrolled to where the heading comes: it ends up below the shell's top bar (48 px on a phone), not under it.
        await page.addStyleTag({ content: "#root { padding-bottom: 1200px; }" });
        const at = await heading.evaluate((el) => el.getBoundingClientRect().top + scrollY);
        await page.getByRole("button", { name: "Back", exact: true }).click();
        await page.getByRole("button", { name: /^Next: your icon/ }).evaluate((el, top) => { scrollTo(0, top); el.click(); }, at);
        await heading.waitFor();
        assert.ok((await heading.boundingBox()).y >= 48, "the heading is below the top bar");
      }
      assert.deepEqual(await picked(page), first, place);
      assert.equal(await page.getByRole("button", { name: "Undo" }).count(), 0, `${place}: Undo is the title's`);
      // The greeting's settings save only what was changed: here nothing, so nothing is sent.
      if (place === "greeting") { await page.getByRole("button", { name: saveButton, exact: true }).click(); await page.waitForTimeout(500); assert.equal(saved.greeting, undefined); await page.reload(); await toIcon(); }
      else assert.deepEqual(await save(), DESIGN.icon, `${place}: opened and saved, the icon is the same`);

      await page.getByRole("button", { name: "Show others" }).click();
      await icons(page).nth(3).click();
      const label = await icons(page).nth(3).getAttribute("aria-label");
      const sheet = page.getByRole("dialog", { name: "Choose the icon yourself" });
      await page.getByRole("button", { name: "Choose myself" }).click();
      await sheet.getByRole("button", { name: "Your photo", exact: true }).click();
      await sheet.locator('input[type="file"]').setInputFiles({ ...PHOTO, buffer: Buffer.from("not a picture") });
      await sheet.getByRole("alert").waitFor();
      await sheet.locator('input[type="file"]').setInputFiles(PHOTO);
      await sheet.locator(".i-both image").first().waitFor({ state: "attached" });
      await page.keyboard.press("Escape");
      await sheet.waitFor({ state: "detached" });
      assert.ok(await heading.isVisible(), `${place}: Escape closed the sheet, not what is around it`);
      assert.equal(await page.locator('[role="radio"][aria-checked="true"]').getAttribute("aria-label"), label, `${place}: cancelled`);
      await page.getByRole("button", { name: "Choose myself" }).click();
      await sheet.getByRole("button", { name: "Your photo", exact: true }).click();
      await sheet.locator('input[type="file"]').setInputFiles(PHOTO);
      await sheet.locator(".i-both image").first().waitFor({ state: "attached" });
      await sheet.getByRole("button", { name: "Use this icon" }).click();

      // Back on the title, a change there undone keeps the icon.
      await page.getByRole("button", { name: "Back", exact: true }).click();
      await page.getByRole("textbox", { name: "Your title", exact: true }).fill("Homes");
      await page.getByRole("button", { name: "Undo" }).click();
      const icon = await save();
      assert.equal(icon.mode, "upload", place);
      assert.equal(icon.image, `data:image/png;base64,${PHOTO.buffer.toString("base64")}`, place);
      await page.close();
    }));
  }));

  test("a saved title comes back with its keys in another order: a pick moves nothing", options, () => withPlaces(async ({ open }) => {
    await Promise.all(["app", "personal"].map(async (place) => {
      const page = await open(place, COMPUTER);
      const labels = () => icons(page).evaluateAll((all) => all.map((el) => el.getAttribute("aria-label")));
      await page.getByRole("button", { name: /^Next: your icon/ }).click();
      await page.getByRole("heading", { name: "Pick an icon for Home", exact: true }).waitFor();
      const before = await labels();
      assert.match(before[0], /^anchor, Hexagon/i);
      for (const at of [3, 6]) {
        await icons(page).nth(at).click();
        assert.deepEqual(await labels(), before, place);
        assert.deepEqual(await picked(page), first.map((_, i) => i === at), place);
        assert.ok(await icons(page).nth(at).evaluate((el) => el === document.activeElement), `${place}: the focus is on the picked one`);
      }
      await page.close();
    }));
  }));

  test("the server's title taken on the icon page brings its icon; an uploaded photo stays among the others", options, () => withPlaces(async ({ open }) => {
    const page = await open("personal", COMPUTER);
    const label = (at) => icons(page).nth(at).getAttribute("aria-label");
    await page.getByRole("button", { name: /^Next: your icon/ }).click();
    await page.getByRole("heading", { name: "Pick an icon for Home", exact: true }).waitFor();
    assert.match(await label(0), /^anchor, Hexagon/i);
    await icons(page).nth(3).click();
    const list = await icons(page).evaluateAll((all) => all.map((el) => el.getAttribute("aria-label")));
    assert.deepEqual(await picked(page), first.map((_, at) => at === 3));
    await page.getByRole("button", { name: "Use server title" }).click();
    await page.waitForFunction((was) => document.querySelector('[role="radio"]').getAttribute("aria-label") !== was, list[0]);
    assert.match(await label(0), /^rocket, Circle/i);
    assert.deepEqual(await picked(page), first);
    assert.equal(await icons(page).count(), 8);

    // A photo, then another icon, then others: the photo is still there to go back to.
    const sheet = page.getByRole("dialog", { name: "Choose the icon yourself" });
    await page.getByRole("button", { name: "Choose myself" }).click();
    await sheet.getByRole("button", { name: "Your photo", exact: true }).click();
    await sheet.locator('input[type="file"]').setInputFiles(PHOTO);
    await sheet.locator(".i-both image").first().waitFor({ state: "attached" });
    await sheet.getByRole("button", { name: "Use this icon" }).click();
    await sheet.waitFor({ state: "detached" });
    const photo = await label(0);
    await icons(page).nth(2).click();
    const chosen = await label(2);
    for (let times = 0; times < 2; times++) {
      await page.getByRole("button", { name: "Show others" }).click();
      assert.deepEqual([await label(0), await label(1)], [chosen, photo]);
      assert.equal(await icons(page).count(), 8);
      assert.match(await page.locator(".i-said").textContent(), /6/);
    }
    await page.close();
  }, fitDesign({ ...DESIGN, icon: { ...DESIGN.icon, symbol: "rocket", shape: "circle", rotation: 0 } })));
});

/** Runs `run({ saved, open })`: `open(place, viewport)` shows one place that uses Title Studio, `saved[place]` are the icons it saved;
 *  `serverDesign`: the server's title, when it is another than the person's own. */
async function withPlaces(run, serverDesign = DESIGN) {
  const require = createRequire(join(root, "control-panel/package.json"));
  const { build } = require("esbuild");
  const { chromium } = require(join(root, "node_modules/.pnpm/playwright@1.59.1/node_modules/playwright"));
  const compiled = await build({
    stdin: { resolveDir: root, loader: "tsx", contents: `
      import React, { useState } from "react";
      import { createRoot } from "react-dom/client";
      import { NextIntlClientProvider } from "next-intl";
      import settingsMessages from "./control-panel/messages/en.json";
      import dashboardMessages from "./ui/messages/en.json";
      import { TitleStudioClient } from "./control-panel/src/components/settings-shell/title-studio-client";
      import { AppTitleStudio } from "./control-panel/src/components/settings-shell/app-title-client";
      import { BrandingEmbedClient } from "./control-panel/src/app/embed/branding/client";
      import { WidgetSettingsDialog } from "./ui/src/components/dashboard/widget-settings-dialog";
      const place = location.pathname.slice(1);
      const greeting = { name: "Ann", mytitle: ${JSON.stringify(DESIGN)} };
      const saveGreeting = (settings) => fetch("/greeting", { method: "PUT", body: JSON.stringify(settings) });
      createRoot(document.getElementById("root")).render(<NextIntlClientProvider locale="en" timeZone="UTC" messages={place === "greeting" ? dashboardMessages : settingsMessages}>
        {place === "greeting" ? <WidgetSettingsDialog open onOpenChange={() => {}} widgetType="greeting" currentSettings={greeting} onSave={saveGreeting} />
          : place === "app" ? <AppTitleStudio appId="wiki" scope="user" />
          : place === "embed" ? <BrandingEmbedClient />
          : <TitleStudioClient mode={place} />}
      </NextIntlClientProvider>);
    ` },
    bundle: true, platform: "browser", format: "iife", write: false, outdir: "out", jsx: "automatic",
    nodePaths: [join(root, "control-panel/node_modules"), join(root, "ui/node_modules")],
    define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" }, logLevel: "error",
    plugins: [{
      name: "next",
      setup(plugin) {
        plugin.onResolve({ filter: /^next\/(link|navigation|image)$/ }, ({ path }) => ({ path, namespace: "stand-in" }));
        plugin.onLoad({ filter: /.*/, namespace: "stand-in" }, () => ({ loader: "tsx", resolveDir: join(root, "control-panel"), contents: `
          import React from "react"; export default ({ children, ...props }) => <a {...props}>{children}</a>;
          export const useRouter = () => ({ push() {}, replace() {}, refresh() {} }); export const usePathname = () => "/"; export const useSearchParams = () => new URLSearchParams();` }));
      },
    }, sourceAlias((importer) => join(root, importer.includes("/ui/src/") ? "ui/src" : "control-panel/src")), reactCompiler()],
  });
  const part = (kind) => compiled.outputFiles.find((file) => file.path.endsWith(kind)).text;
  const saved = {};
  const style = { fontFamily: "Inter", fontSize: "1.5rem", fontWeight: 700, letterSpacing: "0em", color: "#111111", gradient: null, textShadow: "none", textTransform: "none", mytitle: DESIGN };
  const serverStyle = { ...style, mytitle: serverDesign };
  let own = style;
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, "http://localhost").pathname;
    const json = (data) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(data)); };
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = req.method === "PUT" ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    const keep = (design) => { const place = new URL(req.headers.referer).pathname.slice(1); (saved[place] ??= []).push(design.icon); };
    if (path === "/app.js") { res.setHeader("Content-Type", "text/javascript"); return res.end(part(".js")); }
    if (path === "/app.css") { res.setHeader("Content-Type", "text/css"); return res.end(`:root { --background: #fff; --foreground: #242a30; --card: #fff; --muted: #f1f4f5; --muted-foreground: #5e6b75; --border: #dce2e6; --primary: #2c617f; --primary-foreground: #fff; }${part(".css")}`); }
    if (path.startsWith("/mytitle/fonts/")) return res.end(await readFile(join(root, "ui/public", path)));
    if (path === "/greeting" && body) { keep(body.mytitle); return json({}); }
    if (path === "/api/ui/branding") {
      if (body) keep(body.site_name_style.mytitle);
      return json({ site_name: "Home", site_name_style: serverStyle, accent_color: "#8B5CF6" });
    }
    if (path.endsWith("/wordart")) {
      if (body) keep(body.wordart.mytitle);
      if (req.method === "DELETE") own = null;
      return json({ wordart: stored(body?.wordart ?? own) });
    }
    if (path.includes("/apps/branding/")) { if (body) keep(body.brandingWordart.mytitle); return json({ brandingWordart: stored(style), originalName: "Home" }); }
    if (path === "/settings/api/settings") return json({ siteName: "Home", identity: {} });
    if (path.includes("/api/")) return json({});
    res.setHeader("Content-Type", "text/html");
    return res.end('<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script src="/app.js"></script></body></html>');
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  const errors = [];
  try {
    await run({ saved, open: async (place, viewport) => {
      const page = await browser.newPage({ viewport, reducedMotion: "reduce" });
      page.setDefaultTimeout(8000);
      page.on("pageerror", (error) => errors.push(`${place}: ${error.message}`));
      await page.goto(`http://127.0.0.1:${server.address().port}/${place}`);
      return page;
    } });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
  }
}

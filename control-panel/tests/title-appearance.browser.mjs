// Focused real-component browser regression with a local fixture API.
// YOUEYE_BROWSER_TEST=1 node --import tsx --test tests/title-appearance.browser.mjs
// Requires the lockfile-pinned Playwright browser. This is not installed acceptance.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

test("saved personal/shared titles refresh headers and widgets without reloading", {
  skip: process.env.YOUEYE_BROWSER_TEST !== "1", timeout: 60000,
}, async () => {
  const root = resolve(import.meta.dirname, "../..");
  const require = createRequire(join(root, "control-panel/package.json"));
  const { build } = require("esbuild");
  const { chromium } = require(join(root, "node_modules/.pnpm/playwright@1.59.1/node_modules/playwright"));
  const { defaultDesign } = await import("../../packages/branding/lib/design.ts");
  const { resolveTitle } = await import("../../packages/branding/appearance.ts");
  const style = { fontFamily: "Inter", fontSize: "1.5rem", fontWeight: 700,
    letterSpacing: "0em", color: "#111111", gradient: null, textShadow: "none", textTransform: "none" };
  let shared = { site_name: "Shared original", site_name_style: { ...style, mytitle: { ...defaultDesign, name: "Shared original" } } };
  const personal = new Map();
  let failSave = false;
  let delayedHeader = null;
  let headerFails = false;
  let releaseAppearance;
  const initialAppearance = new Promise(resolve => { releaseAppearance = resolve; });
  const compiled = await build({
    stdin: { resolveDir: root, loader: "tsx", contents: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { NextIntlClientProvider } from "next-intl";
      import settingsMessages from "./control-panel/messages/en.json";
      import dashboardMessages from "./ui/messages/en.json";
      import { ControlHeader } from "./control-panel/src/components/control-surface/control-header";
      import { TitleStudioClient } from "./control-panel/src/components/settings-shell/title-studio-client";
      import { HeaderBrand } from "./ui/src/components/layout/header-brand";
      import { ServerNameWidget } from "./ui/src/components/widgets/server-name-widget";
      createRoot(document.getElementById("root")).render(<NextIntlClientProvider locale="en" timeZone="UTC" messages={{ ...dashboardMessages, ...settingsMessages }}>
        <div id="settings-header"><ControlHeader username="fixture" isAdmin /></div>
        <div id="dashboard-header"><HeaderBrand initial={{site_name:"Shared original",site_name_style:null,logo_url:null}} /></div>
        <div id="widget"><ServerNameWidget /></div>
        <div id="personal"><TitleStudioClient mode="personal" /></div>
        <div id="server"><TitleStudioClient mode="server" /></div>
      </NextIntlClientProvider>);
    ` },
    bundle: true, platform: "browser", format: "iife", write: false, jsx: "automatic",
    nodePaths: [join(root, "control-panel/node_modules"), join(root, "ui/node_modules")],
    define: { "process.env.NODE_ENV": '"production"' },
    loader: { ".css": "empty" },
    plugins: [{
      name: "local-fixture-resolution",
      setup(build) {
        build.onResolve({ filter: /^@\// }, args => ({
          path: require.resolve(join(root, args.importer.includes("/ui/") ? "ui/src" : "control-panel/src", args.path.slice(2))),
        }));
        build.onResolve({ filter: /^next\/link$/ }, () => ({ path: "link", namespace: "fixture" }));
        build.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
          contents: 'import React from "react"; export default function Link({children,...props}) { return <a {...props}>{children}</a> }',
          loader: "tsx", resolveDir: join(root, "control-panel"),
        }));
      },
    }],
  });
  const script = compiled.outputFiles[0].text;
  const styles = [":root { --background: #ffffff; --foreground: #242a30; } .dark { --background: #11171b; --foreground: #e9eff2; }",
    "body { background: var(--background); color: var(--foreground); }",
    await readFile(join(root, "packages/branding/brand.css"), "utf8"),
    await readFile(join(root, "packages/branding/title-ink.css"), "utf8")].join("\n");
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, "http://localhost").pathname;
    const user = req.headers.cookie?.includes("user=bob") ? "bob" : "alice";
    const json = (data, status = 200) => { res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(data)); };
    if (path === "/app.css") { res.setHeader("Content-Type", "text/css"); res.end(styles); return; }
    if (path === "/app.js") { res.setHeader("Content-Type", "text/javascript"); res.end(script); return; }
    if (path.startsWith("/mytitle/fonts/")) {
      try { res.end(await readFile(join(root, "ui/public", path))); } catch { res.writeHead(404); res.end(); }
      return;
    }
    if (path.includes("header/config")) {
      if (headerFails) { json({}, 502); return; }
      const title = resolveTitle(shared, personal.get(user));
      const payload = { branding: { site_name: title.name, site_name_style: title.style, logo_url: null },
        user: { username: user, email: `${user}@example.invalid`, is_admin: true }, theme: { mode: "light" } };
      if (delayedHeader) { const wait = delayedHeader; delayedHeader = null; await wait; }
      json(payload); return;
    }
    if (path === "/api/ui/branding") {
      if (req.method === "GET") await initialAppearance;
      if (req.method === "PUT") {
        if (failSave) { json({ error: "Fixture save failure" }, 500); return; }
        let body = ""; for await (const part of req) body += part;
        const saved = JSON.parse(body);
        shared = { ...saved, site_name: saved.site_name_style.mytitle.name };
      }
      json(shared); return;
    }
    if (path.endsWith("/wordart")) {
      if (req.method === "GET") await initialAppearance;
      if (req.method === "PUT") {
        if (failSave) { json({ error: "Fixture save failure" }, 500); return; }
        let body = ""; for await (const part of req) body += part;
        personal.set(user, JSON.parse(body).wordart);
      }
      if (req.method === "DELETE") personal.delete(user);
      json({ wordart: personal.get(user) ?? null }); return;
    }
    if (path.includes("/themes")) { json([]); return; }
    if (path.startsWith("/api") || path.includes("/api/")) { json({}); return; }
    res.setHeader("Content-Type", "text/html");
    res.end('<!doctype html><html><head><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script src="/app.js"></script></body></html>');
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  try {
    const alice = await browser.newContext();
    const bob = await browser.newContext();
    await bob.addCookies([{ name: "user", value: "bob", url: origin }]);
    const page = await alice.newPage();
    page.setDefaultTimeout(8000);
    const otherTab = await alice.newPage();
    const otherUser = await bob.newPage();
    const errors = [];
    for (const p of [page, otherTab, otherUser]) p.on("pageerror", e => errors.push(e.message));
    await Promise.all([page.goto(origin), otherTab.goto(origin), otherUser.goto(origin)]);
    const title = (p, selector = "#settings-header") => p.locator(`${selector} [role=img]`).filter({ has: p.locator(".mytitle-light") });
    async function expectTitle(p, name) {
      for (const selector of ["#settings-header", "#dashboard-header", "#widget"]) {
        await p.waitForFunction(({ selector, name }) =>
          [...document.querySelectorAll(`${selector} [role=img]`)].some(el => el.getAttribute("aria-label") === name), { selector, name });
      }
    }
    await expectTitle(page, "Shared original");
    // Each title studio, as its own page in Settings: the person's title and the server's.
    const personalStudio = page.locator("#personal");
    const serverStudio = page.locator("#server");
    const field = (studio) => studio.getByRole("textbox", { name: "Your title", exact: true });
    const button = (studio, name) => studio.getByRole("button", { name, exact: true });
    await personalStudio.getByText("Loading appearance…", { exact: true }).waitFor();
    assert.equal(await field(personalStudio).count(), 0);
    releaseAppearance();
    await field(personalStudio).fill("Alice personal");
    await button(personalStudio, "Save my title").click();
    await expectTitle(page, "Alice personal");
    await expectTitle(otherTab, "Alice personal"); // BroadcastChannel, no reload or focus.
    await expectTitle(otherUser, "Shared original");
    await field(serverStudio).fill("Shared saved");
    await button(serverStudio, "Save for everyone").click();
    await serverStudio.getByText("Saved", { exact: true }).waitFor();
    await expectTitle(page, "Alice personal");
    await otherUser.evaluate(() => dispatchEvent(new Event("focus")));
    await expectTitle(otherUser, "Shared saved");
    assert.equal(shared.site_name, "Shared saved");

    // Reset must not use an unsaved administrator draft.
    await field(serverStudio).fill("Unsaved server draft");
    await button(personalStudio, "Use server title").click();
    await expectTitle(page, "Shared saved");
    await expectTitle(otherTab, "Shared saved");
    assert.equal(personal.has("alice"), false);

    // A rejected save changes neither the confirmed header nor another user's view.
    failSave = true;
    await field(personalStudio).fill("Rejected personal title");
    await button(personalStudio, "Save my title").click();
    await personalStudio.getByText("Save failed", { exact: true }).waitFor();
    assert.equal(await title(page).getAttribute("aria-label"), "Shared saved");
    assert.equal(personal.has("alice"), false);

    // A stale request completing after newer readback cannot revert the header.
    let release;
    delayedHeader = new Promise(resolve => { release = resolve; });
    await page.evaluate(() => dispatchEvent(new Event("focus")));
    await new Promise(resolve => setTimeout(resolve, 50));
    shared = { ...shared, site_name: "Latest shared", site_name_style: { ...style, mytitle: { ...defaultDesign, name: "Latest shared" } } };
    await page.evaluate(() => dispatchEvent(new Event("focus")));
    await expectTitle(page, "Latest shared");
    release();
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 100)));
    assert.equal(await title(page).getAttribute("aria-label"), "Latest shared");

    // A design this version can't read is the plain name, on the home too: shown, not waited for for good.
    const before = shared;
    shared = { ...shared, site_name: "From a newer version", site_name_style: { ...style, mytitle: { version: 999 } } };
    const fresh = await alice.newPage();
    await fresh.goto(origin);
    await fresh.waitForFunction(() => document.querySelector("#widget h1")?.textContent === "From a newer version"
      && !document.querySelector("#widget .invisible"), null, { timeout: 5000 });
    // A dashboard that does not answer: the header says what the page is.
    headerFails = true;
    await fresh.reload();
    await fresh.waitForFunction(() => document.querySelector("#settings-header header a")?.textContent.includes("Settings"), null, { timeout: 5000 });
    headerFails = false;
    await fresh.evaluate(() => dispatchEvent(new Event("focus")));
    await fresh.waitForFunction(() => document.querySelector("#settings-header header a")?.textContent.includes("From a newer version"), null, { timeout: 5000 });
    await fresh.close();
    shared = before;

    // A plain white title on Settings' and the dashboard's own background: the text colour in light, its own in dark.
    const painted = (selector) => page.locator(`${selector} span`, { hasText: /^Plain title$/ }).first()
      .evaluate((el) => { const s = getComputedStyle(el); return [s.color, s.webkitTextFillColor, s.backgroundImage]; });
    const dark = (on) => page.evaluate((value) => document.documentElement.classList.toggle("dark", value), on);
    async function show(style) {
      shared = { ...shared, site_name: "Plain title", site_name_style: { ...style } };
      await page.evaluate(() => dispatchEvent(new Event("focus")));
      for (const selector of ["#settings-header", "#dashboard-header"]) {
        await page.locator(`${selector} span`, { hasText: /^Plain title$/ }).first().waitFor();
      }
    }
    const [text, darkText, white, red] = ["rgb(36, 42, 48)", "rgb(233, 239, 242)", "rgb(255, 255, 255)", "rgb(211, 47, 47)"];
    await show({ ...style, color: "#ffffff" });
    for (const selector of ["#settings-header", "#dashboard-header"]) {
      await dark(false);
      assert.deepEqual(await painted(selector), [text, text, "none"], `${selector}, light`);
      await dark(true);
      assert.deepEqual(await painted(selector), [white, white, "none"], `${selector}, dark`);
    }
    await show({ ...style, color: "#d32f2f" });
    await page.waitForFunction((red) => [...document.querySelectorAll("#settings-header span")]
      .some((el) => el.textContent === "Plain title" && getComputedStyle(el).color === red), red);
    for (const on of [false, true]) {
      await dark(on);
      assert.deepEqual(await painted("#settings-header"), [red, red, "none"], "a readable colour stays");
    }
    await show({ ...style, color: "#111827" });
    await page.waitForFunction((want) => [...document.querySelectorAll("#settings-header span")]
      .some((el) => el.textContent === "Plain title" && getComputedStyle(el).color === want), darkText);
    // An outline is painted over the letters: the text colour where they take it, the title's own where it reads.
    const outlined = (selector) => page.locator(`${selector} span`, { hasText: /^Plain title$/ }).first()
      .evaluate((el) => { const s = getComputedStyle(el); return [s.webkitTextFillColor, s.webkitTextStrokeColor, s.webkitTextStrokeWidth]; });
    const none = "rgba(0, 0, 0, 0)";
    for (const [color, stroke, light, night] of [
      ["transparent", "#ffffff", [text, text], [none, white]],
      ["transparent", "#111827", [none, "rgb(17, 24, 39)"], [darkText, darkText]],
      ["#ffffff", "#ffffff", [text, text], [white, white]],
    ]) {
      await dark(false);
      await show({ ...style, color, textStroke: `2px ${stroke}` });
      for (const selector of ["#settings-header", "#dashboard-header"]) {
        await page.waitForFunction(([selector, fill, line]) => [...document.querySelectorAll(`${selector} span`)].some((el) => {
          const s = getComputedStyle(el);
          return el.textContent === "Plain title" && s.webkitTextFillColor === fill && s.webkitTextStrokeColor === line;
        }), [selector, ...light], { timeout: 5000 });
        assert.deepEqual(await outlined(selector), [...light, "2px"], `${selector}, ${color} with ${stroke}, light`);
        await dark(true);
        assert.deepEqual(await outlined(selector), [...night, "2px"], `${selector}, ${color} with ${stroke}, dark`);
        await dark(false);
      }
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});

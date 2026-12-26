// The server's title in the headers of the dashboard, Settings and the Market, as the server makes the page and through
// hydration, with every title font 3 s late and the header's config 2 s late: it is drawn from the first paint (or its
// place is empty), is never plain text first, and nothing in the header moves.
// YOUEYE_BROWSER_TEST=1 node --import tsx --test tests/title-first-paint.browser.mjs
// Requires the lockfile-pinned Playwright browser. The real pages are checked on a box.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const FONT_DELAY = 3000, CONFIG_DELAY = 2000, SCRIPT_DELAY = 300;

test("a title is there from the first paint and stays put", {
  skip: process.env.YOUEYE_BROWSER_TEST !== "1", timeout: 120000,
}, async (t) => {
  const root = resolve(import.meta.dirname, "../..");
  const require = createRequire(join(root, "control-panel/package.json"));
  const { build } = require("esbuild");
  const { chromium } = require(join(root, "node_modules/.pnpm/playwright@1.59.1/node_modules/playwright"));
  const { defaultDesign } = await import("../../packages/branding/lib/design.ts");
  const { drawnTitle } = await import("../../packages/branding/server.ts");
  const { headerTitle } = await import("../../packages/branding/page-title.ts");
  const fonts = join(root, "ui/public/mytitle/fonts");
  const plain = { fontFamily: "Inter", fontSize: "1.5rem", fontWeight: 700, letterSpacing: "0em", color: "#111111",
    gradient: null, textShadow: "none", textTransform: "none" };
  const studio = (design) => ({ ...plain, mytitle: { ...defaultDesign, ...design } });
  const LOGO = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 9 9'%3E%3Cpath d='M0 0h9v9H0z'/%3E%3C/svg%3E";

  /** What the two servers answer for a box: the header's config, and the title a page is made with. */
  async function answers(site_name, site_name_style, page) {
    const draw = async (word) => {
      const shown = headerTitle(site_name, site_name_style, word);
      return shown.name && shown.style?.mytitle ? drawnTitle(shown.name, shown.style.mytitle, fonts) : null;
    };
    const branding = { site_name, site_name_style, logo_url: LOGO };
    return { config: { ...branding, site_name_drawn: await draw("") }, initial: { ...branding, site_name_drawn: await draw(page) } };
  }

  const entry = `
    import React from "react";
    import { NextIntlClientProvider } from "next-intl";
    import settingsMessages from "./control-panel/messages/en.json";
    import dashboardMessages from "./ui/messages/en.json";
    import { ControlHeader } from "./control-panel/src/components/control-surface/control-header";
    import { HeaderBrand } from "./ui/src/components/layout/header-brand";
    export const App = ({ where, initial }) => <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ ...dashboardMessages, ...settingsMessages }}>
      {where === "dashboard"
        ? <header><a href="/" className="flex items-center gap-2"><HeaderBrand initial={initial} /></a></header>
        : <ControlHeader username="fixture" isAdmin page={where === "market" ? "Market" : undefined} initial={initial} />}
    </NextIntlClientProvider>;`;
  const bundle = (extra, options) => build({
    stdin: { resolveDir: root, loader: "tsx", contents: entry + extra },
    bundle: true, write: false, jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' }, loader: { ".css": "empty" },
    nodePaths: [join(root, "control-panel/node_modules"), join(root, "ui/node_modules")],
    plugins: [{
      name: "local-fixture-resolution",
      setup(build) {
        build.onResolve({ filter: /^@\// }, args => ({
          path: require.resolve(join(root, args.importer.includes("/ui/src/") ? "ui/src" : "control-panel/src", args.path.slice(2))),
        }));
        build.onResolve({ filter: /^next\/link$/ }, () => ({ path: "link", namespace: "fixture" }));
        build.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
          contents: 'import React from "react"; export default function Link({children,...props}) { return <a {...props}>{children}</a> }',
          loader: "tsx", resolveDir: join(root, "control-panel"),
        }));
      },
    }],
    ...options,
  }).then((result) => result.outputFiles[0].text);
  const [script, serverCode] = await Promise.all([
    bundle(`import { hydrateRoot } from "react-dom/client";
      hydrateRoot(document.getElementById("root"), <App {...window.fixture} />, { onRecoverableError: (e) => { (window.recovered ??= []).push(String(e)); } });`,
    { platform: "browser", format: "iife" }),
    bundle(`import { renderToString } from "react-dom/server"; export const render = (props) => renderToString(<App {...props} />);`,
      { platform: "node", format: "cjs" }),
  ]);
  const compiled = { exports: {} };
  new Function("module", "exports", "require", serverCode)(compiled, compiled.exports, require);
  const styles = [":root { --foreground: #242a30; } body { margin: 0 } .flex { display: flex } .items-center { align-items: center } .gap-2 { gap: 8px } .h-6 { height: 24px } .w-6 { width: 24px } .h-9 { height: 36px } .block { display: block } .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%) }",
    await readFile(join(root, "packages/branding/brand.css"), "utf8"),
    await readFile(join(root, "packages/branding/title-ink.css"), "utf8")].join("\n");

  /** The pages shown at the same time, each by its own cookie. */
  const shown = new Map();
  const later = (ms) => new Promise((done) => setTimeout(done, ms));
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, "http://localhost").pathname;
    const { props, config, fonts: asked } = shown.get(/page=(\d+)/.exec(req.headers.cookie ?? "")?.[1]) ?? {};
    if (!props) { res.writeHead(404); res.end(); return; }
    if (path === "/app.js") { await later(SCRIPT_DELAY); res.setHeader("Content-Type", "text/javascript"); res.end(script); return; }
    if (path.startsWith("/mytitle/fonts/") || path.startsWith("/fonts/")) {
      asked.push(path);
      await later(FONT_DELAY);
      if (path.endsWith(".css")) res.setHeader("Content-Type", "text/css");
      try { res.end(await readFile(join(root, "ui/public", path))); } catch { res.writeHead(404); res.end(); }
      return;
    }
    if (path.includes("header/config")) {
      await later(CONFIG_DELAY);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ branding: config, user: { username: "fixture" }, theme: { mode: "light" } }));
      return;
    }
    if (path !== "/") { res.setHeader("Content-Type", "application/json"); res.end("{}"); return; }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    // Every frame: what the header's link shows, and where its parts are.
    res.end(`<!doctype html><html><head><style>${styles}</style><script>
      window.fixture = ${JSON.stringify(props).replaceAll("<", "\\u003c")};
      window.frames_ = [];
      const look = () => {
        const link = document.querySelector("header a");
        if (link) {
          const box = (el) => { const r = el.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map((n) => Math.round(n * 10) / 10).join(" "); };
          const art = [...link.querySelectorAll("svg")].find((el) => el.getBoundingClientRect().width > 0);
          const words = [...link.querySelectorAll("*")].filter((el) => !el.closest("svg") && !el.classList.contains("sr-only") && [...el.childNodes].some((n) => n.nodeType === 3 && n.data.trim())).map((el) => el.textContent).join("|");
          const seen = JSON.stringify({ words, letters: !!art?.querySelector("path[d^=M]"), art: art ? box(art) : "", logo: link.querySelector("img") ? box(link.querySelector("img")) : "", height: Math.round(link.getBoundingClientRect().height) });
          if (window.frames_.at(-1) !== seen) window.frames_.push(seen);
        }
        requestAnimationFrame(look);
      };
      requestAnimationFrame(look);
    </script></head><body><div id="root">${compiled.exports.render(props)}</div><script src="/app.js" async></script></body></html>`);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });

  /** Every different look of the header, from the first frame until the fonts have come. */
  async function looks(where, answer, { late = false } = {}) {
    const id = String(shown.size + 1);
    const state = { props: { where, initial: late ? null : answer.initial }, config: answer.config, fonts: [] };
    shown.set(id, state);
    const origin = `http://127.0.0.1:${server.address().port}`;
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await context.addCookies([{ name: "page", value: id, url: origin }]);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(origin, { waitUntil: "commit" });
    await page.waitForTimeout(CONFIG_DELAY + FONT_DELAY + 1200);
    const result = await page.evaluate(() => ({ seen: window.frames_.map((f) => JSON.parse(f)), recovered: window.recovered ?? [] }));
    await context.close();
    assert.deepEqual([errors, result.recovered], [[], []], "no error, and the browser agrees with the server's page");
    return { seen: result.seen, fonts: state.fonts };
  }

  try {
    for (const [name, style, word] of [
      ["Kitchen", studio({ name: "Kitchen", effect: "extrude" }), "Kitchen"],
      ["Семья Ивановых", studio({ name: "Семья Ивановых", font: "rubik" }), "Семья Ивановых"],
      ["YouEye", studio({ name: "YouEye", font: "rubik" }), "the page's word"],
    ]) {
      await t.test(`a studio title: ${word}`, async () => {
        await Promise.all([["dashboard", "Home"], ["settings", "Settings"], ["market", "Market"]].map(async ([where, page]) => {
          const { seen, fonts: asked } = await looks(where, await answers(name, style, page));
          assert.equal(seen.length, 1, `${where}: one look from the first frame on: ${JSON.stringify(seen)}`);
          assert.equal(seen[0].letters, true, `${where}: drawn`);
          assert.equal(seen[0].words, "", `${where}: no plain text`);
          assert.deepEqual(asked, [], `${where}: no title font is loaded`);
        }));
      });
    }
    await t.test("no title in time: its place is empty, then the drawn title, never other text", async () => {
      const { seen } = await looks("settings", await answers("Kitchen", studio({ name: "Kitchen" }), "Settings"), { late: true });
      assert.deepEqual(seen.map((look) => [look.words, look.letters]), [["", false], ["", true]], JSON.stringify(seen));
      assert.equal(seen[0].height, seen[1].height, "as high as the title");
    });
    await t.test("a dashboard of an earlier release draws no title: an empty space until the font has come", async () => {
      const answer = await answers("Kitchen", studio({ name: "Kitchen" }), "Settings");
      delete answer.config.site_name_drawn;
      const { seen } = await looks("settings", answer, { late: true });
      assert.ok(seen.every((look) => look.words === ""), JSON.stringify(seen));
      assert.equal(seen.at(-1).letters, true);
      assert.equal(new Set(seen.map((look) => look.height)).size, 1);
    });
    await t.test("a plain title is its own name from the first paint", async () => {
      await Promise.all(["dashboard", "settings", "market"].map(async (where) => {
        const { seen } = await looks(where, await answers("Kitchen", plain, "Settings"));
        assert.ok(seen.every((look) => look.words === "Kitchen"), JSON.stringify(seen));
      }));
    });
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
  }
});

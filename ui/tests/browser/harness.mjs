// A dashboard surface (the drawer, All apps) on a page of its own in a real browser: the component bundled with
// esbuild, the dashboard's own Tailwind CSS and fonts, English words (or another `locale`), and a fixture API the test answers.
// Used by the *.browser.mjs checks; they run with YOUEYE_BROWSER_TEST=1 and the lockfile-pinned Playwright browser.
// This is not installed acceptance: the box runs the real build.
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

export const skip = process.env.YOUEYE_BROWSER_TEST !== "1";
const ui = resolve(import.meta.dirname, "../..");
const repo = resolve(ui, "..");
const require = createRequire(join(ui, "package.json"));

let cssCache = null;
/** The dashboard's stylesheet, compiled once per run as Next compiles it (Tailwind 4 over ui/src). */
async function dashboardCss() {
  if (cssCache) return cssCache;
  const tailwind = require("@tailwindcss/postcss");
  const postcss = createRequire(require.resolve("@tailwindcss/postcss"))("postcss");
  const from = join(ui, "src/app/globals.css");
  const result = await postcss([tailwind({ base: ui })]).process(await readFile(from, "utf8"), { from });
  cssCache = result.css;
  return cssCache;
}

/**
 * Bundles `source` (TSX run in the page; `@/` imports resolve to ui/src) and serves it. `api(request, body)` answers
 * fetches to /api/… (return { status, json } or undefined for 404). Runs `run({ browser, origin, calls })`, where
 * `calls` lists every API request in order ({ method, path, body }).
 */
export async function withSurface({ source, api, locale = "en" }, run) {
  const { build } = require("esbuild");
  const { chromium } = require(join(repo, "node_modules/.pnpm/playwright@1.59.1/node_modules/playwright"));
  const messages = JSON.parse(await readFile(join(ui, `messages/${locale}.json`), "utf8"));
  const compiled = await build({
    stdin: {
      resolveDir: ui, loader: "tsx", contents: `
        import React from "react";
        import { createRoot } from "react-dom/client";
        import { NextIntlClientProvider } from "next-intl";
        ${source}
        createRoot(document.getElementById("root")).render(
          <NextIntlClientProvider locale="${locale}" messages={window.__messages} timeZone="UTC"><Fixture /></NextIntlClientProvider>);
      `,
    },
    bundle: true, platform: "browser", format: "iife", write: false, jsx: "automatic", outdir: "out",
    tsconfig: join(ui, "tsconfig.json"),
    nodePaths: [join(ui, "node_modules")],
    alias: {
      "next/link": join(import.meta.dirname, "stubs/link.tsx"),
      "next/navigation": join(import.meta.dirname, "stubs/navigation.ts"),
    },
    define: { "process.env.NODE_ENV": '"production"' },
    logLevel: "silent",
  });
  const script = compiled.outputFiles.find((file) => file.path.endsWith(".js")).text;
  // The components' own stylesheets (the title's), as Next adds them to the page.
  const css = [await dashboardCss(), ...compiled.outputFiles.filter((file) => file.path.endsWith(".css")).map((file) => file.text)].join("\n");
  const calls = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname;
    if (path === "/app.js") { res.setHeader("Content-Type", "text/javascript"); res.end(script); return; }
    if (path === "/app.css") { res.setHeader("Content-Type", "text/css"); res.end(css); return; }
    if (path.startsWith("/fonts/") || path.startsWith("/icons/") || path.startsWith("/mytitle/")) {
      if (path.endsWith(".svg")) res.setHeader("Content-Type", "image/svg+xml");
      try { res.end(await readFile(join(ui, "public", path))); } catch { res.writeHead(404); res.end(); }
      return;
    }
    if (path.startsWith("/api/")) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const text = Buffer.concat(chunks).toString("utf8");
      let body = null;
      try { body = text ? JSON.parse(text) : null; } catch { body = text; }
      calls.push({ method: req.method, path: path + url.search, body });
      const answer = await api({ method: req.method, path, search: url.searchParams }, body);
      res.writeHead(answer?.status ?? (answer ? 200 : 404), { "Content-Type": "application/json" });
      res.end(JSON.stringify(answer?.json ?? {}));
      return;
    }
    res.setHeader("Content-Type", "text/html");
    res.end('<!doctype html><html lang="' + locale + '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<link rel="stylesheet" href="/app.css">' +
      `<script>window.__messages=${JSON.stringify(messages).replace(/</g, "\\u003c")}</script></head>` +
      '<body><div id="root"></div><script src="/app.js"></script></body></html>');
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  try {
    await run({ browser, origin, calls });
  } finally {
    await browser.close();
    server.close();
  }
}

/** A page with the given size and colour scheme, failing the test on any page error. */
export async function openPage(browser, origin, { width = 1440, height = 900, dark = false, reducedMotion = false, mobile = false, path = "/" } = {}) {
  const context = await browser.newContext({
    viewport: { width, height }, colorScheme: dark ? "dark" : "light", reducedMotion: reducedMotion ? "reduce" : "no-preference",
    isMobile: mobile, hasTouch: mobile,
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
  // The init script runs before <html> exists: add the class as soon as it does, before the app renders.
  if (dark) await page.addInitScript(() => document.addEventListener("readystatechange", () => document.documentElement.classList.add("dark"), { once: true }));
  await page.goto(origin + path);
  return { page, errors };
}

/**
 * How the app icons under `icons` ({ name: selector of the icon's outer element }) are drawn: whether anything stands
 * round the picture (a background, border, shadow, clipping), and the colour of a symbol's tile.
 */
export async function iconLooks(page, icons) {
  return page.evaluate((selectors) => Object.fromEntries(Object.entries(selectors).map(([name, selector]) => {
    const outer = document.querySelector(selector);
    if (!outer) return [name, null];
    const clear = (value) => value === "transparent" || /^rgba\(.*, 0\)$/.test(value);
    const box = (el) => {
      const style = getComputedStyle(el);
      return !clear(style.backgroundColor) || style.backgroundImage !== "none" || parseFloat(style.borderTopWidth) > 0
        || style.boxShadow !== "none" || style.overflow !== "visible" && el.tagName !== "IMG";
    };
    const pictures = [...outer.querySelectorAll("img")].filter((el) => getComputedStyle(el).display !== "none");
    const tile = outer.querySelector(".ye-app-icon-tile");
    const size = outer.getBoundingClientRect();
    const inner = (pictures[0] ?? tile)?.getBoundingClientRect();
    return [name, {
      boxed: box(outer) || pictures.some(box),
      pictures: pictures.map((el) => el.getAttribute("src")),
      padding: pictures[0] ? parseFloat(getComputedStyle(pictures[0]).paddingTop) : 0,
      tile: tile ? getComputedStyle(tile).backgroundColor : null,
      fills: !!inner && Math.abs(inner.width - size.width) < 1 && Math.abs(size.width - size.height) < 1,
    }];
  })), icons);
}

// Settings → System → Usage inside the real Settings shell, with the panel's own CSS and compiled as the panel is, served
// with a made-up box (usage-box.ts). An app's page, Network and the agents are there too, for what they share with it
// (`box.hook` answers for them). Used by tests/usage-*.browser.mjs and settings-tab-rows.browser.mjs (YOUEYE_BROWSER_TEST=1, the
// lockfile's Playwright browser).
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { reactCompiler } from "./react-compiler.mjs";
import { usageBox } from "./usage-box.ts";

export const options = { skip: process.env.YOUEYE_BROWSER_TEST !== "1", timeout: 180_000 };
const root = resolve(import.meta.dirname, "../../..");
const panel = join(root, "control-panel");

const stubs = {
  // The address, followed as Next follows it: links and history changes draw the page again without loading it.
  "next/navigation": `
    import { useSyncExternalStore } from "react";
    const listeners = new Set();
    for (const name of ["replaceState", "pushState"]) {
      const real = history[name].bind(history);
      history[name] = (...args) => { real(...args); listeners.forEach((listen) => listen()); };
    }
    export const go = (href, how) => { history[how](null, "", href); if (how === "pushState") scrollTo(0, 0); };
    addEventListener("popstate", () => listeners.forEach((listen) => listen()));
    const useHref = () => useSyncExternalStore((listen) => { listeners.add(listen); return () => listeners.delete(listen); }, () => location.href);
    export const useSearchParams = () => { useHref(); return new URLSearchParams(location.search); };
    export const usePathname = () => { useHref(); return location.pathname; };
    const router = { push: (href) => go(href, "pushState"), replace: (href) => go(href, "replaceState"), refresh() {}, prefetch() {}, back: () => history.back() };
    export const useRouter = () => router;`,
  "next/link": `import React from "react"; import { go } from "next/navigation";
    export default React.forwardRef(({ href, prefetch, onClick, ...rest }, ref) => <a ref={ref} href={String(href)} {...rest}
      onClick={(event) => { onClick?.(event); if (event.defaultPrevented || event.metaKey || event.ctrlKey) return; event.preventDefault(); go(String(href), "pushState"); }} />);`,
  "next/image": `import React from "react"; export default ({ unoptimized, priority, fill, ...props }) => <img {...props} />;`,
};

let built;
async function bundled() {
  const require = createRequire(join(panel, "package.json"));
  const { build } = require("esbuild");
  const postcss = createRequire(require.resolve("@tailwindcss/postcss"))("postcss");
  const cssFile = join(panel, "src/app/globals.css");
  const [script, css] = await Promise.all([
    build({
      stdin: { resolveDir: panel, loader: "tsx", contents: `
        import React from "react";
        import { createRoot } from "react-dom/client";
        import { NextIntlClientProvider } from "next-intl";
        import { usePathname } from "next/navigation";
        import en from "./messages/en.json";
        import de from "./messages/de.json";
        import { SettingsShell } from "./src/components/settings-shell/settings-shell";
        import { UsageClient } from "./src/components/usage/usage-client";
        import { AppsClient } from "./src/components/settings-shell/apps-client";
        import { AgentsSection } from "./src/components/keys-access/agents-section";
        import { NetworkClient } from "./src/components/settings-shell/network-client";
        const locale = document.documentElement.lang;
        function Page() {
          const path = usePathname();
          const base = "/settings/system/usage";
          return (
            <SettingsShell isAdmin username="sam">
              {path === base || path.startsWith(base + "/") ? <UsageClient path={path.slice(base.length).split("/").filter(Boolean).map(decodeURIComponent)} siteName="Millhouse" />
                : path.startsWith("/settings/apps/") ? <AppsClient isAdmin initialAppId={path.split("/").pop()} />
                : path === "/settings/keys" ? <><h1>{path}</h1><AgentsSection /></>
                : path === "/settings/network" ? <NetworkClient />
                : <h1>{path}</h1>}
            </SettingsShell>);
        }
        createRoot(document.getElementById("root")).render(
          <NextIntlClientProvider locale={locale} messages={{ en, de }[locale]} timeZone="UTC"><div className="min-h-screen bg-background"><Page /></div></NextIntlClientProvider>);` },
      bundle: true, platform: "browser", format: "iife", write: false, jsx: "automatic", tsconfig: join(panel, "tsconfig.json"), nodePaths: [join(panel, "node_modules")],
      define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" }, logLevel: "error",
      plugins: [{ name: "next", setup(b) {
        b.onResolve({ filter: /^next\/(navigation|link|image)$/ }, ({ path }) => ({ path, namespace: "next" }));
        // Named by a module only the server runs.
        b.onResolve({ filter: /^(node:)?https?$/ }, ({ path }) => ({ path, namespace: "server" }));
        b.onLoad({ filter: /.*/, namespace: "server" }, () => ({ contents: "module.exports = {};" }));
        b.onLoad({ filter: /.*/, namespace: "next" }, ({ path }) => ({ contents: stubs[path], loader: "jsx", resolveDir: panel }));
      } }, reactCompiler()],
    }),
    readFile(cssFile, "utf8").then((text) => postcss([require("@tailwindcss/postcss")({ base: panel })]).process(text, { from: cssFile })),
  ]);
  return { script: script.outputFiles[0].text, css: css.css };
}

/** Serves the pages. `box.made` is the made-up box; `box.hook(method, path, url)` answers in its place: [body, status]. */
export async function withUsage(run, launch = {}) {
  const { script, css } = await (built ??= bundled());
  const { chromium } = createRequire(import.meta.url)(join(root, "node_modules/.pnpm/playwright@1.59.1/node_modules/playwright"));
  const box = { made: usageBox("usual"), calls: [], hook: null, log: "2026-12-28T08:00:02Z  info   started\n2026-12-28T08:00:04Z  info   listening on port 8080\n" };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname;
    const json = (body, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
    if (path === "/app.js") { res.setHeader("Content-Type", "text/javascript"); return res.end(script); }
    if (path === "/app.css") { res.setHeader("Content-Type", "text/css"); return res.end(css); }
    if (path.includes("fonts/") || path.includes("/icons/")) {
      const file = await readFile(join(panel, "public", path)).catch(() => readFile(join(panel, "public", path.replace(/^\/settings/, "")))).catch(() => null);
      if (!file) { res.writeHead(404); return res.end(); }
      if (path.endsWith(".svg")) res.setHeader("Content-Type", "image/svg+xml");
      return res.end(file);
    }
    if (!path.startsWith("/api/") && !path.startsWith("/settings/api/")) {
      const look = (req.headers.cookie ?? "").match(/look=(\w+)-(\w+)/);
      res.setHeader("Content-Type", "text/html");
      return res.end(`<!doctype html><html lang="${look?.[1] ?? "en"}" class="${look?.[2] === "dark" ? "dark" : ""}"><head><meta name="viewport" content="width=device-width, initial-scale=1">
        <link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script src="/app.js"></script></body></html>`);
    }
    box.calls.push(`${req.method} ${path}${url.search}`);
    const own = await box.hook?.(req.method, path, url);
    if (own) return json(...own);
    if (path === "/settings/api/auth/csrf") return json({ csrfToken: "fixture" });
    if (path === "/api/usage") return json(box.made.report(url.searchParams.get("range") ?? undefined, url.searchParams.get("app") ?? undefined));
    if (path === "/api/containers") return json(box.made.inventory);
    if (path.endsWith("/log")) return json({ available: true, text: box.log });
    if (path.endsWith("/restart")) {
      box.made.find(decodeURIComponent(path.split("/").at(-2))).since = new Date().toISOString();
      return json({ success: true });
    }
    if (path.startsWith("/api/containers/")) {
      const found = box.made.details(decodeURIComponent(path.split("/").pop()));
      return found ? json(found) : json({ error: "gone" }, 404);
    }
    if (path.endsWith("/system/gpu")) return json({ gpus: [{ vendor: "intel", product: "UHD Graphics 630", used: true }], memoryMiB: 16000 });
    json({}, 404);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const browser = await chromium.launch({ args: ["--no-sandbox"], ...launch });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const errors = [];
  /** `path` is under Usage, or a whole one from /settings/. */
  const open = async (path = "", { width = 1440, height = 900, look = "en-light", touch = false } = {}) => {
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, timezoneId: "UTC" });
    await context.addCookies([{ name: "look", value: look, url: origin }]);
    const page = await context.newPage();
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => { if (message.type() === "error" && !/Failed to load resource/.test(message.text())) errors.push(message.text()); });
    await page.goto(`${origin}${path.startsWith("/settings/") ? "" : "/settings/system/usage"}${path}`);
    await page.locator("h1").first().waitFor();
    return page;
  };
  try {
    await run({ box, open, situation: (name) => { box.made = usageBox(name); } });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.close();
  }
}

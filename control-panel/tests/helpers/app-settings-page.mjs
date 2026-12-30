// An app's page in Settings → Apps, bundled from its sources and served with a box that answers what a test makes it
// answer. Used by the *.browser.mjs tests of the page (YOUEYE_BROWSER_TEST=1, the lockfile's Playwright browser).
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

export const skip = process.env.YOUEYE_BROWSER_TEST !== "1";

const stubs = {
  // The page's own address, followed as Next follows it: history changes re-render.
  "next/navigation": `
    import { useSyncExternalStore } from "react";
    const listeners = new Set();
    for (const name of ["replaceState", "pushState"]) {
      const real = history[name].bind(history);
      history[name] = (...args) => { real(...args); listeners.forEach((listen) => listen()); };
    }
    addEventListener("popstate", () => listeners.forEach((listen) => listen()));
    const useHref = () => useSyncExternalStore((listen) => { listeners.add(listen); return () => listeners.delete(listen); }, () => location.href);
    export const useSearchParams = () => { useHref(); return new URLSearchParams(location.search); };
    export const usePathname = () => { useHref(); return location.pathname; };
    const router = { push(href) { window.pushed = href; }, replace() {}, refresh() {}, prefetch() {}, back() {} };
    export const useRouter = () => router;`,
  "next/link": `import React from "react"; export default React.forwardRef(({ href, prefetch, ...rest }, ref) => <a ref={ref} href={String(href)} {...rest} />);`,
  "next/image": `import React from "react"; export default (props) => <img {...props} />;`,
};

let bundle;
let styles;

/** The panel's own CSS, for a test that looks at the page rather than only at its words. */
export async function panelCSS(root) {
  const panel = join(root, "control-panel");
  const require = createRequire(join(panel, "package.json"));
  const postcss = createRequire(require.resolve("@tailwindcss/postcss"))("postcss");
  const from = join(panel, "src/app/globals.css");
  return (await postcss([require("@tailwindcss/postcss")({ base: panel })]).process(await readFile(from, "utf8"), { from })).css;
}

/** The page's script, built once for a test file. */
async function bundled(root) {
  const panel = join(root, "control-panel");
  const require = createRequire(join(panel, "package.json"));
  const { build } = require("esbuild");
  const compiled = await build({
    stdin: { resolveDir: panel, loader: "tsx", contents: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { NextIntlClientProvider } from "next-intl";
      import en from "./messages/en.json"; import ru from "./messages/ru.json"; import es from "./messages/es.json";
      import de from "./messages/de.json"; import fr from "./messages/fr.json";
      import { AppsClient } from "./src/components/settings-shell/apps-client";
      const wanted = new URLSearchParams(location.search);
      const locale = wanted.get("locale") || "en";
      document.documentElement.classList.toggle("dark", wanted.has("dark"));
      createRoot(document.getElementById("root")).render(
        <NextIntlClientProvider locale={locale} messages={{ en, ru, es, de, fr }[locale]} timeZone="UTC">
          <AppsClient isAdmin={!location.search.includes("member")} initialAppId={location.pathname.split("/").pop()} />
        </NextIntlClientProvider>);` },
    bundle: true, platform: "browser", format: "iife", write: false, jsx: "automatic",
    tsconfig: join(panel, "tsconfig.json"), nodePaths: [join(panel, "node_modules")],
    define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" }, logLevel: "error",
    plugins: [{ name: "next", setup(b) {
      b.onResolve({ filter: /^next\/(navigation|link|image)$/ }, ({ path }) => ({ path, namespace: "next" }));
      b.onLoad({ filter: /.*/, namespace: "next" }, ({ path }) => ({ contents: stubs[path], loader: "jsx", resolveDir: panel }));
    } }],
  });
  return compiled.outputFiles[0].text;
}

/** `styled`: with the panel's CSS. */
export async function withAppSettings(run, { styled = false } = {}) {
  const root = resolve(import.meta.dirname, "../../..");
  const script = await (bundle ??= bundled(root));
  const css = styled ? await (styles ??= panelCSS(root)) : "";
  const { chromium } = createRequire(import.meta.url)(join(root, "node_modules/.pnpm/playwright@1.59.1/node_modules/playwright"));

  const app = (id, more = {}) => ({
    id, displayName: id[0].toUpperCase() + id.slice(1), description: "An app", icon: "Package", category: "user", type: "docker-lxd",
    containers: [{ name: id, status: "running" }], status: "running", enabled: true, desiredState: "running", updateAvailable: false, version: "1.0", ...more,
  });
  const box = {
    calls: [], frames: 0, frameDownUntil: 0, ai: null, lan: null, readsFail: false, names: {}, defaultHeader: "logo-text", ownHeader: {}, accessSaves: [], bridgesDown: false,
    policy: { schemaVersion: 1, appId: "jellyfin", installationId: "i1", ownerId: "u1", mode: "owner", userIds: [], groupIds: [], revision: 1,
      state: "ready", publicAccess: false, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" },
    apps: [
      app("jellyfin"), app("notes", { hasSettingsPanel: true }), app("tailscale", { noWebAddress: true }),
      app("gone", { serviceCredentialState: "pending", removalUnfinished: true, status: "stopped", enabled: false, desiredState: "stopped" }),
      app("blocked", { updateBlocked: { code: "source-unavailable", message: "x" } }),
    ],
    /** The people an app's owner and the ones who may enter are chosen from. */
    users: [{ id: "u1", label: "Anna", username: "anna", active: true }, { id: "u2", label: "Ben", username: "ben", active: true }],
    /** The answers the test holds back: the removal and the save. */
    uninstall: null, save: null,
    /** A test's own answers: `(method, path, body) => [body, status]`, "drop" (the connection
     *  breaks without an answer), or nothing for the box's usual one. */
    hook: null,
  };
  const server = createServer(async (req, res) => {
    const { pathname: path } = new URL(req.url, "http://localhost");
    const json = (body, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
    if (path === "/app.js") { res.setHeader("Content-Type", "text/javascript"); return res.end(script); }
    if (path === "/app.css") { res.setHeader("Content-Type", "text/css"); return res.end(css); }
    if (/^\/settings\/fonts\/plex\/[a-z-]+\.woff2$/.test(path)) return res.end(await readFile(join(root, "control-panel/public", path)));
    if (path === "/embed/settings") {
      box.frames += 1;
      if (Date.now() < box.frameDownUntil) { res.writeHead(502, { "Content-Type": "text/html" }); return res.end("starting"); }
      res.setHeader("Content-Type", "text/html");
      return res.end('<input id="own" value=""><script>parent.postMessage({ type: "youeye:resize", height: 300 }, "*")</script>');
    }
    if (!path.includes("/api/")) {
      res.setHeader("Content-Type", "text/html");
      return res.end('<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">' + (styled ? '<link rel="stylesheet" href="/app.css">' : "") + '</head><body><div id="root"' + (styled ? ' class="mx-auto max-w-3xl bg-background p-4 text-foreground"' : "") + '></div><script src="/app.js"></script></body></html>');
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    box.calls.push(`${req.method} ${path}`);
    const own = await box.hook?.(req.method, path, body);
    if (own === "drop") return res.destroy();
    if (own) return json(...own);
    if (path.endsWith("/apps/unified")) return json({ apps: box.apps });
    if (path.endsWith("/apps/drawer")) return json({ apps: box.apps.map(({ id, displayName, status, hasSettingsPanel }) => ({
      id, name: box.names[id] ?? displayName, status, hasSettingsPanel, url: `http://${req.headers.host}/app/${id}`, order: 0 })) });
    if (path.includes("/apps/branding/user/")) {
      const id = path.split("/").pop();
      if (req.method === "PUT") {
        box.names[id] = body.customName;
        if (body.headerDisplayMode !== undefined) box.ownHeader[id] = body.headerDisplayMode;
      }
      return json({ headerDisplayMode: box.ownHeader[id] ?? box.defaultHeader, originalName: "Jellyfin", customName: box.names[id] ?? null });
    }
    if (path.includes("/apps/branding/server/")) {
      if (req.method === "PUT") box.defaultHeader = body.headerDisplayMode;
      return json({ headerDisplayMode: box.defaultHeader, originalName: "Jellyfin" });
    }
    if (path.endsWith("/control")) {
      // As a real stop and start do: the policy waits while the app is off, and each change of it is a new revision.
      const on = body.action !== "stop";
      const state = on ? "ready" : "pending";
      if (box.policy.state !== state) Object.assign(box.policy, { state, revision: box.policy.revision + 1, updatedAt: `2026-12-02T00:00:0${box.policy.revision}Z` });
      const id = path.split("/").at(-2);
      Object.assign(box.apps.find((one) => one.id === id), { status: on ? "running" : "stopped", enabled: on, desiredState: on ? "running" : "stopped",
        containers: [{ name: id, status: on ? "running" : "stopped" }] });
      if (id === "notes" && on) box.frameDownUntil = Date.now() + 1500;
      if (box.ai) box.ai.enabled = on;
      if (box.lan) box.lan.address = null;
      if (box.lan && on) setTimeout(() => { box.lan.address = "192.0.2.7"; }, box.lan.slow ?? 0);
      return json({ success: true });
    }
    if (/\/apps\/[^/]+\/access$/.test(path)) {
      if (req.method === "PUT") {
        box.accessSaves.push(body);
        if (body.expectedRevision !== box.policy.revision) return json({ error: "changed elsewhere" }, 409);
        Object.assign(box.policy, body.policy, { revision: box.policy.revision + 1 });
      }
      return json({ policy: box.policy, reconciliation: "applied", groups: [], resources: [], siteName: "Home", users: box.users });
    }
    if (path.endsWith("/jellyfin/ai") && box.ai) return box.readsFail ? json({ error: "no" }, 503) : json(box.ai);
    if (path.endsWith("/jellyfin/devices") && box.lan) return box.readsFail ? json({ error: "no" }, 503) : json({
      appId: "jellyfin", usb: [], missing: [], lan: { reason: "Finds TVs.", enabled: true, refused: false, address: box.lan.address, homeNetwork: { kind: "wired" } } });
    // As a box answers for an app without any of these.
    if (/\/(permissions|consents)\/app\/[^/]+$/.test(path)) return json({ permissions: [] });
    if (path.endsWith("/ai")) return json({ supported: false, currentActorId: "u1" });
    if (path.endsWith("/sign-in")) return json({ available: false, enabled: false });
    if (path.endsWith("/ports")) return json({ ports: [], containers: ["main"] });
    if (path.endsWith("/notify")) return json({ appId: path.split("/").at(-2), enabled: false, audience: "admins", automatic: false, pending: null, problem: null, addresses: null });
    if (path.endsWith("/notify/me")) return json({ enabled: false, setup: null, addresses: null });
    if (path.endsWith("/auto-update")) return json({ autoUpdate: false });
    if (path.endsWith("/csrf")) return json({ csrfToken: "t" });
    if (path.endsWith("/inputs")) {
      if (req.method === "PUT") return json(...await box.save.promise);
      return json({ inputs: [{ name: "API_KEY", label: "API key", secret: false, set: true, value: "old", required: true }] });
    }
    if (path.endsWith("/market/uninstall")) {
      // As a real one: its records say "not finished" while it runs, and are gone before it answers.
      const app = box.apps.find((one) => one.id === body.appId);
      const before = { ...app };
      Object.assign(app, { serviceCredentialState: "pending", removalUnfinished: true });
      const answer = await box.uninstall.promise;
      if (answer[1] >= 400) { for (const key of Object.keys(app)) delete app[key]; Object.assign(app, before); }
      else box.apps = box.apps.filter((one) => one !== app);
      return json(...answer);
    }
    if (path.endsWith("/suggestions")) return json([]);
    if (path.endsWith("/bridges")) return box.bridgesDown ? json({ error: "no" }, 503) : json({ bridges: [] });
    if (path.endsWith("/internet-grants")) return json([]);
    if (path.endsWith("/tailscale/remote-access")) return json({ network: "Tailscale", box: "box", routes: "advertised", homeNetwork: false,
      homeCidr: "192.0.2.0/24", boxAddress: "192.0.2.2", exitNode: false, exitNodeOffered: false, status: { state: "connected" } });
    if (path.endsWith("/remote-access")) return json({ code: "not-remote-access" }, 400);
    return json({ error: "no" }, 404);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  const errors = [];
  try {
    await run({
      box,
      async open(path, { wait = true, width = 390, height = 844 } = {}) {
        const page = await browser.newPage({ viewport: { width, height } });
        page.setDefaultTimeout(5000);
        page.on("pageerror", (error) => errors.push(`${path}: ${error.message}`));
        await page.goto(`http://127.0.0.1:${server.address().port}/settings/apps/${path}`);
        if (wait) await page.locator('[role="tab"][aria-selected="true"]').waitFor();
        return page;
      },
    });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
  }
}

export const tab = (page, id) => page.locator(`#app-tab-${id}`).click();
export const selected = (page) => page.locator('[role="tab"][aria-selected="true"]').getAttribute("id");
export const visible = (page, selector) => page.locator(selector).isVisible();

/** Overview's power buttons, from any tab: each ends when the page says the new state. */
export async function turnOff(page) {
  await page.getByRole("button", { name: "Turn off", exact: true }).click();
  await page.locator("[role=dialog] button").last().click();
  await page.getByRole("button", { name: "Start app", exact: true }).waitFor();
}
export async function start(page) {
  await page.getByRole("button", { name: "Start app", exact: true }).click();
  await page.getByRole("button", { name: "Restart", exact: true }).waitFor();
}

// The real set-up page (src/app/setup/page.tsx) with the page's own CSS in a real browser, against a stand-in box and a
// stand-in YouEye Names check: the check answers by itself (or not, `box.check`), and the test says what the box makes of
// the claim.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { reactCompiler } from "./react-compiler.mjs";
import { sourceAlias } from "./source-alias.mjs";

const root = resolve(import.meta.dirname, "../../..");
const panel = join(root, "control-panel");
export const NAME = "calm-river";
export const FQDN = "calm-river.names.test";
const NAMES = "https://names.test";
const CONTEXT = "stand-in-context-0123456789";
const KEY = "k".repeat(43);
/** What a person copies from the check's own page. */
export const CODE = `${CONTEXT}.${"s".repeat(43)}`;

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
        import en from "./messages/en.json"; import ru from "./messages/ru.json"; import es from "./messages/es.json";
        import de from "./messages/de.json"; import fr from "./messages/fr.json";
        import { BrandingLocaleProvider } from "@youeye/branding/locale";
        import SetupPage from "./src/app/setup/page";
        const wanted = new URLSearchParams(location.search);
        const locale = wanted.get("locale") || "en";
        document.documentElement.lang = locale;
        document.documentElement.classList.toggle("dark", wanted.has("dark"));
        createRoot(document.getElementById("root")).render(
          <NextIntlClientProvider locale={locale} messages={{ en, ru, es, de, fr }[locale]} timeZone="UTC"><BrandingLocaleProvider locale={locale}><main className="onboarding-shell first-run-page"><SetupPage /></main></BrandingLocaleProvider></NextIntlClientProvider>);` },
      bundle: true, platform: "browser", format: "iife", write: false, outdir: "out", jsx: "automatic", nodePaths: [join(panel, "node_modules")],
      define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" }, logLevel: "error", loader: { ".woff2": "dataurl" },
      plugins: [{
        name: "next-navigation",
        setup(plugin) {
          // Named by a type-only path of the page's imports; Next leaves it out too.
          plugin.onResolve({ filter: /^(node:)?https?$/ }, () => ({ path: "empty", namespace: "stand-in" }));
          plugin.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: "navigation", namespace: "stand-in" }));
          plugin.onLoad({ filter: /^empty$/, namespace: "stand-in" }, () => ({ loader: "js", contents: "export default {};" }));
          plugin.onLoad({ filter: /^navigation$/, namespace: "stand-in" }, () => ({ loader: "js", contents: `
            const router = { replace: (to) => window.location.assign(to), push: (to) => window.location.assign(to), refresh: () => {} };
            export const useRouter = () => router; export const usePathname = () => "/setup"; export const useSearchParams = () => new URLSearchParams();` }));
        },
      }, sourceAlias(() => join(panel, "src")), reactCompiler()],
    }),
    readFile(cssFile, "utf8").then((text) => postcss([require("@tailwindcss/postcss")({ base: panel })]).process(text, { from: cssFile })),
  ]);
  const part = (kind) => script.outputFiles.find((file) => file.path.endsWith(kind))?.text ?? "";
  return { script: part(".js"), css: css.css + part(".css") };
}

/**
 * The Names service's own page in the frame: says it is ready, and hands the check's result over once it was started, or
 * when its button is pressed (`press`).
 */
const CHECK_PAGE = (challenge, press) => `<!doctype html><body>Stand-in check ${press ? '<button id="pass">I am not a robot</button>' : ""}<script>
  const send = (type, more) => parent.postMessage({ protocol: "youeye-names.verified-setup", v: 1, type, sessionId: ${JSON.stringify(challenge.sessionId)}, ...more }, "*");
  const pass = () => send("result", {
    setupSession: ${JSON.stringify(CODE)}, expiresAt: ${JSON.stringify(challenge.expiresAt)},
    binding: { installFingerprint: ${JSON.stringify(challenge.installFingerprint)}, name: ${JSON.stringify(challenge.name)}, currentIp: ${JSON.stringify(challenge.currentIp)} } });
  addEventListener("message", (event) => { if (event.data?.type === "init") ${press ? "document.getElementById('pass').onclick = pass" : "pass()"}; });
  send("ready");</script></body>`;

/**
 * Runs `run({ box, open, toAddress, claim, browser })`; `open({ held, failing })` holds back the answers to those paths for
 * that page, or answers them 503. `box`:
 * - `lease`, `starting`, `startError`: what the box knows of the claim (the last start's, unless `startAttempt` says whose);
 * - `onStart(answer)`: what the box does with a start request; `answer(body, status)` sends the reply, or never call it;
 * - `away`: the box answers nothing at all;
 * - `names`: the free names, a list for each time new ones are asked for (the last one again after that);
 * - `check`: "passes" by itself, waits for a "press", or "loads never" in the page; `checkLasts`: how long it is good for, in ms;
 * - `service`: "ready", "paused" or "offline"; `lastName`: the owner's, for the server's name; `noticeFails`;
 * - `starts`, `asked`: the start requests, and every path asked for.
 */
export async function withSetupPage(run) {
  const { script, css } = await (built ??= bundled());
  const { chromium } = createRequire(import.meta.url)(join(root, "node_modules/.pnpm/playwright@1.59.1/node_modules/playwright"));
  const box = { lease: null, starting: null, startError: null, config: {}, progress: { state: "pending", steps: {}, running: false }, capabilities: ["verified-setup-v1"], onStart: null, away: false,
    starts: [], asked: [], releases: 0, names: [[NAME]], previews: 0, check: "passes", checkLasts: 200_000, service: "ready", lastName: "", noticeFails: false };
  const challenges = new Map();
  const status = () => ({
    name: box.lease?.name ?? null, fqdn: box.lease?.fqdn ?? null, stage: box.lease?.stage ?? "none", running: Boolean(box.lease), error: null,
    starting: box.starting, startError: box.startError, startAttempt: box.startAttempt ?? box.starts.at(-1)?.attempt ?? null,
  });
  const server = createServer(async (req, res) => {
    const { pathname: path } = new URL(req.url, "http://localhost");
    const json = (body, code = 200, headers = {}) => { res.writeHead(code, { "Content-Type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    if (path === "/app.js") { res.setHeader("Content-Type", "text/javascript; charset=utf-8"); return res.end(script); }
    if (path === "/app.css") { res.setHeader("Content-Type", "text/css"); return res.end(css); }
    if (path.startsWith("/api/")) {
      box.asked.push(path);
      if (box.away) { req.socket.destroy(); return undefined; }
    }
    switch (path) {
      case "/api/auth/csrf": return json({ csrfToken: "fixture" });
      case "/api/setup/config": return json({ site_name: "YouEye", domain: "", subdomains: {}, setup_completed: false, ...box.config });
      case "/api/setup/branding": return json({});
      case "/api/setup/status": return json(box.progress);
      case "/api/setup/readiness": return json({ ready: true });
      case "/api/setup/language": return json({ ok: true }, 200, { "Set-Cookie": "ye-setup-language=en; Path=/" });
      case "/api/setup/app-picks": return json({ groups: [], exists: false, apps: [], confirmed: false });
      case "/api/setup/run": return undefined;
      case "/api/setup/owner-name": return json({ lastName: box.lastName });
      case "/api/tls/youeye-names/readiness": return box.service === "offline" ? json({ reachable: false }) : json({ reachable: true, service: { managedZone: "names.test", capabilities: box.capabilities },
        readiness: { installation: { canProceedNow: box.service === "ready", state: box.service, reasonCodes: [] } } });
      case "/api/tls/youeye-names/disclosure": return box.noticeFails ? json({ error: "The notice did not load." }, 502) : json({ terms: { version: "1", summary: "Notice", certificateTransparencyRequired: true },
        privacy: { version: "1", accountRequired: false, certificateTransparencyPublic: true, rotatingAbuseIdentifiers: { individualIpHours: 1, subnetDays: 1 } } });
      case "/api/tls/youeye-names/preview": {
        const names = box.names[Math.min(box.previews, box.names.length - 1)];
        box.previews += 1;
        return json({ verificationMode: "verified_setup",
          previews: names.map((name) => ({ name, fqdn: `${name}.names.test`, wildcardFqdn: `*.${name}.names.test`, available: true })) });
      }
      case "/api/tls/youeye-names/reuse": return json({ reuse: false, name: null, fqdn: null, lease: box.lease ? status() : null, starting: box.starting, startError: box.startError });
      case "/api/tls/youeye-names/release": box.releases += 1; box.lease = null; return json({ ok: true });
      case "/api/tls/domain/reuse": return json({ reuse: false });
      case "/api/tls/youeye-names/enrollment": {
        const challenge = { purpose: "verified_setup", serviceOrigin: NAMES, enrollmentUrl: `${NAMES}/enroll/setup?admission=${body.sessionId}`,
          embeddedEnrollmentUrl: `${NAMES}/enroll/embedded?admission=${body.sessionId}`, context: CONTEXT, cdata: "fixture", publicKey: KEY,
          installFingerprint: KEY, expiresAt: new Date(Date.now() + box.checkLasts).toISOString(), name: body.name, currentIp: "192.0.2.10",
          parentOrigin: req.headers.origin, sessionId: body.sessionId };
        challenges.set(body.sessionId, challenge);
        return json({ ok: true, challenge });
      }
      case "/api/setup/names/status": return json(status());
      case "/api/setup/names/start": {
        box.starts.push(body);
        const answer = (reply = status(), code = 200) => { if (!res.writableEnded) json(reply, code); };
        return box.onStart ? box.onStart(answer) : answer();
      }
      default:
    }
    if (path.startsWith("/api/")) return json({ error: "not in this stand-in" }, 404);
    if (path.startsWith("/settings/fonts/")) { res.writeHead(404); return res.end(); }
    if (path.startsWith("/onboarding-fonts/")) { res.setHeader("Content-Type", "font/woff2"); return res.end(await readFile(join(panel, "public", path))); }
    if (path.startsWith("/mytitle/fonts/")) return res.end(await readFile(join(root, "ui/public", path)));
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.end(`<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">
      <link rel="stylesheet" href="/app.css"></head><body><div id="root"></div>${path === "/setup" ? '<script src="/app.js"></script>' : path}</body></html>`);
  });
  // The browser first: when there is none, the server is not left listening and the run ends.
  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const errors = [];
  const openPage = async ({ held = [], failing = [], width = 390, height = 780, locale = "", dark = false } = {}) => {
    const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" });
    page.on("pageerror", (error) => errors.push(error.message));
    await page.context().route(`${NAMES}/**`, (route) => {
      if (box.check === "loads never" && route.request().url().includes("/embedded")) return undefined;
      const challenge = challenges.get(new URL(route.request().url()).searchParams.get("admission"));
      return route.fulfill({ contentType: "text/html", body: CHECK_PAGE(challenge, box.check !== "passes") });
    });
    for (const path of held) await page.route(`**${path}`, () => {});
    for (const path of failing) await page.route(`**${path}`, (route) => route.fulfill({ status: 503, json: { error: "fixture" } }));
    await page.goto(`http://127.0.0.1:${server.address().port}/setup?${new URLSearchParams({ ...(locale && { locale }), ...(dark && { dark: "" }) })}`);
    return page;
  };
  /** From the first screen to the address step, with its address there. */
  const toAddress = async (page) => {
    await page.getByRole("button", { name: "Set up YouEye" }).click();
    await page.getByText(/\.names\.test$/).first().waitFor();
  };
  /** On to the robot check, which passes by itself. */
  const claim = async (page) => {
    await toAddress(page);
    await page.getByRole("button", { name: "Get this address" }).click();
  };
  try {
    await run({ box, open: openPage, toAddress, claim, browser });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
  }
}

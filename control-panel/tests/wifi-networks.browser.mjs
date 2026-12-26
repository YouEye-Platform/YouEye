// Settings' Join Wi-Fi sheet in a real browser, with the page's own CSS: the networks show and refresh by themselves
// under a choice that stays, and what is typed is left alone.
// YOUEYE_BROWSER_TEST=1 node --import tsx --test tests/wifi-networks.browser.mjs
// Requires the lockfile-pinned Playwright browser. This is not installed acceptance.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { sourceAlias } from "./helpers/source-alias.mjs";

const options = { skip: process.env.YOUEYE_BROWSER_TEST !== "1", timeout: 90_000 };
const root = resolve(import.meta.dirname, "../..");
const panel = join(root, "control-panel");
/** A folder for pictures of the screen, to look at: YOUEYE_SCREENSHOTS=<folder>. */
const pictures = process.env.YOUEYE_SCREENSHOTS;

const HARBOUR = { ssid: "Harbour", security: "WPA2/WPA3", signal: -48 };
const ORCHARD = { ssid: "Orchard House", security: "WPA2", signal: -66 };
const LANTERN = { ssid: "Lantern", security: "WPA3", signal: -80 };
const MANY = Array.from({ length: 12 }, (_, index) => ({ ssid: `Flat ${index + 1}`, security: "WPA2", signal: -70 - index }));
const STATUS = { schema: "youeye.network-status.v1", phase: "ready", adapter: "enp1s0", kind: "ethernet", ipv4_mode: "dhcp", ipv4_address: "192.0.2.10",
  wifi_supported: true, can_configure_locally: true, saved_ipv4: { mode: "dhcp" }, now: "2026-12-13T12:00:00Z" };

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
        import en from "./messages/en.json";
        import ru from "./messages/ru.json";
        import { HostNetworkCard } from "./src/components/settings-shell/host-network-card";
        const locale = location.search.includes("ru") ? "ru" : "en";
        createRoot(document.getElementById("root")).render(
          <NextIntlClientProvider locale={locale} messages={{ en, ru }[locale]} timeZone="UTC">
            <main className="settings-workspace mx-auto max-w-2xl p-4"><HostNetworkCard isAdmin /></main>
          </NextIntlClientProvider>);` },
      bundle: true, platform: "browser", format: "iife", write: false, jsx: "automatic", nodePaths: [join(panel, "node_modules")],
      define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" }, logLevel: "error",
      plugins: [sourceAlias(() => join(panel, "src"))],
    }),
    readFile(cssFile, "utf8").then((text) => postcss([require("@tailwindcss/postcss")({ base: panel })]).process(text, { from: cssFile })),
  ]);
  return { script: script.outputFiles[0].text, css: css.css };
}

/** The card on a page of its own; `box` is the networks in range and what the page asked for. */
async function withCard(run) {
  const { script, css } = await (built ??= bundled());
  const { chromium } = createRequire(import.meta.url)(join(root, "node_modules/.pnpm/playwright@1.59.1/node_modules/playwright"));
  const box = { air: { state: "ready", networks: [HARBOUR, ORCHARD, LANTERN] }, scans: 0, joins: [], refusal: null };
  const server = createServer(async (req, res) => {
    const { pathname: path, searchParams } = new URL(req.url, "http://localhost");
    const json = (body, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (path === "/app.js") { res.setHeader("Content-Type", "text/javascript"); return res.end(script); }
    if (path === "/app.css") { res.setHeader("Content-Type", "text/css"); return res.end(css); }
    if (path === "/settings/api/auth/csrf") return json({ csrfToken: "fixture" });
    if (path === "/settings/api/appliance/network/scan") { box.scans += 1; return json(box.air); }
    if (path === "/settings/api/appliance/network") {
      if (req.method !== "PUT") return json(STATUS);
      box.joins.push(JSON.parse(Buffer.concat(chunks).toString()).wifi);
      return box.refusal ? json(box.refusal, 409) : json({}, 202);
    }
    if (path.startsWith("/settings/fonts/")) { res.writeHead(404); return res.end(); }
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><html lang="en" class="${searchParams.has("dark") ? "dark" : ""}"><head><meta name="viewport" content="width=device-width, initial-scale=1">
      <link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script src="/app.js"></script></body></html>`);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  const errors = [];
  const open = async (query = "", viewport = { width: 390, height: 844 }) => {
    const page = await browser.newPage({ viewport });
    page.on("pageerror", (error) => errors.push(error.message));
    await page.clock.install();
    await page.goto(`http://127.0.0.1:${server.address().port}/${query}`);
    await page.locator("[aria-haspopup=dialog]").first().click();
    return page;
  };
  try {
    await run({ box, open });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.close();
  }
}

const until = async (what, check) => {
  for (let tries = 0; tries < 100; tries += 1) { if (await check()) return; await new Promise((done) => setTimeout(done, 50)); }
  assert.fail(`never: ${what}`);
};
const rows = (page) => page.locator("[role=radiogroup] label").allInnerTexts().then((all) => all.map((text) => text.replace(/\s+/g, " ").trim()));
/** A minute goes by, and what it started reaches the server. */
async function aMinute(page) {
  await page.clock.fastForward(60_000);
  await new Promise((done) => setTimeout(done, 200));
}
/** Time goes by until the page has asked once more. */
async function nextScan(page, box) {
  const before = box.scans;
  await page.clock.runFor(10_100);
  await until("another scan", () => box.scans > before);
}

test("networks show by themselves, and the choice stays when the list changes", options, () => withCard(async ({ box, open }) => {
  const page = await open();
  await page.getByText("Harbour").waitFor();
  assert.deepEqual(await rows(page), ["Harbour WPA2/WPA3, strong", "Orchard House WPA2, good", "Lantern WPA3, weak", "Hidden network"]);
  assert.equal(await page.locator("[role=dialog] button").count(), 3, "close, Cancel and Join Wi-Fi");
  assert.equal(await page.locator("input[type=password]").count(), 0);
  assert.ok(await page.getByRole("button", { name: "Join Wi-Fi", exact: true }).last().isDisabled());

  await page.getByText("Orchard House").click();
  const checked = () => page.locator("input[type=radio]:checked").getAttribute("value");
  assert.equal(await checked(), "WPA2 Orchard House");
  box.air = { state: "ready", networks: [{ ssid: "New", security: "WPA2", signal: -30 }, LANTERN, HARBOUR] };
  await nextScan(page, box);
  await page.getByText("New", { exact: true }).waitFor();
  assert.deepEqual(await rows(page), ["Harbour WPA2/WPA3, strong", "Orchard House WPA2, good", "Lantern WPA3, weak", "New WPA2, strong", "Hidden network"]);
  assert.equal(await checked(), "WPA2 Orchard House");
  // The arrow keys go on from the choice.
  assert.equal(await page.evaluate(() => document.activeElement.value), "WPA2 Orchard House");
  await page.keyboard.press("ArrowDown");
  assert.equal(await checked(), "WPA3 Lantern");
}));

test("nothing is looked for or lost while a password is typed", options, () => withCard(async ({ box, open }) => {
  const page = await open();
  await page.getByText("Orchard House").click();
  await until("the first scan", () => box.scans === 1);
  const password = page.locator("input[type=password]");
  await password.click();
  for (const letter of "fixture-only") {
    await page.keyboard.type(letter);
    await page.clock.runFor(11_000);
  }
  assert.equal(box.scans, 1);
  assert.equal(await password.inputValue(), "fixture-only");

  box.refusal = { code: "pending", error: "refused" };
  await page.keyboard.press("Enter");
  await page.getByRole("alert").waitFor();
  assert.deepEqual(box.joins, [{ ssid: "Orchard House", security: "WPA2", password: "fixture-only" }]);
  assert.equal(await password.inputValue(), "");
  assert.equal(await page.locator("input[type=radio]:checked").getAttribute("value"), "WPA2 Orchard House");

  box.refusal = null;
  await password.fill("another-fixture");
  await page.keyboard.press("Enter");
  await page.locator("[role=dialog]").waitFor({ state: "detached" });
  const scans = box.scans;
  await aMinute(page);
  assert.equal(box.scans, scans, "the closed sheet looks for nothing");
}));

test("a hidden network, and a list that stops after five minutes until a click", options, () => withCard(async ({ box, open }) => {
  box.air = { state: "no-networks" };
  const page = await open();
  await page.getByText("No Wi-Fi networks found yet. Still looking…").waitFor();
  await page.clock.fastForward(5 * 60_000 + 10_000);
  await page.getByText("No Wi-Fi networks found.", { exact: true }).waitFor();
  const scans = box.scans;
  await aMinute(page);
  assert.equal(box.scans, scans);
  box.air = { state: "ready", networks: [HARBOUR] };
  await page.getByRole("heading", { name: "Join Wi-Fi" }).click();
  await page.getByText("Harbour").waitFor();

  await page.getByText("Hidden network").click();
  await page.locator("input[required]:not([type=password])").fill("Attic");
  await page.locator("input[type=password]").fill("fixture-only");
  await page.keyboard.press("Enter");
  await until("the join", () => box.joins.length === 1);
  assert.deepEqual(box.joins, [{ ssid: "Attic", security: "", password: "fixture-only" }]);
}));

test("the sheet fits a phone and a computer", options, () => withCard(async ({ box, open }) => {
  box.air = { state: "ready", networks: [HARBOUR, { ...ORCHARD, ssid: "A name that is as long as names get" }, LANTERN, ...MANY] };
  for (const [name, query, viewport] of [["phone", "", { width: 390, height: 844 }], ["phone-small", "", { width: 320, height: 568 }],
    ["phone-dark-ru", "?dark&ru", { width: 390, height: 844 }], ["desktop", "", { width: 1280, height: 900 }], ["desktop-dark", "?dark", { width: 1280, height: 900 }]]) {
    const page = await open(query, viewport);
    await page.getByText("Lantern").click();
    const list = page.locator("[role=radiogroup]");
    const size = await list.evaluate((node) => ({ wide: node.scrollWidth - node.clientWidth, more: node.scrollHeight > node.clientHeight, height: node.clientHeight }));
    assert.equal(size.wide, 0, name);
    assert.ok(size.more && size.height >= 200, `${name}: ${JSON.stringify(size)}`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, name);
    if (pictures) {
      await mkdir(pictures, { recursive: true });
      await page.screenshot({ path: join(pictures, `settings-wifi-${name}.png`) });
    }
    await page.close();
  }
}));

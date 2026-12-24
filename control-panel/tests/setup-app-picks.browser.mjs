// The apps picked during setup in a real browser, with the page's own CSS: a ticked app's household folders open below
// it without moving what is on the screen, and starting a restore forgets the picks.
// YOUEYE_BROWSER_TEST=1 node --import tsx --test tests/setup-app-picks.browser.mjs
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

const names = (en, ru) => ({ en, ru, es: en, de: en, fr: en });
const photos = { internet: true, view: { whole: [], folders: [{ kind: "photos", access: "write", space: "personal", private: true, names: names("Photos", "Фотографии") }] } };
const media = { internet: false, view: { whole: [], folders: [
  { kind: "movies", access: "read", space: "media", names: names("Movies", "Фильмы") },
  { kind: "tv", access: "read", space: "media", names: names("TV shows", "Сериалы") }] } };
const GROUPS = [
  { id: "photos", apps: [{ id: "immich", name: "Immich", icon: null, folders: photos }] },
  { id: "watch", apps: [{ id: "jellyfin", name: "Jellyfin", icon: null, folders: media }, { id: "navidrome", name: "Navidrome", icon: null },
    { id: "audiobookshelf", name: "Audiobookshelf", icon: null }, { id: "kavita", name: "Kavita", icon: null }] },
  { id: "files", apps: [{ id: "nextcloud", name: "Nextcloud", icon: null }, { id: "stirling-pdf", name: "Stirling PDF", icon: null }] },
  { id: "privacy", apps: [{ id: "vaultwarden", name: "Vaultwarden", icon: null }, { id: "searxng", name: "SearXNG", icon: null }] },
];

let built;
async function bundled() {
  const require = createRequire(join(panel, "package.json"));
  const { build } = require("esbuild");
  const postcss = createRequire(require.resolve("@tailwindcss/postcss"))("postcss");
  const cssFile = join(panel, "src/app/globals.css");
  const [script, css] = await Promise.all([
    build({
      stdin: { resolveDir: panel, loader: "tsx", contents: `
        import React, { useState } from "react";
        import { createRoot } from "react-dom/client";
        import { NextIntlClientProvider } from "next-intl";
        import en from "./messages/en.json";
        import ru from "./messages/ru.json";
        import SetupAppPicker from "./src/components/setup/SetupAppPicker";
        import { FirstRunFrame } from "./src/components/first-run/first-run";
        import SetupRestore from "./src/components/setup/SetupRestore";
        import { useSetupAppPicks } from "./src/components/setup/use-setup-app-picks";
        const locale = location.search.includes("ru") ? "ru" : "en";
        // The two steps of the set-up page that share the picks, wired as the page wires them.
        function Steps() {
          const [step, setStep] = useState("home");
          const picks = useSetupAppPicks(step === "home");
          return <main className="onboarding-shell first-run-page"><FirstRunFrame journey={["address", "title"]} current="address">
            <button onClick={() => setStep("home")}>To setup</button> <button onClick={() => setStep("restore")}>To restore</button>
            {step === "home"
              ? <SetupAppPicker list={picks.list} picks={picks.picks} onToggle={picks.toggle} />
              : <SetupRestore onStart={picks.forget} onComplete={() => {}} onBack={() => setStep("home")} />}
          </FirstRunFrame></main>;
        }
        createRoot(document.getElementById("root")).render(
          <NextIntlClientProvider locale={locale} messages={{ en, ru }[locale]} timeZone="UTC"><Steps /></NextIntlClientProvider>);` },
      bundle: true, platform: "browser", format: "iife", write: false, jsx: "automatic", nodePaths: [join(panel, "node_modules")],
      define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" }, logLevel: "error",
      plugins: [sourceAlias(() => join(panel, "src"))],
    }),
    readFile(cssFile, "utf8").then((text) => postcss([require("@tailwindcss/postcss")({ base: panel })]).process(text, { from: cssFile })),
  ]);
  return { script: script.outputFiles[0].text, css: css.css };
}

/** The steps on a page of their own; `box` is the kept picks and what the page asked for. */
async function withSetup(run) {
  const { script, css } = await (built ??= bundled());
  const { chromium } = createRequire(import.meta.url)(join(root, "node_modules/.pnpm/playwright@1.59.1/node_modules/playwright"));
  const box = { picks: null, puts: [], restores: 0, held: null, saveHeld: null };
  const server = createServer(async (req, res) => {
    const { pathname: path, searchParams } = new URL(req.url, "http://localhost");
    const json = (body, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    if (path === "/app.js") { res.setHeader("Content-Type", "text/javascript"); return res.end(script); }
    if (path === "/app.css") { res.setHeader("Content-Type", "text/css"); return res.end(css); }
    if (path === "/api/auth/csrf") return json({ csrfToken: "fixture" });
    if (path === "/api/setup/app-picks") {
      const answer = () => ({ exists: box.picks !== null, apps: box.picks ?? [], confirmed: false, outcomes: [] });
      if (req.method === "PUT") {
        box.picks = body.apps;
        box.puts.push(body.apps);
        const kept = answer();
        await box.saveHeld;
        return json(kept);
      }
      const kept = { groups: GROUPS, ...answer() };
      await box.held;
      return json(kept);
    }
    if (path === "/api/setup/restore") {
      if (req.method === "POST") {
        box.restores += 1;
        box.picks = null; // As the box does (tests/setup-restore-route.spec.ts).
        res.setHeader("Content-Type", "text/event-stream");
        return res.end('data: {"error":"fixture"}\n\n');
      }
      if (searchParams.has("operationId")) return json({ error: "not found" }, 404);
      return json({ recoveryPoints: [{ backupId: "backup-20261201T120000Z-1234abcd", createdAt: "2026-12-01T12:00:00Z", apps: [], mediaId: "drive", driveName: "Drive" }], unreadableDrives: [] });
    }
    if (path.startsWith("/settings/fonts/")) { res.writeHead(404); return res.end(); }
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><html lang="en" class="${searchParams.has("dark") ? "dark" : ""}"><head><meta name="viewport" content="width=device-width, initial-scale=1">
      <link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script src="/app.js"></script></body></html>`);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  const errors = [];
  const open = async (query = "", viewport = { width: 390, height: 700 }) => {
    const page = await browser.newPage({ viewport });
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}/${query}`);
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
  for (let tries = 0; tries < 100; tries += 1) { if (check()) return; await new Promise((done) => setTimeout(done, 50)); }
  assert.fail(`never: ${what}`);
};

test("a ticked app says which folders it will see, and what is on the screen stays where it is", options, () => withSetup(async ({ open }) => {
  const page = await open();
  const jellyfin = page.locator("#setup-app-jellyfin");
  await jellyfin.waitFor();
  // Scrolled so the app is near the top, with rows above and below it on the screen.
  await page.evaluate(() => scrollTo(0, document.getElementById("setup-app-jellyfin").getBoundingClientRect().top - 200));
  const at = () => page.evaluate(() => ({ scroll: scrollY, row: document.querySelector("label[for=setup-app-jellyfin]").getBoundingClientRect().top,
    above: document.querySelector("label[for=setup-app-immich]").getBoundingClientRect().top }));
  const before = await at();
  assert.ok(before.scroll > 0);
  assert.equal(await jellyfin.getAttribute("aria-describedby"), null);

  await page.locator("label[for=setup-app-jellyfin]").click();
  const lines = page.locator("#setup-app-jellyfin-folders");
  await lines.waitFor();
  assert.equal(await lines.innerText(), "Jellyfin will see Movies and TV shows (can't change them)");
  assert.equal(await jellyfin.getAttribute("aria-describedby"), "setup-app-jellyfin-folders");
  assert.deepEqual(await at(), before);
  // Its lines start where its words do, inside the row's width.
  const edges = await page.evaluate(() => ({ words: document.querySelector("label[for=setup-app-jellyfin] .setup-app-text").getBoundingClientRect().left,
    lines: document.querySelector("#setup-app-jellyfin-folders li").getBoundingClientRect().left, wide: document.documentElement.scrollWidth - innerWidth }));
  assert.ok(Math.abs(edges.words - edges.lines) < 1, JSON.stringify(edges));
  assert.equal(edges.wide, 0);

  await page.locator("label[for=setup-app-jellyfin]").click();
  await lines.waitFor({ state: "detached" });
  assert.deepEqual(await at(), before);

  if (pictures) {
    await mkdir(pictures, { recursive: true });
    for (const [name, query, viewport] of [["phone-light", "", { width: 390, height: 900 }], ["phone-dark-ru", "?dark&ru", { width: 390, height: 900 }],
      ["desktop-light", "", { width: 1280, height: 900 }], ["desktop-dark", "?dark", { width: 1280, height: 900 }]]) {
      const shot = await open(query, viewport);
      await shot.locator("label[for=setup-app-immich]").click();
      await shot.locator("label[for=setup-app-jellyfin]").click();
      await shot.locator("label[for=setup-app-navidrome]").click();
      await shot.screenshot({ path: join(pictures, `${name}.png`) });
      await shot.close();
    }
  }
}));

test("starting a restore forgets the ticked apps; going there and back alone does not", options, () => withSetup(async ({ box, open }) => {
  const page = await open();
  const ticked = () => page.locator(".setup-app-row input:checked").count();
  await page.locator("label[for=setup-app-immich]").click();
  await until("the picks are kept", () => box.picks?.length === 1);
  await page.getByRole("button", { name: "To restore" }).click();
  await page.getByRole("button", { name: "To setup" }).click();
  await page.locator("#setup-app-immich").waitFor();
  assert.equal(await ticked(), 1);

  // Ticked just before the restore: its save is still due, and must not come after it.
  await page.locator("label[for=setup-app-vaultwarden]").click();
  await page.getByRole("button", { name: "To restore" }).click();
  await page.locator("input[type=password]").first().fill("fixture-recovery-key");
  await page.locator(".first-run-actions button").filter({ hasText: /restore/i }).click();
  await until("the restore is started", () => box.restores === 1);
  const puts = box.puts.length;
  await page.waitForTimeout(1_500);
  assert.equal(box.puts.length, puts);
  assert.equal(box.picks, null);

  await page.getByRole("button", { name: "To setup" }).click();
  await page.locator("#setup-app-immich").waitFor();
  assert.equal(await ticked(), 0);
  // And picking goes on as before.
  await page.locator("label[for=setup-app-kavita]").click();
  await until("the new pick is kept", () => box.picks?.join() === "kavita");
}));

test("a list still being read when the restore starts brings no old picks back", options, () => withSetup(async ({ box, open }) => {
  box.picks = ["immich"];
  let answer;
  box.held = new Promise((done) => { answer = done; });
  const page = await open();
  await page.getByRole("button", { name: "To restore" }).click();
  await page.locator("input[type=password]").first().fill("fixture-recovery-key");
  await page.locator(".first-run-actions button").filter({ hasText: /restore/i }).click();
  await until("the restore is started", () => box.restores === 1);
  answer();
  await page.waitForTimeout(300);
  await page.getByRole("button", { name: "To setup" }).click();
  await page.locator("#setup-app-immich").waitFor();
  assert.equal(await page.locator(".setup-app-row input:checked").count(), 0);
}));

test("a save on its way when the restore starts changes nothing once it is answered", options, () => withSetup(async ({ box, open }) => {
  let answer;
  box.saveHeld = new Promise((done) => { answer = done; });
  const page = await open();
  await page.locator("label[for=setup-app-immich]").click();
  await until("the save is on its way", () => box.puts.length === 1);
  await page.getByRole("button", { name: "To restore" }).click();
  await page.locator("input[type=password]").first().fill("fixture-recovery-key");
  await page.locator(".first-run-actions button").filter({ hasText: /restore/i }).click();
  await until("the restore is started", () => box.restores === 1);
  answer();
  await page.waitForTimeout(1_500);
  assert.equal(box.puts.length, 1);
  await page.getByRole("button", { name: "To setup" }).click();
  await page.locator("#setup-app-immich").waitFor();
  assert.equal(await page.locator(".setup-app-row input:checked").count(), 0);
}));

// The apps picked during setup in a real browser, with the page's own CSS: a ticked app's household folders open below
// it without moving what is on the screen, only the list scrolls between the progress and Continue (the page as a whole
// where the window is too low or the text too large for that), and starting a restore forgets the picks.
// YOUEYE_BROWSER_TEST=1 node --import tsx --test tests/setup-app-picks.browser.mjs
// Requires the lockfile-pinned Playwright browser. This is not installed acceptance.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { reactCompiler } from "./helpers/react-compiler.mjs";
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
        import { FirstRunFrame, stepMotion } from "./src/components/first-run/first-run";
        import SetupProvisioning from "./src/components/setup/SetupProvisioning";
        import SetupSecureConnection from "./src/components/setup/SetupSecureConnection";
        import { pickedApps } from "./src/lib/setup/app-picks-view";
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
        // The step the list belongs to, in the state the test sets.
        function Provisioning() {
          const [state, setState] = useState({ steps: [{ id: "a", label: "Preparing", status: "done" }, { id: "b", label: "Securing your address", status: "running" }], isComplete: false, error: "" });
          window.setProvisioning = (next) => setState((now) => ({ ...now, ...next }));
          const picks = useSetupAppPicks(true);
          const [before, setBefore] = useState(location.search.includes("before"));
          return <main className="onboarding-shell first-run-page"><FirstRunFrame journey={["address", "title"]} current="address"><div className={stepMotion(null)}>
            {before ? <button onClick={() => setBefore(false)}>To setup</button> : <SetupProvisioning {...state} onRetry={() => {}} onComplete={() => {}} onContinue={() => { window.continued = true; }}
              picker={<SetupAppPicker list={picks.list} picks={picks.picks} onToggle={picks.toggle} />}
              picked={picks.list.state === "ready" ? pickedApps(picks.list, picks.picks) : undefined} />}
          </div></FirstRunFrame>{location.search.includes("secure") && <SetupSecureConnection />}</main>;
        }
        createRoot(document.getElementById("root")).render(
          <NextIntlClientProvider locale={locale} messages={{ en, ru }[locale]} timeZone="UTC">{location.search.includes("provisioning") ? <Provisioning /> : <Steps />}</NextIntlClientProvider>);` },
      bundle: true, platform: "browser", format: "iife", write: false, jsx: "automatic", nodePaths: [join(panel, "node_modules")],
      define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" }, logLevel: "error",
      plugins: [sourceAlias(() => join(panel, "src")), reactCompiler()],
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

describe("apps picked during setup", { concurrency: 3 }, () => {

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
  const ticked = () => page.locator(".setup-app input:checked").count();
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
  assert.equal(await page.locator(".setup-app input:checked").count(), 0);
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
  assert.equal(await page.locator(".setup-app input:checked").count(), 0);
}));

/** Where the bars, the list and the button are, and what is painted in the middle of both bars. */
const layout = (page) => page.evaluate(() => {
  const box = (query) => { const { top, bottom, left, right } = document.querySelector(query).getBoundingClientRect(); return { top, bottom, left, right }; };
  const button = document.querySelector(".first-run-actions .first-run-primary");
  const area = document.querySelector(".setup-scroll");
  return { fit: document.querySelector(".setup-screen").dataset.fit, page: scrollY, pageEnd: document.documentElement.scrollHeight - innerHeight,
    wide: document.documentElement.scrollWidth - innerWidth, list: area.scrollTop, listEnd: area.scrollHeight - area.clientHeight, listWide: area.scrollWidth - area.clientWidth,
    card: box(".first-run-card"), progress: box(".setup-progress"), area: box(".setup-scroll"), actions: box(".first-run-actions"), button: box(".first-run-actions .first-run-primary"),
    off: button.disabled, reason: document.getElementById(button.getAttribute("aria-describedby"))?.innerText ?? null, words: button.innerText,
    shown: [box(".setup-progress"), box(".first-run-actions")].map((bar) => Boolean(document.elementFromPoint((bar.left + bar.right) / 2, (bar.top + bar.bottom) / 2)?.closest(".setup-progress, .first-run-actions"))) };
});
/** Every text at twice its size, as a browser set to large text shows it (the page's sizes are in px). */
const twiceTheText = (page) => page.evaluate(() => {
  const sizes = [...document.querySelectorAll("body *")].map((element) => [element, getComputedStyle(element)]).map(([element, style]) => [element, parseFloat(style.fontSize) * 2, style.lineHeight.endsWith("px") ? parseFloat(style.lineHeight) * 2 : null]);
  for (const [element, size, line] of sizes) { element.style.fontSize = `${size}px`; if (line) element.style.lineHeight = `${line}px`; }
});
const fitIs = (page, fit) => page.locator(`.setup-screen[data-fit="${fit}"]`).waitFor();
const shoot = async (page, name) => { if (pictures) { await mkdir(pictures, { recursive: true }); await page.screenshot({ path: join(pictures, `${name}.png`) }); } };
const FAILURE = { steps: [{ id: "a", label: "Preparing", status: "done" }, { id: "b", label: "Securing your address", status: "error", message: "fixture" }],
  error: "YouEye Names could not be reached. Check the internet connection, then press Try again." };

/** Every checkbox by keyboard, down and back up: its whole card between the bars (or in the window). */
async function byKeyboard(page) {
  const boxes = page.locator(".setup-app input");
  const count = await boxes.count();
  const seen = async (index) => {
    const card = await page.evaluate(() => {
      const { top, bottom } = document.activeElement.closest(".setup-app").getBoundingClientRect();
      const whole = document.querySelector(".setup-screen").dataset.fit === "page";
      const area = document.querySelector(".setup-scroll").getBoundingClientRect();
      const room = whole ? { top: 0, bottom: innerHeight } : area;
      return { id: document.activeElement.id, above: top - room.top, below: room.bottom - bottom, taller: bottom - top > room.bottom - room.top - 4 };
    });
    assert.equal(card.id, await boxes.nth(index).getAttribute("id"));
    // A card with large text can be taller than the list's room: then it fills it.
    assert.ok(card.taller ? card.above <= 2 && card.below <= 2 : card.above >= 2 && card.below >= 2, JSON.stringify(card));
  };
  await boxes.first().focus();
  for (let index = 0; index < count; index += 1) {
    if (index) await page.keyboard.press("Tab");
    await seen(index);
    await page.keyboard.press("Space");
    // A pick can make the bars higher: two frames for the page to settle, as nobody types between them.
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  }
  for (let index = count - 2; index >= 0; index -= 1) {
    await page.keyboard.press("Shift+Tab");
    await seen(index);
  }
  assert.equal(await page.locator(".setup-app input:checked").count(), count);
}

for (const [width, height] of [[360, 640], [390, 844], [768, 1024], [1280, 800]]) {
  test(`${width}x${height}: only the list scrolls; the progress and Continue stay in the window`, options, () => withSetup(async ({ open }) => {
    const page = await open("?provisioning", { width, height });
    await page.locator("#setup-app-searxng").waitFor();
    const states = async (name) => {
      const { listEnd } = await layout(page);
      for (const [where, y] of [["start", 0], ["end", listEnd]]) {
        await page.evaluate((top) => document.querySelector(".setup-scroll").scrollTo(0, top), y);
        const state = await layout(page);
        const said = `${name}, ${where}: ${JSON.stringify(state)}`;
        assert.equal(state.fit, "window", said);
        assert.ok(state.pageEnd <= 0 && state.page === 0, said);
        assert.ok(state.progress.top >= 0 && state.progress.bottom <= state.area.top + 0.5 && state.area.bottom <= state.actions.top + 0.5, said);
        assert.ok(state.button.top >= 0 && state.actions.bottom <= height + 0.5, said);
        assert.ok(state.area.bottom - state.area.top >= 200, said);
        assert.deepEqual(state.shown, [true, true], said);
        assert.deepEqual([state.wide, state.listWide], [0, 0], said);
        // To the card's sides, not past them; on a phone, to the window's.
        const sides = width < 640 ? { left: 0, right: width } : state.card;
        for (const part of [state.progress, state.area, state.actions]) assert.ok(Math.abs(part.left - sides.left) <= 1 && Math.abs(part.right - sides.right) <= 1, said);
        await shoot(page, `provisioning-${width}-${name}-${where}`);
      }
      return listEnd;
    };
    const listEnd = await states("setting up");
    if (height < 900) assert.ok(listEnd > 0, "the list scrolls");
    // The details open below the apps: the list gets longer, the page doesn't.
    const details = page.locator(".setup-scroll details > summary").last();
    await details.click();
    assert.ok(await states("details open") > listEnd);
    await details.click();
    const start = await layout(page);
    assert.deepEqual([start.off, start.words, start.reason], [true, "Continue", "You can continue when your server is ready."]);

    // One column on a phone, two from 640 px; a tap at the card's edge, or on the folder lines, ticks it.
    const columns = await page.evaluate(() => new Set([...document.querySelectorAll(".setup-app")].map((card) => Math.round(card.getBoundingClientRect().left))).size);
    assert.equal(columns, width < 640 ? 1 : 2);
    const card = page.locator(".setup-app").filter({ has: page.locator("#setup-app-jellyfin") });
    await card.click({ position: { x: 4, y: 4 } });
    await page.locator("#setup-app-jellyfin-folders").waitFor();
    assert.equal(await page.locator("#setup-app-jellyfin").isChecked(), true);
    const size = await card.boundingBox();
    await card.click({ position: { x: size.width - 6, y: size.height - 6 } });
    assert.equal(await page.locator("#setup-app-jellyfin").isChecked(), false);

    await byKeyboard(page);
    // The count and five icons for the eye; the names for a screen reader.
    assert.equal(await page.locator(".setup-picked-icons > *").count(), 5);
    assert.match(await page.locator(".setup-picked").innerText(), /9 apps picked\./);
    assert.match(await page.locator(".setup-picked .sr-only").innerText(), /^9 picked: Immich, Jellyfin/);
    await states("all picked");

    await page.evaluate((next) => window.setProvisioning(next), FAILURE);
    await page.getByRole("button", { name: "Try Again" }).waitFor();
    assert.equal(await page.getByRole("button", { name: "Continue" }).count(), 0);
    assert.match(await page.getByRole("alert").innerText(), /Securing your address\s+YouEye Names could not be reached/);
    await states("failed");
    await page.evaluate(() => window.setProvisioning({ error: "", isComplete: true, serverReady: true }));
    await page.getByText("Your server is ready.", { exact: true }).waitFor();
    const ready = await layout(page);
    assert.deepEqual([ready.off, ready.words, ready.reason], [false, "Continue", null]);
    await page.getByRole("button", { name: "Continue" }).click();
    assert.equal(await page.evaluate(() => window.continued), true);
  }));

  test(`${width}x${height}, text at 200 %: everything is reached, a failed step and Try again first`, options, () => withSetup(async ({ open }) => {
    const page = await open("?provisioning", { width, height });
    await page.locator("#setup-app-searxng").waitFor();
    await twiceTheText(page);
    // On the smallest phone the bars are too high for a list between them: the page scrolls as a whole.
    if (height < 700) await fitIs(page, "page");
    await page.waitForTimeout(200);
    const large = await layout(page);
    assert.equal(large.wide, 0, JSON.stringify(large));
    assert.ok(large.fit === "page" || large.area.bottom - large.area.top >= 200, JSON.stringify(large));
    await shoot(page, `provisioning-${width}-large-text`);
    await byKeyboard(page);
    await page.evaluate(() => { scrollTo(0, document.documentElement.scrollHeight); });
    const end = await layout(page);
    assert.ok(end.button.top >= 0 && end.actions.bottom <= height + 0.5, JSON.stringify(end));

    await page.evaluate((next) => window.setProvisioning(next), FAILURE);
    const again = page.getByRole("button", { name: "Try Again" });
    await again.waitFor();
    await page.waitForTimeout(200);
    const failed = await layout(page);
    // The error is at the top; Try again is in the window, or right below an error that fills it.
    assert.ok(failed.progress.top >= -0.5 && failed.progress.top < 200, JSON.stringify(failed));
    assert.ok(failed.button.bottom <= height || Math.abs(failed.actions.top - failed.progress.bottom) <= 1, JSON.stringify(failed));
    await shoot(page, `provisioning-${width}-large-text-failed`);
  }));
}

test("a phone on its side, and a page zoomed in: the page scrolls as a whole", options, () => withSetup(async ({ box, open }) => {
  for (const [width, height] of [[740, 320], [640, 400]]) {
    box.picks = null;
    const page = await open("?provisioning", { width, height });
    await page.locator("#setup-app-searxng").waitFor();
    await fitIs(page, "page");
    const start = await layout(page);
    assert.ok(start.pageEnd > 200 && start.listEnd === 0 && start.actions.top >= height, JSON.stringify(start));
    await byKeyboard(page);
    assert.ok((await layout(page)).progress.top < 0 || (await layout(page)).page < 100);
    // A step that fails while the person is down the list: the page goes up to it, with Try again below it.
    await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
    await page.evaluate((next) => window.setProvisioning(next), FAILURE);
    await page.getByRole("button", { name: "Try Again" }).waitFor();
    await page.waitForTimeout(100);
    const failed = await layout(page);
    assert.ok(failed.progress.top >= -0.5 && failed.button.bottom <= height, JSON.stringify(failed));
    await shoot(page, `provisioning-${width}-low`);
    // Turned upright, the bars are back in place.
    await page.setViewportSize({ width: 390, height: 844 });
    await fitIs(page, "window");
    await page.close();
  }
}));

test("coming from the step before, the layout settles at once and the list fills the room between the bars", options, () => withSetup(async ({ open }) => {
  for (const secure of ["", "&secure"]) {
    const page = await open(`?provisioning&before${secure}`, { width: 390, height: 844 });
    await page.evaluate(() => {
      window.fits = [];
      new MutationObserver(() => {
        const fit = document.querySelector(".setup-screen")?.dataset.fit;
        if (fit && fit !== window.fits.at(-1)) window.fits.push(fit);
      }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-fit"] });
    });
    await page.getByRole("button", { name: "To setup" }).click();
    await page.locator("#setup-app-searxng").waitFor();
    // Longer than the step's fade: nothing about the layout may still be on its way.
    await page.waitForTimeout(700);
    assert.deepEqual(await page.evaluate(() => window.fits), ["window"]);
    const { area, actions, progress } = await layout(page);
    assert.ok(area.bottom - area.top > 300 && Math.abs(area.top - progress.bottom) < 1 && Math.abs(actions.top - area.bottom) < 1, JSON.stringify({ area, actions, progress }));
    await page.close();
  }
}));

test("turning the phone keeps the person at the same apps", options, () => withSetup(async ({ open }) => {
  const page = await open("?provisioning", { width: 390, height: 844 });
  await page.locator("#setup-app-searxng").waitFor();
  const topmost = () => page.evaluate(() => {
    const top = Math.max(0, document.querySelector(".setup-scroll").getBoundingClientRect().top);
    return [...document.querySelectorAll(".setup-app input")].find((input) => input.getBoundingClientRect().bottom > top + 1).id;
  });
  await page.evaluate(() => { const area = document.querySelector(".setup-scroll"); area.scrollTop = area.scrollHeight; });
  const upright = await topmost();
  assert.notEqual(upright, "setup-app-immich");
  await page.setViewportSize({ width: 844, height: 390 });
  await fitIs(page, "page");
  // Where it was: in the upper half of what is seen of the list. How many apps stand above it there depends on the font.
  const stays = async () => {
    const seen = await page.evaluate((id) => {
      const area = document.querySelector(".setup-scroll").getBoundingClientRect();
      const card = document.getElementById(id).getBoundingClientRect();
      const top = Math.max(0, area.top);
      return { top, half: (top + Math.min(innerHeight, area.bottom)) / 2, card: { top: card.top, bottom: card.bottom } };
    }, upright);
    assert.ok(seen.card.bottom > seen.top + 1 && seen.card.top < seen.half, `${upright}: ${JSON.stringify(seen)}; topmost ${await topmost()}`);
  };
  await stays();
  await page.setViewportSize({ width: 390, height: 844 });
  await fitIs(page, "window");
  await stays();
}));

test("the secure-connection panel below: the list makes room for it, and gives way when it opens", options, () => withSetup(async ({ open }) => {
  for (const [width, height] of [[390, 844], [1280, 800]]) {
    const page = await open("?provisioning&secure", { width, height });
    await page.locator("#setup-app-searxng").waitFor();
    const panel = page.locator(".first-run-aside > button");
    const closed = await layout(page);
    const box = await panel.boundingBox();
    assert.ok(closed.fit === "window" && closed.pageEnd <= 0 && closed.wide === 0, JSON.stringify(closed));
    assert.ok(box.y >= closed.actions.bottom && box.y + box.height <= height, JSON.stringify({ box, closed }));
    await shoot(page, `provisioning-${width}-secure`);
    await panel.click();
    await fitIs(page, "page");
    await page.waitForTimeout(200);
    assert.equal((await layout(page)).fit, "page");
    await panel.click();
    await fitIs(page, "window");
    await page.close();
  }
}));

});

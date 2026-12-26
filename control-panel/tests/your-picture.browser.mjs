// A person's picture, picked from twelve side by side: the real first visit and the real Profile page with their CSS in
// a real browser, against a stand-in server that counts what it is sent.
// YOUEYE_BROWSER_TEST=1 node --import tsx --test tests/your-picture.browser.mjs
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { reactCompiler } from "./helpers/react-compiler.mjs";
import { sourceAlias } from "./helpers/source-alias.mjs";

const skip = process.env.YOUEYE_BROWSER_TEST !== "1";
const root = resolve(import.meta.dirname, "../..");
const panel = join(root, "control-panel");
const svg = (colour) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="${colour}"/></svg>`;
const PHOTO = "/api/v1/user/avatar/me?v=1";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

let browser, built;
const servers = [];
const errors = [];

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
        import { OnboardingClient } from "./src/components/onboarding/onboarding-client";
        import { ProfileClient } from "./src/components/settings-shell/profile-client";
        const wanted = new URLSearchParams(location.search);
        const locale = wanted.get("locale") || "en";
        document.documentElement.lang = locale;
        document.documentElement.classList.toggle("dark", wanted.has("dark"));
        createRoot(document.getElementById("root")).render(
          <NextIntlClientProvider locale={locale} messages={{ en, ru, es, de, fr }[locale]} timeZone="UTC">
            {location.pathname === "/onboarding" ? <OnboardingClient name="Anna" />
              : <div className="settings-workspace"><main style={{ maxWidth: 760, margin: "0 auto", padding: 16 }}><ProfileClient username="anna" name="Anna" email="" isAdmin={false} /></main></div>}
          </NextIntlClientProvider>);` },
      bundle: true, platform: "browser", format: "iife", write: false, outdir: "out", jsx: "automatic", nodePaths: [join(panel, "node_modules")],
      define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" }, logLevel: "error", loader: { ".woff2": "dataurl" },
      plugins: [{
        name: "next-parts",
        setup(plugin) {
          plugin.onResolve({ filter: /^(node:)?https?$/ }, () => ({ path: "empty", namespace: "stand-in" }));
          plugin.onResolve({ filter: /^next\/(navigation|image)$/ }, ({ path }) => ({ path, namespace: "stand-in" }));
          plugin.onLoad({ filter: /./, namespace: "stand-in" }, ({ path }) => ({ loader: "tsx", resolveDir: panel, contents: {
            empty: "export default {};",
            "next/navigation": "export const useRouter = () => ({}); export const usePathname = () => location.pathname; export const useSearchParams = () => new URLSearchParams();",
            "next/image": 'import React from "react"; export default ({ unoptimized, ...props }) => <img {...props} />;',
          }[path] }));
        },
      }, sourceAlias(() => join(panel, "src")), reactCompiler()],
    }),
    readFile(cssFile, "utf8").then((text) => postcss([require("@tailwindcss/postcss")({ base: panel })]).process(text, { from: cssFile })),
  ]);
  const part = (kind) => script.outputFiles.find((file) => file.path.endsWith(kind))?.text ?? "";
  return { script: part(".js"), css: css.css + part(".css") };
}

/** A stand-in server of its own for each page: `box` says what it has and answers, and lists what it was sent. */
async function serve(box) {
  const server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url, "http://localhost");
    const json = (body, code = 200) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
    const image = (body, type = "image/svg+xml") => { res.setHeader("Content-Type", type); res.end(body); };
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    if (pathname === "/app.js") { res.setHeader("Content-Type", "text/javascript"); return res.end(built.script); }
    if (pathname === "/app.css") { res.setHeader("Content-Type", "text/css"); return res.end(built.css); }
    if (pathname.startsWith("/settings/api/branding/profile-avatar-art/")) return image(await readFile(join(panel, "public/profile-avatar-art", `${pathname.split("/").pop()}.png`)), "image/png");
    if (pathname.startsWith("/api/v1/user/avatar/")) return image(svg(box.image === PHOTO ? "#a55" : "#5a5"));
    if (pathname.startsWith("/onboarding-fonts/")) return image(await readFile(join(panel, "public", pathname)), "font/woff2");
    switch (pathname.replace(/^\/settings/, "")) {
      case "/api/ui/branding": return json({ site_name: "Miller" });
      case "/api/ui-settings/onboarding": return json({ completed: false, has_pin: false, timeline: { configured: false, enabled: false, revision: null } });
      case "/api/user/profile": return json({ username: "anna", firstName: "Anna", lastName: "Miller", email: "" });
      case "/api/ui-settings/profile": return box.unreadable ? json({ error: "fixture" }, 503) : json({ bio: "", image: box.image });
      case "/api/user/avatar": {
        if (req.method === "DELETE") { box.sent.push("remove"); box.image = null; return json({ success: true }); }
        const type = req.headers["content-type"];
        box.sent.push(type.startsWith("application/json") ? JSON.parse(body).presetId : body.includes(PNG) ? "photo" : "something else");
        const answer = box.answers.shift();
        if (answer) return json({ error: "fixture" }, answer);
        box.image = `/api/v1/user/avatar/me?v=${box.sent.length + 1}`;
        return json({ success: true, url: box.image });
      }
      default:
    }
    if (pathname.includes("/api/")) return json({ error: "not in this stand-in" }, 404);
    if (/\.(png|svg|woff2)$/.test(pathname)) { res.writeHead(404); return res.end(); }
    res.setHeader("Content-Type", "text/html");
    return res.end(`<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">
      <link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script src="/app.js"></script></body></html>`);
  });
  servers.push(server);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${server.address().port}`;
}
before(async () => {
  if (skip) return;
  const { chromium } = createRequire(import.meta.url)(join(root, "node_modules/.pnpm/playwright@1.59.1/node_modules/playwright"));
  [built, browser] = await Promise.all([bundled(), chromium.launch({ args: ["--no-sandbox"] })]);
});
after(async () => { await browser?.close(); for (const server of servers) { server.closeAllConnections(); server.close(); } });

async function open(path, width, state = {}) {
  const box = { image: null, unreadable: false, answers: [], sent: [], ...state };
  const page = await browser.newPage({ viewport: { width, height: 844 }, reducedMotion: "reduce" });
  page.on("pageerror", (error) => errors.push(error.message));
  page.setDefaultTimeout(15_000);
  await page.goto(`${await serve(box)}${path}`);
  return { page, box };
}
const next = (page) => page.getByRole("button", { name: "Continue", exact: true });
/** To the picture step of the first visit; the pages take a moment to answer a press after each other. */
async function visit(width, state) {
  const { page, box } = await open("/onboarding", width, state);
  await next(page).click();
  await page.getByRole("heading", { name: "Pick your picture" }).waitFor();
  await page.getByRole("radio").first().waitFor();
  await settled(page);
  return { page, box };
}
const settled = (page) => page.locator('.onboarding-step[aria-busy="false"]').waitFor();
const timeline = (page) => page.getByLabel("Timeline PIN", { exact: true }).waitFor();
const names = (page) => page.getByRole("radio").evaluateAll((all) => all.map((one) => one.getAttribute("aria-label")));
const picked = (page) => page.getByRole("radio", { checked: true }).evaluateAll((all) => all.map((one) => one.getAttribute("aria-label")));
const photo = { name: "me.png", mimeType: "image/png", buffer: PNG };
const upload = (page, file) => page.locator('input[type="file"]').setInputFiles(file);
const MINE = "The picture you have now";

describe("your picture", { concurrency: 3 }, () => {
for (const width of [390, 1280]) {
  const at = `${width} px`;

  test(`first visit, ${at}: the picture someone has comes first and picked, and Continue sends nothing`, { skip }, async () => {
    const { page, box } = await visit(width, { image: PHOTO });
    assert.equal((await names(page)).length, 12);
    assert.equal((await names(page))[0], MINE);
    assert.deepEqual(await picked(page), [MINE]);
    const large = page.locator(".picture-now");
    assert.equal(await large.locator("img").getAttribute("src"), PHOTO);
    assert.match(await large.innerText(), /Anna$/);
    // The large one is above the twelve on a phone and beside them on a computer; nothing runs out of the page.
    const [now, faces] = [await large.boundingBox(), await page.getByRole("radiogroup").boundingBox()];
    assert.equal(width < 640 ? now.y + now.height <= faces.y : now.x + now.width <= faces.x, true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    // Four in a row, each big enough for a finger.
    const boxes = await Promise.all((await page.getByRole("radio").all()).map((one) => one.boundingBox()));
    assert.equal(boxes.filter((one) => one.y === boxes[0].y).length, 4);
    assert.equal(boxes.every((one) => one.width >= 44 && one.height >= 44), true);
    // Others come; one's own stays first, also while another one is picked.
    const first = await names(page);
    await page.getByRole("button", { name: "Show others" }).click();
    const second = await names(page);
    assert.equal(second[0], MINE);
    assert.equal(second.slice(1).some((one) => first.includes(one)), false);
    assert.match(await page.getByRole("status").innerText(), /^11 new pictures/);
    await page.getByRole("radio").nth(4).click();
    await page.getByRole("button", { name: "Show others" }).click();
    assert.deepEqual((await names(page)).slice(0, 2), [second[4], MINE]);
    assert.deepEqual(await picked(page), [second[4]]);
    await page.getByRole("radio", { name: MINE }).click();
    await next(page).click();
    await timeline(page);
    assert.deepEqual(box.sent, []);
    await page.close();
  });

  test(`first visit, ${at}: someone without a picture starts with one, and Continue sends the last one picked, once`, { skip }, async () => {
    const { page, box } = await visit(width);
    const list = await names(page);
    assert.deepEqual(await picked(page), [list[0]]);
    for (const i of [3, 7, 5]) await page.getByRole("radio").nth(i).click();
    assert.deepEqual(await names(page), list, "picking moves nothing");
    assert.deepEqual(box.sent, []);
    await next(page).dblclick();
    await timeline(page);
    assert.equal(box.sent.length, 1);
    // Back on the page it is still the picked one, and sent already.
    await settled(page);
    await page.getByRole("button", { name: "Back", exact: true }).click();
    assert.deepEqual(await picked(page), [list[5]]);
    await settled(page);
    await next(page).click();
    await timeline(page);
    assert.equal(box.sent.length, 1);
    await page.close();
  });

  test(`first visit, ${at}: a photo waits for Continue, and one from all of them can be picked`, { skip }, async () => {
    const { page, box } = await visit(width);
    const all = page.getByRole("button", { name: "See all" });
    await all.click();
    const sheet = page.getByRole("dialog", { name: "All pictures" });
    assert.deepEqual(await sheet.getByRole("heading", { level: 3 }).allInnerTexts(), ["Animals", "Nature", "Space", "Hobbies", "Objects", "Faces"]);
    assert.equal(await sheet.locator(".picture-faces button").count(), 96);
    await sheet.getByRole("button", { name: "Milky Way" }).click();
    await sheet.waitFor({ state: "detached" });
    assert.equal(await all.evaluate((el) => el === document.activeElement), true);
    assert.deepEqual([(await names(page))[0], await picked(page), (await names(page)).length], ["Milky Way", ["Milky Way"], 12]);
    await upload(page, { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes") });
    assert.match(await page.getByRole("alert").innerText(), /JPEG, PNG, WebP or GIF/);
    await upload(page, { ...photo, buffer: Buffer.alloc(5 * 1024 * 1024 + 1) });
    assert.match(await page.getByRole("alert").innerText(), /larger than 5 MB/);
    assert.deepEqual(await picked(page), ["Milky Way"]);
    await upload(page, photo);
    await page.getByRole("radio", { name: "The photo you uploaded", checked: true }).waitFor();
    assert.equal(await page.getByRole("alert").count(), 0);
    assert.deepEqual(box.sent, []);
    await next(page).click();
    await timeline(page);
    assert.deepEqual(box.sent, ["photo"]);
    await page.close();
  });

  test(`first visit, ${at}: a picture that can't be read is never replaced by itself`, { skip }, async () => {
    const { page, box } = await visit(width, { image: PHOTO, unreadable: true });
    assert.deepEqual(await picked(page), []);
    await page.getByText("It stays as it is unless you pick another one.").waitFor();
    await next(page).click();
    await timeline(page);
    assert.deepEqual(box.sent, []);
    await page.close();
  });

  test(`first visit, ${at}: a save that fails stays on the page with its reason, and goes on the next time`, { skip }, async () => {
    const { page, box } = await visit(width, { answers: [500] });
    const was = await picked(page);
    await next(page).click();
    await page.getByRole("alert").filter({ hasText: "couldn't save your picture" }).waitFor();
    assert.equal(await next(page).evaluate((el) => el === document.activeElement), true, "the keyboard keeps its place");
    // No answer at all: cut in the page, as a browser repeats by itself what a server cuts off.
    await page.route("**/api/user/avatar", (route) => route.abort(), { times: 1 });
    await next(page).click();
    await page.getByRole("alert").filter({ hasText: "didn't answer" }).waitFor();
    assert.deepEqual(await picked(page), was);
    await next(page).click();
    await timeline(page);
    assert.equal(new Set(box.sent).size, 1);
    assert.equal(box.sent.length, 2);
    await page.close();
  });

  test(`Settings, ${at}: Change picture picks and saves once, Cancel changes nothing, Remove stays`, { skip }, async () => {
    const { page, box } = await open("/settings", width, { image: PHOTO });
    const change = page.getByRole("button", { name: "Change picture" });
    const use = page.getByRole("button", { name: "Use this picture" });
    await change.click();
    assert.equal(await page.getByRole("heading", { name: "Pick your picture" }).evaluate((el) => el === document.activeElement), true);
    assert.deepEqual(await picked(page), [MINE]);
    await page.getByRole("radio").nth(2).click();
    await page.getByRole("button", { name: "Cancel" }).click();
    assert.equal(await change.evaluate((el) => el === document.activeElement), true);
    assert.equal(await page.locator(".settings-profile-head img").getAttribute("src"), PHOTO);
    assert.deepEqual(box.sent, []);
    // Cancelled is forgotten; the one they have is picked again, and using it sends nothing.
    await change.click();
    assert.deepEqual(await picked(page), [MINE]);
    await use.click();
    await change.waitFor();
    assert.deepEqual(box.sent, []);
    await change.click();
    box.answers = [503];
    for (const i of [2, 6]) await page.getByRole("radio").nth(i).click();
    await use.click();
    await page.getByRole("alert").filter({ hasText: "couldn't save your picture" }).waitFor();
    await use.click();
    await change.waitFor();
    assert.equal(box.sent.length, 2);
    assert.equal(await page.locator(".settings-profile-head img").getAttribute("src"), box.image);
    await page.getByRole("button", { name: "Remove" }).click();
    await page.getByRole("button", { name: "Remove" }).waitFor({ state: "detached" });
    assert.equal(box.sent.at(-1), "remove");
    // Without a picture nothing is picked for them here.
    await change.click();
    assert.deepEqual(await picked(page), []);
    assert.equal(await use.isDisabled(), true);
    await upload(page, photo);
    await use.click();
    await change.waitFor();
    assert.deepEqual(box.sent.slice(-2), ["remove", "photo"]);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.close();
  });
}

test("the pictures work with the arrow keys", { skip }, async () => {
  const { page } = await visit(1280);
  const list = await names(page);
  await page.getByRole("radio").first().focus();
  for (const [key, at] of [["ArrowRight", 1], ["ArrowDown", 5], ["ArrowLeft", 4], ["ArrowUp", 0], ["ArrowLeft", 11]]) {
    await page.keyboard.press(key);
    assert.deepEqual(await picked(page), [list[at]], key);
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute("aria-label")), list[at]);
  }
  await page.close();
});
});

test("no page threw", { skip }, () => assert.deepEqual(errors, []));

// Drive's viewer in a real browser, over the built pages and a stand-in for Drive's API: the arrow keys go on after a
// press on an arrow that ends there, closing puts the focus back on the file, the second click of a double-click that
// opened a photo or video does nothing in it, a list that fails to load for a moment neither closes the viewer nor
// opens it again later, the focus stays on the player's controls from track to track, a picture Drive is too busy to
// make is asked for again, a cover never stays for the next song, and the grid shows
// what an app says of its files. Stars: one taken away in the viewer leaves the viewer open and the focus on the star,
// the keyboard goes on at the row that takes the place of one that went,
// and a renamed file keeps its star in the open folder. Search: a found file is shown in the open folder though its list
// is older than the file, the last results stay while a name is typed, and an app's folder says that only it is searched.
// YOUEYE_BROWSER_TEST=1 node --test tests/drive-viewer.browser.mjs   (skips without it)
// Requires the lockfile-pinned Playwright browser. This is not installed acceptance.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createReadStream, existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";

const skip = process.env.YOUEYE_BROWSER_TEST !== "1";
const root = resolve(import.meta.dirname, "..");
const PICTURE = join(root, "public/icons/drive/icon-512.png");
const TYPES = { ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml", ".html": "text/html" };
const modified = "2026-01-02T03:04:05Z";
/** A silent WAV this many seconds long. */
function silence(seconds) {
  const size = Math.round(8000 * seconds);
  const wav = Buffer.alloc(44 + size, 128);
  wav.write("RIFF", 0); wav.writeUInt32LE(36 + size, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(8000, 28); wav.writeUInt16LE(1, 32); wav.writeUInt16LE(8, 34);
  wav.write("data", 36); wav.writeUInt32LE(size, 40);
  return wav;
}
const entry = (name, thumb) => ({ name, dir: false, size: 1000, modified, thumb });

async function withDrive(run) {
  const { chromium } = createRequire(join(root, "package.json"))("@playwright/test");
  const web = mkdtempSync(join(tmpdir(), "drive-web-"));
  const box = { files: [entry("a.png", "image"), entry("b.png", "image"), entry("c.png", "image"), entry("d.webm")], down: false, busy: 0, held: null, stars: [], slow: 0,
    shares: { people: [], mine: [], with_me: [] }, texts: {} };
  const me = { person: { id: "p1", username: "anna", name: "Anna", admin: false }, language: "en", csrf: "x", site_name: "Home", dashboard: "http://localhost:1",
    places: [{ root: "home", kind: "home", name: "Home", used_bytes: 1, limit_bytes: null, mounted: true }], apps_root: "apps", apps: [],
    connect: { domain: "x", smb: "", windows: "", webdav: "", login: "anna" }, trash_days: 30, max_piece: 1 << 20 };
  let browser;
  const server = createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url, "http://localhost");
    const json = (value, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    if (pathname === "/api/me" || pathname === "/api/header") return json(me);
    if (pathname === "/api/open" && req.method === "GET") return json({ apps: box.office ? [{ app: "office", name: "Office", icon: "", ready: true, types: { xlsx: "edit" } }] : [], defaults: {} });
    if (pathname === "/api/open") {
      const origin = `http://${req.headers.host}`;
      return json({ id: "o1", kind: "wopi", app: "office", app_name: "Office", name: "Budget.xlsx", type: "xlsx", write: true, origin, url: `${origin}/office`, token: "t", token_ttl: 0 });
    }
    if (pathname === "/office") { res.setHeader("Content-Type", "text/html"); return res.end("<body>cells</body>"); }
    if (pathname === "/api/files") return box.down ? json({ error: "io" }, 500) : json({ path: "/home", entries: box.files });
    if (pathname === "/api/recent") {
      return box.down ? json({ error: "io" }, 500)
        : json({ partial: false, more: false, entries: box.files.map((file) => ({ ...file, path: `/home/${file.name}`, folder: "/home", place: "Home", changed: new Date().toISOString() })) });
    }
    if (pathname === "/api/stars" && req.method === "GET") {
      return json({ partial: false, more: false, entries: box.stars.map((name) => ({ ...entry(name, "image"), path: `/home/${name}`, folder: "/home", place: "Home" })) });
    }
    if (pathname === "/api/stars" || pathname === "/api/rename") {
      let body = "";
      req.on("data", (part) => { body += part; });
      req.on("end", () => {
        const asked = JSON.parse(body), name = asked.path.slice("/home/".length);
        if (asked.name) {
          box.files = box.files.map((file) => (file.name === name ? { ...file, name: asked.name } : file));
          box.stars = box.stars.map((star) => (star === name ? asked.name : star));
        } else box.stars = asked.starred ? [name, ...box.stars] : box.stars.filter((star) => star !== name);
        json({ path: `/home/${asked.name ?? name}` });
      });
      return undefined;
    }
    if (pathname === "/api/search") {
      const q = searchParams.get("q");
      const found = box.files.filter((file) => file.name.includes(q)).map((file) => ({ ...file, path: `/home/${file.name}`, folder: "/home", place: "Home" }));
      const down = box.down;
      return setTimeout(() => (down ? json({ error: "io" }, 500) : json({ partial: false, more: false, entries: found })), box.slow);
    }
    if (pathname === "/api/shares" && req.method === "POST") {
      let body = "";
      req.on("data", (part) => { body += part; });
      req.on("end", () => {
        const { path, everyone, people } = JSON.parse(body);
        const made = { id: "new", path, name: path.slice("/home/".length), kind: "file", everyone, state: "served", changed: modified,
          people: Object.entries(people).map(([id, level]) => ({ id, level, name: "Tom" })) };
        box.shares.mine.push(made);
        json(made);
      });
      return undefined;
    }
    if (req.method === "DELETE" && pathname.startsWith("/api/shares")) {
      box.shares.mine = box.shares.mine.filter((share) => !req.url.includes(share.id));
      return json({});
    }
    if (pathname === "/api/shares") return json(box.shares);
    if (pathname === "/api/download" && box.texts[searchParams.get("path")]) {
      res.writeHead(206, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end(box.texts[searchParams.get("path")]);
    }
    if (req.method === "POST" && pathname === "/api/uploads") return json({ id: "u1" });
    if (pathname === "/api/uploads/u1/finish") return json({ path: "/home/new.txt" });
    if (pathname === "/api/uploads/u1") return json({ offset: 3 });
    if (pathname === "/api/thumbnail" && box.held && searchParams.get("path").includes(box.held)) return undefined; // never answered
    if (pathname === "/api/thumbnail" && box.busy > 0) { box.busy--; return json({ error: "busy" }, 503); }
    if (pathname === "/api/download" && searchParams.get("path").endsWith(".wav")) {
      const wav = searchParams.get("path").includes("broken") ? Buffer.from("no sound") : silence(60);
      const from = Number(/^bytes=(\d+)-/.exec(req.headers.range ?? "")?.[1] ?? 0);
      res.writeHead(206, { "Content-Type": "audio/wav", "Accept-Ranges": "bytes", "Content-Length": wav.length - from,
        "Content-Range": `bytes ${from}-${wav.length - 1}/${wav.length}` });
      return res.end(wav.subarray(from));
    }
    const picture = pathname === "/api/thumbnail" || pathname === "/api/download";
    if (!picture && pathname.startsWith("/api/")) return json({});
    const file = picture ? PICTURE : join(web, pathname);
    const send = pathname !== "/" && existsSync(file) ? file : join(web, "index.html");
    res.setHeader("Content-Type", TYPES[extname(send)] ?? "application/octet-stream");
    createReadStream(send).pipe(res);
  });
  try {
    execFileSync(process.execPath, [join(root, "scripts/build-drive-web.mjs"), web], { stdio: "inherit" });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 }, serviceWorkers: "block" });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const show = async (path, listed = "b.png") => {
      await page.goto(`http://127.0.0.1:${server.address().port}${path}`);
      await page.getByText(listed).first().waitFor();
    };
    await run({ page, box, show });
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    server.close();
    server.closeAllConnections();
    rmSync(web, { recursive: true, force: true });
  }
}

const title = (page, name) => page.waitForFunction((want) => document.querySelector("dialog[open] .viewer-bar .nm")?.textContent === want, name);
/** Something was uploaded: the page reads its list again. */
async function reload(page) {
  const list = page.waitForResponse(/\/api\/recent/);
  await page.locator("input[type=file]").first().setInputFiles({ name: "new.txt", mimeType: "text/plain", buffer: Buffer.from("new") });
  await list;
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
}
const closed = (page) => page.locator("dialog.viewer").waitFor({ state: "detached" });

test("Drive's viewer: keys, focus, double-clicks and lists that fail for a moment", { skip, timeout: 90_000 }, async () => {
  await withDrive(async ({ page, box, show }) => {
    await show("/files/home");

    // Next, by its button, to the last file: the keys still go back.
    await page.getByText("b.png").first().click();
    await title(page, "b.png");
    const next = page.locator(".viewer-nav button").last();
    await next.click();
    await next.click();
    await title(page, "d.webm");
    assert.ok(await next.isDisabled());
    await page.keyboard.press("ArrowLeft");
    await title(page, "c.png");
    await page.keyboard.press("Escape");
    await closed(page);

    // Opened from the keyboard, closed: back on the same file.
    const opener = await page.evaluateHandle(() => {
      const all = [...document.querySelectorAll("main a, main button, main [tabindex='0']")];
      const found = all.find((element) => element.textContent.includes("c.png"));
      found.focus();
      return found;
    });
    await page.keyboard.press("Enter");
    await title(page, "c.png");
    await page.keyboard.press("Escape");
    await closed(page);
    assert.ok(await opener.evaluate((element) => element === document.activeElement), "the focus is lost");

    // A double-click on a photo opens it as it is; a double-click in the viewer zooms.
    await page.getByText("a.png").first().dblclick();
    await title(page, "a.png");
    await page.locator(".photo img").waitFor();
    assert.equal(await page.locator(".photo").getAttribute("data-zoomed"), "false");
    await page.waitForTimeout(600);
    await page.locator(".photo").dblclick();
    await page.locator(".photo[data-zoomed=true]").waitFor();
    await page.keyboard.press("Escape");
    await closed(page);

    // Recent can't be read for a moment while one of its files is shown: the viewer stays, its menu too.
    await show("/recent");
    await page.getByText("b.png").first().click();
    await title(page, "b.png");
    box.down = true;
    await reload(page);
    await title(page, "b.png");
    await page.locator(".viewer-bar button[aria-haspopup=menu]").click();
    await page.locator("dialog [role=menu]").waitFor();
    await page.keyboard.press("Escape");
    await page.locator("dialog [role=menu]").waitFor({ state: "detached" });
    // Then its file is gone for real: closed, and it stays closed when the file comes back.
    box.down = false;
    const all = box.files;
    box.files = all.filter(({ name }) => name !== "b.png");
    await reload(page);
    await closed(page);
    box.files = all;
    await reload(page);
    await page.getByText("b.png").first().waitFor();
    assert.equal(await page.locator("dialog.viewer").count(), 0);
  });
});

const loaded = (page) => page.waitForFunction(() => document.querySelector("dialog .seek input")?.max > 0);
const nearEnd = (page) => page.evaluate(() => { document.querySelector("audio").currentTime = 59.8; });
/** The label of the control that has the focus ("" when it is on the page itself). */
const focused = (page) => page.evaluate(() => document.activeElement === document.body ? "" : document.activeElement.getAttribute("aria-label"));

test("Drive's player: the focus stays on its controls from track to track", { skip, timeout: 60_000 }, async () => {
  await withDrive(async ({ page, box, show }) => {
    box.files = [entry("b.png", "image"), entry("one.wav"), entry("three.wav"), entry("two.wav")];
    await show("/files/home");
    await page.getByText("one.wav").first().click();
    await title(page, "one.wav");
    const control = (name) => page.locator("dialog").getByLabel(name, { exact: true });
    await control("Next track").focus();
    await page.keyboard.press("Enter");
    await title(page, "three.wav");
    assert.equal(await focused(page), "Next track");
    // The last track: the button does nothing more, and still has the focus.
    await page.keyboard.press("Enter");
    await title(page, "two.wav");
    assert.equal(await focused(page), "Next track");
    assert.ok(await control("Next track").isDisabled());
    await page.keyboard.press("Enter");
    await title(page, "two.wav");
    await page.keyboard.press("Escape");
    await closed(page);
    await page.getByRole("button", { name: "Stop music" }).click();

    // Tracks that end by themselves, with the seek bar focused.
    await page.getByText("one.wav").first().click();
    await title(page, "one.wav");
    await loaded(page);
    await control("Playback position").focus();
    await nearEnd(page);
    await title(page, "three.wav");
    await loaded(page);
    await nearEnd(page);
    await title(page, "two.wav");
    assert.equal(await focused(page), "Playback position");
    await page.keyboard.press("Escape");
    await closed(page);
    // The bar goes with its button, not the focus.
    const stop = page.getByRole("button", { name: "Stop music" });
    await stop.focus();
    await page.keyboard.press("Enter");
    await stop.waitFor({ state: "detached" });
    assert.equal(await page.evaluate(() => document.activeElement.tagName), "MAIN");
  });
});

test("Drive's player: a track that can't be played keeps the focus, and a cover never stays for the next song", { skip, timeout: 60_000 }, async () => {
  await withDrive(async ({ page, box, show }) => {
    box.files = [entry("b.png", "image"), entry("a.wav", "audio"), entry("broken.wav", "audio"), entry("c.wav", "audio")];
    box.held = "broken.wav";
    box.busy = 1;
    await show("/files/home");
    await page.getByText("a.wav").first().click();
    await title(page, "a.wav");
    // Drive was busy at first: asked again.
    await page.waitForFunction(() => document.querySelector("dialog img.cover")?.naturalWidth > 0);
    assert.equal(box.busy, 0);
    await loaded(page);
    await page.getByRole("dialog").getByLabel("Playback position").focus();
    const cover = await page.locator("dialog img.cover").elementHandle();
    await nearEnd(page);
    await title(page, "broken.wav");
    const link = page.locator("dialog .progress a");
    await link.waitFor();
    assert.ok(await link.evaluate((element) => element === document.activeElement), "the focus is lost with the seek bar");
    // Its own cover isn't there yet: the music icon, not the last song's (which a kept <img> would go on painting).
    assert.ok(!await cover.evaluate((element) => element.isConnected), "the last song's cover is still there");
    await page.locator("dialog svg.cover").waitFor();
    assert.equal(await page.locator("dialog img.cover").isVisible(), false);
    // On to a good track with the link focused (a headset's key).
    await page.evaluate(() => document.querySelector("dialog [aria-label='Next track']").click());
    await title(page, "c.wav");
    await link.waitFor({ state: "detached" });
    assert.equal(await focused(page), "Playback position");
  });
});

test("Drive's pictures: asked again while Drive is busy; the grid says what an app says of a file", { skip, timeout: 60_000 }, async () => {
  await withDrive(async ({ page, box, show }) => {
    box.files = [entry("b.png", "image"), entry("photo.heic"), { ...entry("scan.pdf"), title: "Water bill", tags: ["2026", "home"] }];
    await show("/files/home");
    box.busy = 1;
    await page.getByText("photo.heic").first().click();
    await title(page, "photo.heic");
    await page.waitForFunction(() => document.querySelector("dialog .photo img")?.naturalWidth > 0);
    assert.equal(box.busy, 0);
    await page.keyboard.press("Escape");
    await closed(page);

    await page.getByRole("button", { name: "Show grid" }).click();
    const tile = page.locator(".file-grid li[data-entry='scan.pdf']");
    await tile.getByText("Water bill, 2026, home").waitFor();
    assert.equal(await tile.locator(".tile-text").getAttribute("title"), "scan.pdf\nWater bill, 2026, home");
  });
});

test("Drive's stars: the viewer stays when its file loses its star, and a renamed file keeps it", { skip, timeout: 60_000 }, async () => {
  await withDrive(async ({ page, box, show }) => {
    box.stars = ["a.png", "b.png", "c.png", "d.png", "e.png"];
    await show("/starred");
    await page.getByText("b.png").first().click();
    await title(page, "b.png");
    const star = page.locator("dialog .star");
    await star.focus();
    await page.keyboard.press("Enter");
    await page.locator("dialog .star[aria-pressed=false][aria-busy=false]").waitFor();
    assert.deepEqual(box.stars, ["a.png", "c.png", "d.png", "e.png"]);
    await title(page, "b.png");
    assert.ok(await star.evaluate((element) => element === document.activeElement), "the star lost the focus");
    // It keeps its place among the others until the viewer is closed.
    await page.keyboard.press("ArrowRight");
    await title(page, "c.png");
    await page.keyboard.press("ArrowLeft");
    await title(page, "b.png");
    // And so do more that lost it, whichever was first.
    for (const [key, name] of [["ArrowLeft", "a.png"], ["ArrowRight", "b.png"], ["ArrowRight", "c.png"], ["ArrowRight", "d.png"]]) {
      await page.keyboard.press(key);
      await title(page, name);
      if (name !== "a.png" && name !== "d.png") continue;
      await star.click();
      await page.locator("dialog .star[aria-pressed=false][aria-busy=false]").waitFor();
    }
    for (const name of ["c.png", "b.png", "a.png"]) {
      await page.keyboard.press("ArrowLeft");
      await title(page, name);
    }
    for (const name of ["b.png", "c.png", "d.png", "e.png"]) {
      await page.keyboard.press("ArrowRight");
      await title(page, name);
    }
    await page.keyboard.press("Escape");
    await closed(page);
    assert.equal(await page.locator(".results").getByText("b.png").count(), 0);
    // Their rows are gone: the keyboard goes on at the one that is there now.
    const row = () => page.evaluate(() => document.activeElement.textContent);
    assert.match(await row(), /^e\.png/);
    for (const name of ["e.png", "c.png"]) {
      await page.getByRole("button", { name: `Actions for ${name}` }).click();
      await page.getByRole("menuitem", { name: "Unstar" }).click();
      await page.locator(".results").getByText(name).waitFor({ state: "detached" });
    }
    await page.getByText("Nothing starred yet").waitFor();
    assert.equal(await page.evaluate(() => document.activeElement.className), "result-list");

    box.stars = ["a.png"];
    await show("/files/home");
    await page.getByRole("row", { name: /a\.png/ }).locator(".star-mark").waitFor();
    await page.getByRole("button", { name: "Actions for a.png" }).click();
    await page.getByRole("menuitem", { name: "Rename" }).click();
    await page.getByRole("dialog").getByRole("textbox").fill("z.png");
    await page.keyboard.press("Enter");
    await page.getByRole("row", { name: /z\.png/ }).locator(".star-mark").waitFor();
  });
});

test("Drive's search: the last results stay while a name is typed, and a new file is shown in the folder that is open", { skip, timeout: 60_000 }, async () => {
  await withDrive(async ({ page, box, show }) => {
    await show("/files/home");
    // Saved from a computer since.
    box.files = [...box.files, entry("notes.docx"), entry("nothing.txt")];
    const field = page.getByRole("searchbox", { name: "Search Drive" });
    await field.fill("not");
    const found = (name) => page.locator(".results").getByRole("button", { name, exact: true });
    await found("notes.docx").waitFor();
    box.slow = 700;
    await field.fill("notes");
    await page.locator(".result-list[aria-busy=true]").waitFor();
    assert.equal(await page.getByText("Loading…").count(), 0);
    assert.equal(await found("notes.docx").count(), 1);
    await found("nothing.txt").waitFor({ state: "detached" });
    // An answer without results is told with the name it is for.
    await field.fill("notes.docx.old");
    await page.getByText("Nothing here matches “notes.docx.old”.").waitFor();
    await field.fill("notes");
    await page.locator(".result-list[aria-busy=false]").waitFor();
    await found("notes.docx").click();
    await page.locator("tr.sel[data-entry='notes.docx']").waitFor();
    assert.equal(await page.locator(".results").count(), 0);

    // A picture opened from the last results stays open when the new ones are there without it, with its neighbours.
    box.slow = 0;
    await field.fill("png");
    await found("b.png").waitFor();
    box.slow = 700;
    await field.fill("a.png");
    await found("b.png").click();
    const viewer = page.locator("dialog.viewer[open]");
    await viewer.waitFor();
    await page.locator(".result-list[aria-busy=false]").waitFor({ state: "attached" });
    assert.equal(await found("c.png").count(), 0);
    assert.equal(await viewer.getAttribute("aria-label"), "b.png");
    await page.keyboard.press("ArrowRight");
    await page.locator("dialog.viewer[aria-label='c.png']").waitFor();
    await page.keyboard.press("Escape");
    await closed(page);
    // An error is not kept for the next name.
    box.down = true;
    await field.fill("a.pn");
    await page.getByRole("button", { name: "Try again" }).waitFor();
    box.down = false;
    await field.fill("a.p");
    await page.getByText("Loading…").waitFor();
    assert.equal(await page.getByRole("button", { name: "Try again" }).count(), 0);
    await found("a.png").waitFor();

    await show("/files/apps/photos");
    await page.getByRole("searchbox", { name: "Search this folder" }).fill("b.p");
    await page.locator("tr[data-entry='a.png']").waitFor({ state: "detached" });
    assert.equal(await page.locator("tr[data-entry='b.png']").count(), 1);
  });
});

test("Drive's player: with a file open in an app it has its own row, and hides nothing of the app", { skip, timeout: 60_000 }, async () => {
  await withDrive(async ({ page, box, show }) => {
    box.office = true;
    box.files = [entry("song.wav"), entry("Budget.xlsx")];
    for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      await show("/files/home", "song.wav");
      const measure = () => page.evaluate(() => {
        const box = (selector) => { const { top, bottom, left, right } = document.querySelector(selector).getBoundingClientRect(); return { top, bottom, left, right }; };
        const frame = box(".eframe iframe");
        return { frame, player: document.querySelector("aside.player") && box("aside.player"), width: innerWidth, height: innerHeight,
          scrolls: document.documentElement.scrollHeight - innerHeight,
          atItsEnd: document.elementFromPoint(frame.right / 2, frame.bottom - 2)?.tagName };
      });
      await page.getByText("song.wav").first().click();
      await page.locator("dialog.viewer .viewer-bar button").first().click();
      await page.locator("aside.player").waitFor();
      await page.getByText("Budget.xlsx").first().click();
      await page.locator(".eframe iframe").waitFor();
      const playing = await measure();
      const where = JSON.stringify(playing);
      assert.ok(playing.frame.bottom <= playing.player.top, where);
      assert.ok(playing.frame.bottom - playing.frame.top > 500, where);
      assert.equal(playing.atItsEnd, "IFRAME", where);
      assert.ok(Math.abs(playing.player.bottom - playing.height) < 1 && playing.player.left === 0 && playing.player.right === playing.width, where);
      assert.equal(playing.scrolls, 0, where);
      // The music stopped: the app has the room again.
      await page.getByRole("button", { name: "Stop music" }).click();
      const quiet = await measure();
      assert.ok(Math.abs(quiet.frame.bottom - quiet.height) < 1, JSON.stringify(quiet));
      assert.equal(quiet.scrolls, 0);
    }
  });
});

test("Drive's Home: what took a shared file's name says it isn't shared, and Share again gives it to the same people", { skip, timeout: 60_000 }, async () => {
  await withDrive(async ({ page, box, show }) => {
    const share = (id, name, more) => ({ id, path: `/home/${name}`, name, kind: "file", everyone: "none", people: [{ id: "p2", name: "Tom", level: "edit" }], changed: modified, ...more });
    box.shares = { people: [{ id: "p2", name: "Tom" }], with_me: [],
      mine: [share("s1", "b.png", { state: "not_found", replaced: true }), share("s2", "gone.txt", { state: "not_found" }), share("s3", "a.png", { state: "served" })] };
    const shots = process.env.YOUEYE_SHOTS;
    for (const [width, grid] of [[1200, false], [1200, true], [390, false], [390, true]]) {
      await page.setViewportSize({ width, height: 800 });
      await show("/files/home");
      const want = page.getByRole("button", { name: grid ? "Show grid" : "Show list", exact: true });
      if (await want.count()) await want.click();
      assert.equal(await page.locator(".file-grid").count(), grid ? 1 : 0);
      await page.getByText("No longer shared").waitFor();
      assert.equal(await page.getByText("No longer shared").count(), 1);
      const row = page.locator('[data-entry="b.png"]');
      const again = await row.getByRole("button", { name: "Share again" }).boundingBox();
      const menu = await row.getByRole("button", { name: "Actions for b.png" }).boundingBox();
      assert.ok(again.x + again.width <= menu.x || again.y >= menu.y + menu.height || again.y + again.height <= menu.y, `${width} ${grid}: Share again is clear of the menu's button`);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "nothing is wider than the page");
      if (shots) await page.screenshot({ path: `${shots}/home-${width}-${grid ? "grid" : "list"}.png` });
    }
    await show("/shared-with-me/by-me", "gone.txt");
    assert.equal(await page.getByRole("tab", { name: /By me/ }).innerText().then((text) => text.replace(/\s+/g, " ").trim()), "By me 2 2 no longer shared");
    if (shots) await page.screenshot({ path: `${shots}/by-me.png` });
    await show("/files/home");
    await page.getByRole("button", { name: "Share again" }).click();
    const dialog = page.getByRole("dialog");
    assert.equal(await dialog.getByLabel("Tom").inputValue(), "edit");
    await dialog.getByRole("button", { name: "Share", exact: true }).click();
    await page.getByText("No longer shared").waitFor({ state: "detached" });
    assert.deepEqual(box.shares.mine.map((made) => [made.id, made.path, made.state]), [["s2", "/home/gone.txt", "not_found"], ["s3", "/home/a.png", "served"], ["new", "/home/b.png", "served"]]);
  });
});

test("Drive's text files: old Windows letters are readable, and another encoding is for this file only", { skip, timeout: 60_000 }, async () => {
  await withDrive(async ({ page, box, show }) => {
    box.files = [entry("1.txt"), entry("2.txt"), entry("long.txt")];
    const old = Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]);
    box.texts = { "/home/1.txt": old, "/home/2.txt": old, "/home/long.txt": Buffer.from("line\n".repeat(400)) };
    await show("/files/home", "1.txt");
    await page.getByRole("button", { name: "1.txt", exact: true }).click();
    const text = page.locator("dialog[open] pre"), choice = page.getByLabel(/Text encoding/);
    await page.getByText("Ïðèâåò").waitFor();
    assert.equal(await choice.inputValue(), "windows-1252");
    await choice.selectOption("windows-1251");
    assert.equal(await text.innerText(), "Привет");
    // The arrow keys on the choice change it, not the file.
    await choice.focus();
    await page.keyboard.press("ArrowLeft");
    assert.equal(await page.locator("dialog[open] .viewer-bar .nm").innerText(), "1.txt");
    await page.getByRole("button", { name: "Next" }).click();
    await title(page, "2.txt");
    await page.getByText("Ïðèâåò").waitFor();
    await page.getByRole("button", { name: "Next" }).click();
    await title(page, "long.txt");
    for (const width of [1200, 390]) {
      await page.setViewportSize({ width, height: 800 });
      const box = await choice.boundingBox();
      assert.ok(box.y + box.height <= 800 && box.width > 60, "the choice stays in view under a long text");
      assert.ok(await page.locator("dialog[open] .reading").evaluate((pane) => pane.scrollHeight > pane.clientHeight), "the text scrolls");
      if (process.env.YOUEYE_SHOTS) await page.screenshot({ path: `${process.env.YOUEYE_SHOTS}/text-${width}.png` });
    }
  });
});

// Drive's New button, its text editor and its sidebar in a real browser, over the built pages and a stand-in for
// Drive's API: the whole New menu by keyboard, what each kind opens in, a taken name, the menu for someone who may only
// look, for an app's folder and on a phone; text written back in its own encoding and line ends, saved with the button
// and the keys, a letter that doesn't fit, someone else's change, Back with unsaved text, and a sign-in that ends
// meanwhile, there and in an app; an office app that is still starting; the sidebar's branches by
// mouse and arrow keys, one that fails, and its order by its menu, by dragging and after a reload.
// YOUEYE_BROWSER_TEST=1 node --test tests/drive-new-sidebar.browser.mjs   (skips without it)
// Requires the lockfile-pinned Playwright browser. This is not installed acceptance.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createReadStream, existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";

const skip = process.env.YOUEYE_BROWSER_TEST !== "1";
const root = resolve(import.meta.dirname, "..");
const TYPES = { ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml", ".html": "text/html" };
const modified = "2026-01-02T03:04:05Z";
const app = (id, types, ready = true) => ({ app: id, name: id, icon: "", ready, types: Object.fromEntries(types.map((type) => [type, { write: true }])) });
const above = (path) => path.slice(0, path.lastIndexOf("/"));

let web, browser;
before(async () => {
  if (skip) return;
  web = mkdtempSync(join(tmpdir(), "drive-web-"));
  execFileSync(process.execPath, [join(root, "scripts/build-drive-web.mjs"), web], { stdio: "inherit" });
  browser = await createRequire(join(root, "package.json"))("@playwright/test").chromium.launch({ headless: true, args: ["--no-sandbox"] });
});
after(async () => {
  await browser?.close();
  if (web) rmSync(web, { recursive: true, force: true });
});

/** A box with folders (`folders`: their paths) and files (`files`: path to bytes). */
async function withDrive(run, { box: given = {}, admin = false, view = {} } = {}) {
  const box = { folders: ["/home/Docs", "/home/Docs/2026", "/movies/Old", "/apps/Cloud/Notes"], files: { "/home/a.txt": Buffer.from("one\r\ntwo\r\n") },
    apps: [], signedIn: "p1", csrf: "x", asked: true, frames: 0, silent: false, opens: 0, over: false, order: undefined, orders: 0, down: "", versions: {}, level: "edit", ...given };
  const me = () => ({ person: { id: box.signedIn, username: "anna", name: "Anna", admin }, language: "en", csrf: box.csrf, site_name: "Home", dashboard: "http://localhost:1",
    places: [{ root: "home", kind: "home", name: "Home", used_bytes: 1, limit_bytes: null, mounted: true },
      ...[["movies", "Movies"], ["music", "Music"], ["books", "Books"]].map(([id, name]) => ({ root: id, id, kind: "library", name, level: box.level, mounted: true }))],
    apps_root: "apps", apps: [{ id: "cloud", name: "Cloud", roots: [], state: "ready", files: { folder: "Cloud", kind: "webdav", view: "files", write: true, upload: true } }], sidebar: box.order,
    connect: { domain: "x", smb: "", windows: "", webdav: "", login: "anna" }, trash_days: 30, max_piece: 1 << 20 });
  const server = createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, "http://localhost");
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = Buffer.concat(parts);
    const asked = req.headers["content-type"]?.includes("json") && body.length ? JSON.parse(body) : {};
    const json = (value, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    const tag = (path) => `"${box.versions[path] ?? 1}"`;
    if (pathname.startsWith("/api/") && !box.signedIn) return json({ error: "sign_in" }, 401);
    if (pathname.startsWith("/api/") && req.method !== "GET" && req.headers["x-drive-csrf"] !== box.csrf) return json({ error: "csrf" }, 403);
    if (pathname.endsWith("/alive")) {
      if (box.signedIn !== "p1") return json({ error: "not_found" }, 404);
      res.writeHead(204, { "X-Drive-Run": "r1", ...(box.asked ? { "X-Drive-Asked": "1" } : {}) });
      return res.end();
    }
    if (pathname === "/api/me" || pathname === "/api/header") return json(me());
    if (pathname === "/api/sidebar" && box.refuse > 0) { box.refuse--; return json({ error: "busy" }, 503); }
    if (pathname === "/api/sidebar") { box.order = asked; box.orders++; return json({}); }
    if (pathname === "/api/files") {
      const path = searchParams.get("path");
      const folders = box.folders.filter((folder) => above(folder) === path).map((folder) => ({ name: folder.slice(path.length + 1), dir: true, size: 0, modified }));
      if (searchParams.get("folders")) return box.down === path ? json({ error: "busy" }, 503) : json({ path, folders });
      const files = Object.entries(box.files).filter(([file]) => above(file) === path).map(([file, content]) => ({ name: file.slice(path.length + 1), dir: false, size: content.length, modified }));
      return json({ path, entries: [...folders, ...files], ...(path.startsWith("/apps/") ? { app: { id: "cloud", kind: "webdav", view: "files", write: true, upload: true } } : {}) });
    }
    if (pathname === "/api/folders") { box.folders.push(asked.path); return json({ path: asked.path }, 201); }
    if (pathname === "/api/documents") {
      const path = `${asked.folder}/${asked.name.endsWith(`.${asked.type}`) ? asked.name : `${asked.name}.${asked.type}`}`;
      if (box.files[path]) return json({ error: "exists" }, 409);
      box.files[path] = Buffer.from(asked.type === "txt" ? "" : "blank");
      return json({ path }, 201);
    }
    if (pathname === "/api/open" && req.method === "GET") return json({ apps: box.apps, defaults: {} });
    if (pathname === "/api/open" && asked.text) return json({ id: "t1", kind: "text", name: asked.path, type: "txt", write: true, file: `/open/t/file?path=${encodeURIComponent(asked.path)}` });
    if (pathname === "/api/open") {
      box.opens++;
      if (box.silent) return json({ error: "app_unreachable" }, 502);
      const origin = `http://${req.headers.host}`;
      if (asked.app === "Drawings") {
        return json({ id: "d1", kind: "message", app: asked.app, app_name: asked.app, name: asked.path, type: "drawio", write: true, origin, url: `${origin}/drawings`,
          file: `/open/t/file?path=${encodeURIComponent(asked.path)}`,
          message: { ready: { event: "init" }, load: { xml: "${open.text}" }, save: [{ match: { event: "save" }, field: "xml" }] } });
      }
      return json({ id: "o1", kind: "wopi", app: asked.app, app_name: asked.app, name: asked.path, type: "docx", write: true, origin, url: `${origin}/office`, token: "t", token_ttl: 0 });
    }
    if (pathname === "/drawings") {
      res.setHeader("Content-Type", "text/html");
      return res.end(`<body>drawing<script>window.say = (message) => parent.postMessage(JSON.stringify(message), "*"); say({ event: "init" })</script></body>`);
    }
    if (pathname === "/office") {
      box.frames++; res.setHeader("Content-Type", "text/html"); return res.end("<body>office</body>"); }
    if (pathname === "/open/t/file") {
      const path = searchParams.get("path");
      if (req.method === "PUT") {
        if (box.over && !box.signedIn) return json({ error: "not_found" }, 404); // (the token ended)
        if (req.headers["if-match"] !== tag(path)) return json({ error: "changed" }, 412);
        box.files[path] = body;
        box.versions[path] = (box.versions[path] ?? 1) + 1;
        const lose = box.lose;
        box.lose = "";
        if (lose === "cut") return req.socket.destroy();
        if (lose) return json({ error: "unavailable" }, 502);
      }
      res.writeHead(200, { ETag: tag(path), "Content-Type": "application/octet-stream" });
      return res.end(req.method === "PUT" ? undefined : box.files[path]);
    }
    if (pathname === "/api/download") { res.writeHead(206, { "Content-Type": "text/plain; charset=utf-8" }); return res.end(box.files[searchParams.get("path")]); }
    if (pathname === "/api/shares") return json({ people: [], mine: [], with_me: [] });
    if (pathname.startsWith("/api/")) return json({ entries: [] });
    const file = join(web, pathname);
    const send = pathname !== "/" && existsSync(file) ? file : join(web, "index.html");
    res.setHeader("Content-Type", TYPES[extname(send)] ?? "application/octet-stream");
    createReadStream(send).pipe(res);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, serviceWorkers: "block", ...view });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const show = async (path) => {
      await page.goto(`http://127.0.0.1:${server.address().port}${path}`);
      await page.locator(".drive, .editor").first().waitFor();
    };
    await run({ page, box, show });
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
    server.close();
    server.closeAllConnections();
  }
}

const rows = (page) => page.getByRole("menuitem").allTextContents();
const newButton = (page) => page.getByRole("button", { name: "New", exact: true });
const state = (page, text) => page.locator(".estate", { hasText: new RegExp(`^${text}$`) }).waitFor();
const focused = (page) => page.evaluate(() => document.activeElement?.getAttribute("title") ?? document.activeElement?.textContent);
const order = (page, list = "entries") => page.locator(`[data-side^="${list}:"]`).evaluateAll((all) => all.map((row) => row.dataset.side.split(":").pop()));

test("New by keyboard: the kinds the apps save, a free name, and what opens it", { skip, timeout: 60_000 }, async () => {
  await withDrive(async ({ page, box, show }) => {
    await show("/files/home");
    await page.locator('[data-entry="Document.docx"]').waitFor();
    await newButton(page).focus();
    await page.keyboard.press("Enter");
    await page.getByRole("menuitem", { name: "Document" }).waitFor();
    assert.equal(await focused(page), "Folder", "the menu has the keyboard");
    assert.deepEqual(await rows(page), ["Folder", "Text file", "Document", "Spreadsheet", "Diagram"]);
    // Down to Document; its suggested name is chosen without its ending.
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    assert.equal(await focused(page), "Document");
    await page.keyboard.press("Enter");
    const name = page.getByLabel("File name");
    assert.equal(await name.inputValue(), "Document 2.docx");
    assert.equal(await name.evaluate((field) => field.value.slice(field.selectionStart, field.selectionEnd)), "Document 2");
    // Two apps save it: a question, alone on the page and with the keyboard; Escape leaves it, and the file is there.
    await page.keyboard.press("Enter");
    const writer = page.getByRole("dialog").getByRole("button", { name: "writer" });
    await writer.waitFor();
    await page.locator('[data-entry="Document 2.docx"]').waitFor();
    assert.equal(await page.getByRole("dialog").count(), 1);
    assert.ok(await page.evaluate(() => !!document.activeElement?.closest("[role=dialog]")), "the question has the keyboard");
    await page.keyboard.press("Escape");
    await writer.waitFor({ state: "detached" });
    // A double click on the file asks the same: its second click doesn't close the question. One beside it does.
    await page.locator('[data-entry="Document 2.docx"]').getByText("Document 2.docx").dblclick();
    await page.waitForTimeout(300);
    assert.equal(await writer.count(), 1);
    await page.locator(".scrim").click({ position: { x: 5, y: 5 } });
    await writer.waitFor({ state: "detached" });
    delete box.files["/home/Document 2.docx"];
    await show("/files/home");
    await page.locator('[data-entry="Document.docx"]').waitFor();
    await newButton(page).click();
    await page.getByRole("menuitem", { name: "Document" }).click();
    await page.keyboard.press("Enter");
    await writer.click();
    await page.locator(".eframe iframe").waitFor();
    assert.match(page.url(), /\/edit\/home\/Document%202\.docx\?app=writer$/);
    assert.ok(box.files["/home/Document 2.docx"]);
    await page.getByRole("button", { name: "Back" }).click();
    await page.locator('[data-entry="Document 2.docx"]').waitFor();
    // One app: at once. A name someone took meanwhile is said in the dialog.
    await newButton(page).click();
    await page.getByRole("menuitem", { name: "Spreadsheet" }).click();
    box.files["/home/Spreadsheet.xlsx"] = Buffer.from("theirs");
    await page.keyboard.press("Enter");
    await page.getByRole("dialog").getByRole("alert").waitFor();
    // An ending that was removed is put back.
    await name.fill("Budget");
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/edit\/home\/Budget\.xlsx\?app=office$/);
    assert.equal(box.files["/home/Spreadsheet.xlsx"].toString(), "theirs");
    // A folder, from the same menu: it shows in the list and in the sidebar.
    await show("/files/home");
    await page.getByRole("button", { name: "Folders in Home" }).click();
    await newButton(page).click();
    await page.getByRole("menuitem", { name: "Folder", exact: true }).click();
    await page.getByLabel("Folder name").fill("Trips");
    await page.keyboard.press("Enter");
    await page.locator('.dside a[title="Trips"]').waitFor();
    // Escape leaves the menu, back on its button.
    await newButton(page).click();
    await page.keyboard.press("Escape");
    assert.equal(await page.getByRole("menu").count(), 0);
    assert.ok(await newButton(page).evaluate((button) => button === document.activeElement));
  }, { box: { files: { "/home/Document.docx": Buffer.from("x") }, apps: [app("office", ["docx", "xlsx"]), app("writer", ["docx"]), app("draw", ["drawio"])] } });
});

test("New without an office app: an admin is told where they are, others aren't; a starting app is named", { skip, timeout: 60_000 }, async () => {
  const menu = async (options, path = "/files/home") => {
    let got;
    await withDrive(async ({ page, show }) => {
      const known = page.waitForResponse(/\/api\/open/);
      await show(path);
      await known;
      await newButton(page).click();
      got = { rows: await rows(page), link: await page.locator(".pop a.lnk").evaluateAll((all) => all.map((a) => a.href)), text: await page.locator(".pop").innerText() };
    }, options);
    return got;
  };
  const [admin, other, starting, inApp] = await Promise.all([menu({ admin: true }), menu({}), menu({ admin: true, box: { apps: [app("office", [], false)] } }), menu({ admin: true, box: { apps: [app("office", ["docx"])] } }, "/files/apps/Cloud")]);
  assert.deepEqual(admin.rows, ["Folder", "Text file"]);
  assert.deepEqual(admin.link, ["http://localhost:1/market?q=office"]);
  assert.deepEqual([other.rows, other.link], [["Folder", "Text file"], []]);
  assert.match(starting.text, /office/);
  assert.deepEqual(starting.link, []);
  // An app's own folder takes folders alone.
  assert.deepEqual([inApp.rows, inApp.link], [["Folder"], []]);
  // A folder the person may only look in has no New.
  await withDrive(async ({ page, show }) => {
    await show("/files/movies");
    await page.locator('[data-entry="Old"]').waitFor();
    assert.equal(await newButton(page).count(), 0);
  }, { box: { level: "view" } });
});

test("on a phone New is in the folder's More, and a new text opens in the editor", { skip, timeout: 60_000 }, async () => {
  await withDrive(async ({ page, box, show }) => {
    const known = page.waitForResponse(/\/api\/open/);
    await show("/files/home");
    await known;
    await page.getByRole("button", { name: "More", exact: true }).click();
    const sheet = page.getByRole("dialog");
    assert.deepEqual(await sheet.getByRole("group", { name: "New" }).getByRole("button").allTextContents(), ["Folder", "Text file", "Document"]);
    await sheet.getByRole("button", { name: "Text file" }).click();
    await page.getByRole("button", { name: "Create" }).click();
    await page.locator(".textfield").waitFor();
    await page.locator(".textfield").fill("milk");
    await page.getByRole("button", { name: "Save" }).click();
    await state(page, "Saved");
    assert.equal(box.files["/home/Text file.txt"].toString(), "milk");
    // Another text ending opens there as well.
    await page.getByRole("button", { name: "Back" }).click();
    await page.getByRole("button", { name: "More", exact: true }).click();
    await sheet.getByRole("button", { name: "Text file" }).click();
    await page.getByLabel("File name").fill("notes.md");
    await page.getByRole("button", { name: "Create" }).click();
    await page.locator(".textfield").waitFor();
    assert.match(page.url(), /notes\.md/);
  }, { view: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }, box: { apps: [app("office", ["docx"])] } });
});

test("the text editor writes a file as it was, asks before unsaved text goes, and never writes over someone else's", { skip, timeout: 60_000 }, async () => {
  await withDrive(async ({ page, box, show }) => {
    const field = page.locator(".textfield");
    // From the viewer's Edit; Windows' line ends stay.
    await show("/files/home");
    await page.getByText("a.txt").first().click();
    await page.getByRole("button", { name: "Edit" }).click();
    await field.waitFor();
    assert.equal(await field.inputValue(), "one\ntwo\n");
    await field.press("Control+End");
    await page.keyboard.type("three");
    await state(page, "Not saved yet");
    // Back asks: staying keeps the text and the address, the browser's own Back too.
    const url = page.url();
    const said = [];
    let leave = false;
    page.on("dialog", (dialog) => { said.push(dialog.type()); void (leave ? dialog.accept() : dialog.dismiss()); });
    await page.getByRole("button", { name: "Back" }).click();
    await page.evaluate(() => window.history.back());
    await page.waitForFunction((want) => window.location.href === want, url);
    await page.waitForTimeout(200);
    assert.deepEqual(said, ["confirm", "confirm"]);
    assert.equal(await field.inputValue(), "one\ntwo\nthree");
    await page.keyboard.press("Control+s");
    await state(page, "Saved");
    assert.equal(box.files["/home/a.txt"].toString(), "one\r\ntwo\r\nthree");
    // Someone else wrote: nothing of theirs is lost, the text can be downloaded, and the file opened again.
    box.files["/home/a.txt"] = Buffer.from("theirs");
    box.versions["/home/a.txt"] = 9;
    await field.fill("mine");
    await page.getByRole("button", { name: "Save" }).click();
    await page.getByRole("alert").waitFor();
    assert.equal(box.files["/home/a.txt"].toString(), "theirs");
    const download = page.waitForEvent("download");
    await page.getByRole("alert").getByRole("button").first().click();
    assert.equal((await download).suggestedFilename(), "a.txt");
    // Downloaded: the file as it is now takes its place at once. Typed on since: that asks first.
    said.length = 0;
    await field.press("Control+End");
    await page.keyboard.type("!");
    await page.getByRole("alert").getByRole("button").nth(1).click();
    assert.deepEqual([said, await field.inputValue()], [["confirm"], "mine!"]);
    await page.keyboard.press("Control+End");
    await field.fill("mine");
    await page.getByRole("alert").getByRole("button").nth(1).click();
    await page.waitForFunction(() => document.querySelector(".textfield")?.value === "theirs");
    assert.equal(said.length, 1);
    // A save whose answer is lost: the text as it was opened isn't what the file holds, so it is written again.
    box.lose = "answer";
    await field.fill("lost");
    await page.getByRole("button", { name: "Save" }).click();
    await page.getByRole("alert").waitFor();
    assert.equal(box.files["/home/a.txt"].toString(), "lost");
    await field.fill("theirs");
    await state(page, "Not saved yet");
    await page.getByRole("button", { name: "Save" }).click();
    await state(page, "Saved");
    assert.equal(box.files["/home/a.txt"].toString(), "theirs");
    // A connection that breaks: the browser sends the save again, and it is not taken for someone else's.
    box.lose = "cut";
    await field.fill("cut");
    await page.getByRole("button", { name: "Save" }).click();
    await state(page, "Saved");
    assert.equal(box.files["/home/a.txt"].toString(), "cut");
    await field.fill("theirs");
    await page.getByRole("button", { name: "Save" }).click();
    await page.waitForFunction(() => document.querySelector(".estate")?.textContent === "Saved");
    // Saved or unchanged text goes without a question.
    said.length = 0;
    await page.getByRole("button", { name: "Back" }).click();
    await page.locator('[data-entry="a.txt"]').waitFor();
    assert.deepEqual(said, []);
    // Leaving on purpose drops it.
    leave = true;
    await show("/edit/home/a.txt?text");
    await field.fill("dropped");
    await page.getByRole("button", { name: "Back" }).click();
    await page.locator('[data-entry="a.txt"]').waitFor();
    assert.equal(box.files["/home/a.txt"].toString(), "theirs");
  });
});

/** Lets this many minutes pass in the page. */
const minutes = async (page, count) => { for (let i = 0; i < count; i++) { await page.clock.runFor(60_000); await page.waitForTimeout(50); } };
/** The person looks at the page again. */
const look = (page) => page.evaluate(() => { document.dispatchEvent(new Event("visibilitychange")); });

test("the sign-in ends while text isn't saved: the page stays and says so, and saves under the next one", { skip, timeout: 60_000 }, async () => {
  await withDrive(async ({ page, box, show }) => {
    const field = page.locator(".textfield"), line = page.getByRole("alert");
    const dialogs = [];
    page.on("dialog", (dialog) => { dialogs.push(dialog.type()); void dialog.accept(); });
    await page.clock.install();
    await show("/edit/home/a.txt?text");
    await field.fill("mine");
    const url = page.url();
    box.signedIn = null;
    await minutes(page, 6);
    assert.deepEqual([page.url(), dialogs, await line.count()], [url, [], 1]);
    assert.match(await line.innerText(), /You are signed out\. Sign in again to go on saving\./);
    const [tab] = await Promise.all([page.context().waitForEvent("page"), page.getByRole("link", { name: "Sign in" }).click()]);
    assert.match(tab.url(), /\/auth\/sign-in\?next=%2F$/);
    await tab.close();
    // The person is back, with a new session: its token is taken, and Save writes.
    Object.assign(box, { signedIn: "p1", csrf: "y" });
    await look(page);
    await line.waitFor({ state: "detached" });
    await page.getByRole("button", { name: "Save" }).click();
    await state(page, "Saved");
    assert.equal(box.files["/home/a.txt"].toString(), "mine");
    // Someone else signs in: nothing is written, and the text is still there to be copied.
    await field.fill("mine too");
    box.signedIn = null;
    await minutes(page, 1);
    await line.waitFor();
    Object.assign(box, { signedIn: "p2", csrf: "z" });
    await page.getByRole("button", { name: "Save" }).click();
    await page.getByText("This file is no longer open here").waitFor();
    assert.deepEqual([await field.inputValue(), await line.count(), box.files["/home/a.txt"].toString(), dialogs], ["mine too", 1, "mine", []]);
    // With nothing unsaved the page goes to the sign-in as ever.
    Object.assign(box, { signedIn: "p1" });
    await show("/edit/home/a.txt?text");
    dialogs.length = 0;
    await field.waitFor();
    box.signedIn = null;
    await page.clock.runFor(60_000);
    await page.waitForURL(/\/auth\/sign-in/);
    assert.deepEqual(dialogs, []);
  });
});

test("the sign-in ends while a file is open in an app: the page and its frame stay, and saving goes on after the next one", { skip, timeout: 60_000 }, async () => {
  await withDrive(async ({ page, box, show }) => {
    const line = page.getByRole("alert");
    await page.clock.install();
    for (const [name, app] of [["plan.drawio", "Drawings"], ["a.docx", "office"]]) {
      Object.assign(box, { signedIn: "p1" });
      await show(`/edit/home/${name}?app=${app}`);
      const frame = page.frameLocator(".eframe iframe");
      await frame.locator("body").evaluate((body) => { body.dataset.mine = "yes"; });
      box.signedIn = null;
      await minutes(page, 6);
      await line.waitFor();
      assert.deepEqual([await line.count(), await frame.locator("body").getAttribute("data-mine")], [1, "yes"], app);
      assert.match(await line.innerText(), /You are signed out/);
      Object.assign(box, { signedIn: "p1", csrf: `${box.csrf}y` });
      await look(page);
      await line.waitFor({ state: "detached" });
      assert.equal(await frame.locator("body").getAttribute("data-mine"), "yes", app);
      if (app !== "Drawings") continue;
      await frame.locator("body").evaluate(() => window.say({ event: "save", xml: "<new/>" }));
      await state(page, "Saved");
      assert.equal(box.files["/home/plan.drawio"].toString(), "<new/>");
      // Someone else: what the app saves then is not written, and can be downloaded.
      Object.assign(box, { signedIn: "p2", csrf: "z" });
      await look(page);
      await page.getByText("This file is no longer open here").waitFor();
      await frame.locator("body").evaluate(() => window.say({ event: "save", xml: "<newer/>" }));
      await page.getByRole("button", { name: "Download your version" }).waitFor();
      assert.equal(box.files["/home/plan.drawio"].toString(), "<new/>");
    }
  }, { box: { files: { "/home/plan.drawio": Buffer.from("<a/>"), "/home/a.docx": Buffer.from("a") } } });
});

test("an office app that isn't there yet: the page says that it is starting, and opens the file by itself", { skip, timeout: 60_000 }, async () => {
  await withDrive(async ({ page, box, show }) => {
    const line = page.getByText("office is still starting. The file opens by itself.");
    box.asked = false;
    await page.clock.install();
    await show("/edit/home/a.docx?app=office");
    await page.frameLocator(".eframe iframe").getByText("office").waitFor();
    await page.clock.runFor(14_000);
    assert.deepEqual([await line.count(), box.frames], [0, 1]);
    const second = async () => { await page.clock.runFor(1_000); await page.waitForTimeout(20); };
    for (let i = 0; i < 20 && !await line.count(); i++) await second();
    assert.deepEqual([await line.count(), box.frames], [1, 1]);
    for (let i = 0; i < 60 && box.frames < 3; i++) await second();
    assert.deepEqual([await line.count(), box.frames], [1, 3]);
    box.asked = true;
    for (let i = 0; i < 10 && await line.count(); i++) await second();
    assert.equal(await line.count(), 0);
    await minutes(page, 5);
    assert.deepEqual([box.frames, await page.getByRole("alert").count()], [3, 0]);
  }, { box: { files: { "/home/a.docx": Buffer.from("a") } } });
});

test("an office app that hasn't said yet what it opens: the page says that it is starting, and opens the file once it has", { skip, timeout: 60_000 }, async () => {
  await withDrive(async ({ page, box, show }) => {
    const line = page.getByText("office is still starting. The file opens by itself.");
    box.silent = true;
    await page.clock.install();
    await show("/edit/home/a.docx?app=office");
    await line.waitFor();
    await page.clock.runFor(3_000);
    await page.waitForTimeout(50);
    assert.deepEqual([await page.getByRole("alert").count(), box.frames], [1, 0]);
    // The line stays until the app has the file.
    Object.assign(box, { silent: false, asked: false });
    await page.clock.runFor(3_000);
    await page.frameLocator(".eframe iframe").getByText("office").waitFor();
    await page.clock.runFor(6_000);
    assert.deepEqual([await line.count(), box.frames], [1, 1]);
    box.asked = true;
    await page.clock.runFor(6_000);
    await line.waitFor({ state: "detached" });
    assert.deepEqual([await page.getByRole("alert").count(), box.frames], [0, 1]);
    // Gone from the page, the file is not asked for any more.
    box.silent = true;
    await show("/edit/home/a.docx?app=office");
    await line.waitFor();
    await page.getByRole("button", { name: "Back" }).click();
    await page.locator('[data-entry="a.docx"]').waitFor();
    const asked = box.opens;
    await page.clock.runFor(30_000);
    await page.waitForTimeout(50);
    assert.equal(box.opens, asked);
  }, { box: { files: { "/home/a.docx": Buffer.from("a") }, apps: [app("office", ["docx"])] } });
});

test("someone else signs in while a file is open in an office app: the app is taken away, and Back shows their own files", { skip, timeout: 60_000 }, async () => {
  await withDrive(async ({ page, box, show }) => {
    await page.clock.install();
    await show("/files/home");
    await page.locator('[data-entry="a.docx"]').getByRole("button", { name: "a.docx" }).first().click();
    await page.frameLocator(".eframe iframe").getByText("office").waitFor();
    box.signedIn = null;
    await minutes(page, 1);
    await page.getByText("You are signed out").waitFor();
    Object.assign(box, { signedIn: "p2", csrf: "z" });
    await look(page);
    await page.getByText("This file is no longer open here").waitFor();
    assert.equal(await page.locator("iframe[name^=drive-open]").count(), 0);
    await page.evaluate(() => { window.mine = true; });
    await page.goBack();
    await page.locator('[data-entry="a.docx"]').waitFor();
    assert.equal(await page.evaluate(() => window.mine), undefined);
  }, { box: { files: { "/home/a.docx": Buffer.from("a") }, apps: [app("office", ["docx"])] } });
});

test("an old Windows file: how to read it can be picked, and a letter it lacks is saved as UTF-8 on request", { skip, timeout: 60_000 }, async () => {
  const privet = Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]);
  await withDrive(async ({ page, box, show }) => {
    const field = page.locator(".textfield");
    await show("/edit/home/old.txt?text");
    await field.waitFor();
    await page.locator(".encoding select").selectOption("windows-1251");
    assert.equal(await field.inputValue(), "Привет");
    await field.press("Control+End");
    await page.keyboard.type("!");
    await page.keyboard.press("Control+s");
    await state(page, "Saved");
    assert.deepEqual(box.files["/home/old.txt"], Buffer.concat([privet, Buffer.from("!")]));
    await field.press("Control+End");
    await page.keyboard.insertText("你");
    await page.keyboard.press("Control+s");
    await page.getByRole("alert").getByText("你").waitFor();
    assert.equal(box.files["/home/old.txt"].length, 7);
    // The sign-in had ended, a while ago: it is saved so once someone is signed in again.
    Object.assign(box, { signedIn: null, over: true });
    await page.getByRole("button", { name: "Save as UTF-8" }).click();
    await page.getByText("You are signed out").waitFor();
    box.signedIn = "p1";
    await look(page);
    await state(page, "Saved");
    assert.equal(box.files["/home/old.txt"].toString(), "Привет!你");
    // It can be read as what it is now, and is written back whole.
    const read = page.locator(".encoding select");
    assert.equal(await read.inputValue(), "utf-8");
    await read.selectOption("windows-1252");
    assert.notEqual(await field.inputValue(), "Привет!你");
    await read.selectOption("utf-8");
    assert.equal(await field.inputValue(), "Привет!你");
  }, { box: { files: { "/home/old.txt": privet } } });
});

test("the sidebar opens in place by mouse and keys, stays so, and a branch that fails can be tried again", { skip, timeout: 60_000 }, async () => {
  await withDrive(async ({ page, box, show }) => {
    await show("/recent");
    const link = (name) => page.locator(`.dside a[title="${name}"]`);
    await page.getByRole("button", { name: "Folders in Home" }).click();
    await link("Docs").waitFor();
    assert.match(page.url(), /\/recent$/, "the arrow only opens the branch");
    // By keys: down to Docs, right opens it, right again goes in, left goes up and closes.
    await link("Home").focus();
    await page.keyboard.press("ArrowRight");
    assert.equal(await focused(page), "Docs");
    await page.keyboard.press("ArrowRight");
    await link("2026").waitFor();
    await page.keyboard.press("ArrowRight");
    assert.equal(await focused(page), "2026");
    await page.keyboard.press("ArrowLeft");
    assert.equal(await focused(page), "Docs");
    await page.keyboard.press("End");
    assert.equal(await focused(page), "Trash");
    // It is as it was after a reload; the way to the open folder is open without that.
    await page.reload();
    await link("2026").waitFor();
    await page.getByRole("button", { name: "Folders in Home" }).click();
    await link("Docs").waitFor({ state: "detached" });
    await show("/files/home/Docs/2026");
    await link("2026").and(page.locator('[aria-current="page"]')).waitFor();
    assert.equal(await page.locator(".dside [aria-current]").count(), 1);
    await page.getByRole("button", { name: "Folders in Apps" }).click();
    await page.getByRole("button", { name: "Folders in Cloud" }).click();
    await link("Notes").waitFor();
    // A folder that can't be read says so in its place.
    box.down = "/movies";
    await page.getByRole("button", { name: "Folders in Movies" }).click();
    const failed = page.locator(".dside [role=alert]");
    await failed.waitFor();
    box.down = "";
    await failed.getByRole("button", { name: "Try again" }).click();
    await link("Old").waitFor();
  });
});

test("the sidebar's order: by its menu with the new place read out, by dragging, and back to the usual one", { skip, timeout: 60_000 }, async () => {
  await withDrive(async ({ page, box, show }) => {
    await show("/recent");
    const usual = ["home", "with-me", "recent", "starred", "apps", "library", "trash"];
    assert.deepEqual(await order(page), usual);
    // By keyboard: the row's menu, Move up; the menu's button keeps the focus for the next step.
    const menu = page.getByRole("button", { name: "Move Recent" });
    await menu.focus();
    await page.keyboard.press("Enter");
    assert.deepEqual(await rows(page), ["Move up", "Move down"]);
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => /2/.test(document.querySelector(".dside > [role=status]")?.textContent ?? ""));
    assert.deepEqual((await order(page)).slice(0, 3), ["home", "recent", "with-me"]);
    assert.ok(await menu.evaluate((button) => button === document.activeElement), "the focus is lost");
    // Dragging: Trash above Home; a Library folder within the Library, and never out of it.
    const row = (key) => page.locator(`[data-side="${key}"] > .nrow`);
    await row("entries:trash").dragTo(row("entries:home"), { targetPosition: { x: 40, y: 4 } });
    assert.equal((await order(page))[0], "trash");
    await row("library:books").dragTo(row("library:movies"), { targetPosition: { x: 40, y: 4 } });
    assert.deepEqual(await order(page, "library"), ["books", "movies", "music"]);
    await row("library:music").dragTo(row("entries:starred"), { targetPosition: { x: 40, y: 4 } });
    assert.deepEqual(await order(page, "library"), ["books", "movies", "music"]);
    assert.equal((await order(page)).length, usual.length);
    // The box has it: the same after a reload.
    for (let tries = 0; box.orders < 3 && tries < 50; tries++) await page.waitForTimeout(50);
    assert.equal(box.orders, 3);
    await page.reload();
    await page.locator('[data-side="library:books"]').waitFor();
    assert.deepEqual(await order(page), ["trash", "home", "recent", "with-me", "starred", "apps", "library"]);
    assert.deepEqual(await order(page, "library"), ["books", "movies", "music"]);
    await menu.focus();
    await page.keyboard.press("Enter");
    await page.getByRole("menuitem", { name: "Usual order" }).click();
    await page.waitForFunction(() => document.querySelector("[data-side]").dataset.side === "entries:home");
    assert.deepEqual([await order(page), await order(page, "library")], [usual, ["movies", "music", "books"]]);
    for (let tries = 0; box.orders < 4 && tries < 50; tries++) await page.waitForTimeout(50);
    assert.deepEqual(box.order, { entries: [], library: [] });
    // Two moves in a row that Drive can't keep: the order it has is shown again.
    box.refuse = 2;
    await menu.focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    for (let tries = 0; box.refuse && tries < 50; tries++) await page.waitForTimeout(50);
    assert.equal(box.refuse, 0);
    await page.waitForFunction((want) => [...document.querySelectorAll('[data-side^="entries:"]')].map((row) => row.dataset.side.split(":").pop()).join() === want, usual.join());
  });
});

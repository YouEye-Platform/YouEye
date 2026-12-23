// Older versions in a real browser, over the built pages and a stand-in for Drive's API: a file's versions from its menu
// and one restored; a folder as it was, one step earlier, the address and Back keeping the time; a late answer that
// does not replace the time picked after it; a file that is gone brought back and shown in its folder.
// YOUEYE_BROWSER_TEST=1 node --test tests/drive-older.browser.mjs   (skips without it; SHOTS=<folder> keeps screenshots)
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
const TYPES = { ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".html": "text/html" };
const at = (hours) => new Date(Date.now() - hours * 3600_000).toISOString();
const file = (name, size, hours) => ({ name, dir: false, size, modified: at(hours) });
const folder = (name, items) => ({ name, dir: true, size: 0, modified: at(200), items });
const TIMES = [["drive-3", 1], ["drive-2", 2], ["drive-1", 74]];
const times = (dir, size = 0) => TIMES.map(([name, hours]) => ({ at: name, time: at(hours), dir, size, modified: at(hours) }));

async function withDrive(run) {
  const { chromium } = createRequire(join(root, "package.json"))("@playwright/test");
  const web = mkdtempSync(join(tmpdir(), "drive-web-"));
  const box = {
    language: "en", restored: [], slow: "", release: null,
    now: [folder("Trips", 3), file("Budget.xlsx", 48_200, 0.5), file("Letter.txt", 2_300, 5)],
    was: { "drive-3": [folder("Trips", 3), file("Budget.xlsx", 47_900, 3), file("Letter.txt", 2_300, 5)],
      "drive-2": [folder("Trips", 3), file("Budget.xlsx", 47_900, 3), file("Letter.txt", 2_300, 5)],
      "drive-1": [folder("Trips", 2), file("Budget.xlsx", 31_000, 90), file("Letter.txt", 1_100, 400), file("Rental contract.pdf", 812_000, 900)] },
  };
  const me = () => ({ person: { id: "p1", username: "anna", name: "Anna", admin: false }, language: box.language, csrf: "x", site_name: "The Millers", dashboard: "http://localhost:1",
    places: [{ root: "home", kind: "home", name: "Home", used_bytes: 48_000_000, limit_bytes: 50_000_000_000, mounted: true, versions: true },
      { root: "books", kind: "library", id: "books", icon: "book", name: "Books", level: "view", members: [{ id: "p1", name: "Anna", me: true }, { id: "p2", name: "Tom" }], mounted: true, versions: true }],
    apps: [], connect: { domain: "x", smb: "smb://box.example.test/Box", windows: "\\\\box.example.test\\Box", webdav: "https://drive.example.test/dav", login: "anna" }, trash_days: 30, max_piece: 1 << 20 });
  let browser;
  const server = createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, "http://localhost");
    const json = (value, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    if (pathname === "/api/me" || pathname === "/api/header") return json(me());
    if (pathname === "/api/open") return json({ apps: [], defaults: {} });
    if (pathname === "/api/stars") return json({ partial: false, more: false, entries: [] });
    if (pathname === "/api/files") return json({ path: "/home", entries: box.now });
    if (pathname === "/api/shares") return json({ people: [], mine: [], with_me: [] });
    if (pathname === "/api/devices") return json({ devices: [] });
    if (pathname === "/api/trash") return json({ items: [], keep_days: 30 });
    if (pathname === "/api/delete") return json({ results: [{ path: "/home/Letter.txt" }] });
    if (pathname === "/api/versions") return json({ versions: times(!/\.\w+$/.test(searchParams.get("path")), 31_000) });
    if (pathname === "/api/versions/files") {
      if (box.slow === searchParams.get("at")) await new Promise((done) => { box.release = done; });
      return json({ entries: box.was[searchParams.get("at")] });
    }
    if (pathname === "/api/versions/restore") {
      let body = "";
      for await (const piece of req) body += piece;
      const asked = JSON.parse(body);
      box.restored.push(asked);
      const name = asked.path.split("/").pop();
      if (box.now.some((entry) => entry.name === name && entry.dir)) return json({ path: `${asked.path} (2)`, replaced: false });
      const replaced = box.now.some((entry) => entry.name === name);
      box.now = [...box.now.filter((entry) => entry.name !== name), box.was[asked.at].find((entry) => entry.name === name)];
      return json({ path: asked.path, replaced });
    }
    if (pathname.startsWith("/api/")) return json({});
    const asset = join(web, pathname);
    const send = pathname !== "/" && existsSync(asset) && extname(asset) ? asset : join(web, "index.html");
    res.setHeader("Content-Type", TYPES[extname(send)] ?? "application/octet-stream");
    createReadStream(send).pipe(res);
  });
  try {
    execFileSync(process.execPath, [join(root, "scripts/build-drive-web.mjs"), web], { stdio: "inherit" });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
    const errors = [];
    const open = async (options = {}) => {
      const page = await browser.newPage({ viewport: { width: 1200, height: 760 }, serviceWorkers: "block", ...options });
      page.setDefaultTimeout(8000);
      page.on("pageerror", (error) => errors.push(error.message));
      const shot = async (name) => { if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) }); };
      const show = (path) => page.goto(`http://127.0.0.1:${server.address().port}${path}`);
      return { page, shot, show };
    };
    await run({ box, open });
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    server.close();
    server.closeAllConnections();
    rmSync(web, { recursive: true, force: true });
  }
}

test("Older versions: a file's, and a folder as it was", { skip, timeout: 90_000 }, async () => {
  await withDrive(async ({ box, open }) => {
    const { page, shot, show } = await open();
    await show("/files/home");
    await page.getByRole("button", { name: "Actions for Budget.xlsx" }).click();
    await shot("menu-desktop");
    await page.getByRole("menuitem", { name: "Older versions" }).click();
    const dialog = page.getByRole("dialog", { name: "Older versions of “Budget.xlsx”" });
    await dialog.getByRole("listitem").nth(2).waitFor();
    assert.equal(await dialog.getByRole("listitem").count(), 3);
    await shot("versions-desktop");
    await dialog.getByRole("button", { name: /^Restore the version from/ }).nth(1).click();
    await dialog.waitFor({ state: "detached" });
    assert.deepEqual(box.restored.pop(), { path: "/home/Budget.xlsx", at: "drive-2" });
    await page.getByText("The one before is in the trash.").waitFor();

    // From the folder bar: the newest time, then one step earlier each.
    await page.getByRole("button", { name: "See as it was" }).click();
    const gone = page.getByText("Rental contract.pdf");
    await page.getByRole("button", { name: "Restore: Letter.txt" }).waitFor();
    assert.equal(await gone.count(), 0);
    await page.getByRole("button", { name: "Earlier" }).click();
    await page.getByRole("button", { name: "Earlier" }).click();
    await gone.waitFor();
    assert.ok(page.url().endsWith("/versions/home?at=drive-1"), page.url());
    assert.ok(await page.getByRole("button", { name: "Earlier" }).isDisabled());
    assert.equal(await page.getByText("Not in this folder now").count(), 1);
    await shot("folder-desktop");

    // An answer that comes late does not replace the time picked after it.
    box.slow = "drive-2";
    await page.getByLabel("As it was").selectOption("drive-2");
    while (!box.release) await new Promise((done) => setTimeout(done, 20));
    await page.getByLabel("As it was").selectOption("drive-1");
    box.release();
    await page.waitForTimeout(200);
    assert.equal(await gone.count(), 1);
    box.slow = "";

    // Into a folder and back, at the same time; steps in time are no pages of their own.
    await page.getByRole("button", { name: "Trips", exact: true }).click();
    await page.waitForURL("**/versions/home/Trips?at=drive-1");
    await page.goBack();
    await page.waitForURL("**/versions/home?at=drive-1");
    await gone.waitFor();

    // A folder comes back beside the one there now; a file that is gone comes back to its place.
    await page.getByRole("button", { name: "Restore: Trips" }).click();
    await page.getByText("back as “Trips (2)”").waitFor();
    await page.getByRole("button", { name: "Restore: Rental contract.pdf" }).click();
    await page.getByText("Restored “Rental contract.pdf”").waitFor();
    assert.equal(await page.getByText("Not in this folder now").count(), 0);
    await page.getByRole("button", { name: "Show in folder" }).click();
    await page.waitForURL("**/files/home");
    await page.locator('tr.sel[data-entry="Rental contract.pdf"]').waitFor();
    await page.goBack();
    await page.waitForURL("**/versions/home?at=drive-1");
    await page.getByRole("button", { name: "Back to now" }).click();
    await page.waitForURL("**/files/home");
    await page.getByRole("button", { name: "Actions for Letter.txt" }).click();
    await page.getByRole("menuitem", { name: "Delete" }).click();
    await page.getByText("Its older versions stay too").waitFor();
    await shot("deleted-desktop");
    await show("/trash");
    await page.getByText("Where Drive keeps older versions").waitFor();
    await shot("trash-desktop");
    await page.getByRole("button", { name: "Connect your computer" }).click();
    await page.getByRole("tab", { name: "Windows" }).click();
    await page.getByText("Previous Versions").waitFor();
    await shot("connect-desktop");
    await page.close();
  });
});

test("Older versions on a phone, and where the person may only look", { skip, timeout: 90_000 }, async () => {
  await withDrive(async ({ box, open }) => {
    for (const [name, language, colorScheme] of [["phone", "en", "light"], ["phone-de-dark", "de", "dark"]]) {
      box.language = language;
      const { page, shot, show } = await open({ viewport: { width: 390, height: 780 }, hasTouch: true, isMobile: true, colorScheme });
      const fits = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "wider than the phone");
      await show("/files/home");
      await page.locator(".ptitle .ib").last().click();
      await shot(`${name}-more`);
      await page.locator(".sheet-row", { hasText: language === "en" ? "See as it was" : "Früheren Stand ansehen" }).click();
      await page.locator(".times select").selectOption("drive-1");
      await page.getByText("Rental contract.pdf").waitFor();
      await fits();
      await shot(`${name}-folder`);
      await page.locator(".prows li").last().locator(".ib").click();
      assert.equal(await page.getByRole("menuitem").count(), 2);
      await page.keyboard.press("Escape");
      await show("/files/home");
      await page.locator('[data-entry="Budget.xlsx"] .ib').click();
      await page.getByRole("menuitem", { name: language === "en" ? "Older versions" : "Ältere Versionen" }).click();
      await page.locator(".vlist li").first().waitFor();
      await fits();
      await shot(`${name}-versions`);
      await show("/versions/books?at=drive-1");
      await page.locator(".prows li").last().locator(".ib").click();
      assert.equal(await page.getByRole("menuitem").count(), 1);
      await page.close();
    }
  });
});

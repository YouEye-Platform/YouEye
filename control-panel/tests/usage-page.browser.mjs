// Settings → System → Usage in a real browser, inside the real Settings shell with the panel's CSS and compiler: by
// keys, by finger, back and forth, and while things change under it.
// YOUEYE_BROWSER_TEST=1 node --test tests/usage-page.browser.mjs   (skips without it)
// Requires the lockfile-pinned Playwright browser. This is not installed acceptance.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { options, withUsage } from "./helpers/usage-page.mjs";

const BASE = "/settings/system/usage";
const rows = (page) => page.locator("tbody tr.border-t td:first-child a").allTextContents();
const at = (page) => page.evaluate(() => location.pathname);
const heading = (page, text) => page.locator("h1", { hasText: text }).waitFor();
const back = (page) => page.locator("a", { hasText: /./ }).filter({ has: page.locator("svg.lucide-chevron-left") });

test("Usage in a browser", options, async (t) => {
  await withUsage(async ({ box, open, situation }) => {
    const usual = () => { situation("usual"); box.hook = null; box.calls.length = 0; };

    await t.test("by keys: a column sorts and says so, a row folds out and in", async () => {
      usual();
      const page = await open();
      await page.getByText("Vaultwarden").waitFor();
      assert.deepEqual((await rows(page)).slice(0, 2), ["Immich", "YouEye itself"]);
      await page.getByRole("button", { name: "Storage", exact: true }).focus();
      await page.keyboard.press("Enter");
      assert.equal(await page.getByRole("columnheader", { name: "Storage", exact: true }).getAttribute("aria-sort"), "descending");
      assert.equal(await page.locator("[aria-sort]").count(), 1);
      assert.deepEqual((await rows(page)).slice(0, 3), ["Immich", "Nextcloud", "YouEye itself"]);
      await page.getByRole("button", { name: "App", exact: true }).focus();
      await page.keyboard.press("Space");
      assert.equal(await page.getByRole("columnheader", { name: "App", exact: true }).getAttribute("aria-sort"), "ascending");
      assert.equal((await rows(page))[0], "Home Assistant");

      const fold = page.getByRole("button", { name: "Containers of Immich" });
      await fold.focus();
      await page.keyboard.press("Enter");
      assert.equal(await fold.getAttribute("aria-expanded"), "true");
      await page.getByRole("link", { name: "Machine learning" }).waitFor();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Tab");
      assert.equal(await page.evaluate(() => document.activeElement.textContent), "Main app", "its name, then its containers");
      await fold.focus();
      await page.keyboard.press("Space");
      assert.equal(await fold.getAttribute("aria-expanded"), "false");
      assert.equal(await page.getByRole("link", { name: "Machine learning" }).count(), 0);
      await page.context().close();
    });

    await t.test("rows keep their places while the numbers move; another column orders them anew", async () => {
      usual();
      const page = await open();
      await page.getByText("Vaultwarden").waitFor();
      const before = await rows(page);
      const made = box.made.report;
      box.made.report = (...asked) => { const report = made(...asked); Object.assign(report.groups.find((group) => group.id === "vaultwarden"), { cpu: 80 }); return report; };
      await page.locator("tr", { hasText: "Vaultwarden" }).getByText("80%").waitFor({ timeout: 8_000 });
      assert.deepEqual(await rows(page), before);
      await page.getByRole("button", { name: "Memory", exact: true }).click();
      await page.getByRole("button", { name: "Processor", exact: true }).click();
      assert.equal((await rows(page))[0], "Vaultwarden");
      await page.context().close();
    });

    await t.test("a hidden page reads nothing", async () => {
      usual();
      const page = await open();
      await page.getByText("Vaultwarden").waitFor();
      await page.evaluate(() => { Object.defineProperty(document, "hidden", { configurable: true, get: () => true }); document.dispatchEvent(new Event("visibilitychange")); });
      await page.waitForTimeout(300);
      box.calls.length = 0;
      await page.waitForTimeout(6_000);
      assert.deepEqual(box.calls, []);
      await page.evaluate(() => { delete document.hidden; document.dispatchEvent(new Event("visibilitychange")); });
      await page.waitForTimeout(300);
      assert.ok(box.calls.includes("GET /api/usage"), "and goes on when it is looked at again");
      await page.context().close();
    });

    await t.test("Back names where it goes, once, and leads container, app, Usage, System; the browser's Back and a reload stay right", async () => {
      usual();
      const page = await open();
      await page.getByRole("button", { name: "Month" }).click();
      await page.getByRole("link", { name: "Immich", exact: true }).click();
      await heading(page, "Immich");
      assert.equal(await page.getByRole("button", { name: "Month" }).getAttribute("aria-pressed"), "true", "the period stays");
      await page.getByRole("link", { name: "Machine learning" }).click();
      await heading(page, "Immich: Machine learning");
      assert.equal(await at(page), `${BASE}/immich/app-immich-machine-learning`);
      assert.deepEqual(await back(page).allTextContents(), ["Immich"]);
      await page.reload();
      await heading(page, "Immich: Machine learning");
      await page.waitForFunction(() => document.querySelector("svg.lucide-chevron-left")?.closest("a")?.textContent === "Immich");
      await page.goBack();
      await heading(page, /^Immich$/);
      assert.equal(await at(page), `${BASE}/immich`);
      assert.deepEqual(await back(page).allTextContents(), ["Usage"]);
      await back(page).click();
      await heading(page, "Usage");
      assert.equal(await at(page), BASE);
      assert.deepEqual(await back(page).allTextContents(), ["System"]);
      await back(page).click();
      assert.equal(await at(page), "/settings/system");
      await page.goBack();
      await heading(page, "Usage");
      await page.context().close();
    });

    await t.test("YouEye itself, its parts and a container of nobody's lead back by name; one address for an app with one container", async () => {
      situation("unknown");
      let page = await open("/_youeye/youeye-caddy");
      await heading(page, "Caddy");
      await page.waitForFunction(() => document.querySelector("svg.lucide-chevron-left")?.closest("a")?.textContent === "YouEye itself");
      await page.context().close();
      page = await open("/_other/default/test-debian");
      await heading(page, "test-debian");
      assert.deepEqual(await back(page).allTextContents(), ["Usage"]);
      await page.context().close();
      page = await open("/jellyfin/app-jellyfin");
      await page.waitForFunction((path) => location.pathname === path, `${BASE}/jellyfin`);
      await heading(page, /^Jellyfin$/);
      await page.context().close();
      for (const nowhere of ["/nothing", "/immich/app-jellyfin", "/_other/default", "/immich/a/b/c"]) {
        page = await open(nowhere);
        await page.getByText("There is no such page").waitFor();
        await page.getByRole("link", { name: "Go to Usage" }).click();
        await page.getByText("Vaultwarden").waitFor();
        await page.context().close();
      }
    });

    await t.test("an app that is removed, and a container that is replaced, while their page is open", async () => {
      usual();
      const page = await open("/immich/app-immich-cache");
      await heading(page, "Immich: Cache");
      const { inventory } = box.made;
      inventory.containers.splice(inventory.containers.findIndex((entry) => entry.name === "app-immich-cache"), 1);
      await page.getByText("Immich: Cache is gone. It was removed or replaced while this page was open.").waitFor({ timeout: 8_000 });
      await page.context().close();
      usual();
      const own = await open("/vaultwarden");
      await heading(own, "Vaultwarden");
      box.made.inventory.containers = box.made.inventory.containers.filter((entry) => entry.appId !== "vaultwarden");
      box.made.inventory.apps = box.made.inventory.apps.filter((app) => app.id !== "vaultwarden");
      const made = box.made.report;
      box.made.report = (...asked) => { const report = made(...asked); report.groups = report.groups.filter((group) => group.id !== "vaultwarden"); return report; };
      await own.getByText("Vaultwarden is gone.").waitFor({ timeout: 8_000 });
      await own.context().close();
    });

    await t.test("a restart asks first, keeps the keyboard, says it runs and when it is over", async () => {
      usual();
      const page = await open("/_youeye/youeye-postgres");
      const button = page.getByRole("button", { name: "Restart", exact: true });
      await button.focus();
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog", { name: "Restart Shared database?" });
      await dialog.getByText("YouEye, Nextcloud, and Paperless-ngx stop working for about a minute.").waitFor();
      const focused = () => page.evaluate(() => document.activeElement.textContent);
      assert.equal(await focused(), "Cancel");
      await page.keyboard.press("Tab");
      assert.equal(await focused(), "Restart");
      await page.keyboard.press("Tab");
      assert.equal(await focused(), "Cancel", "the keyboard stays in the dialog");
      await page.keyboard.press("Escape");
      assert.equal(await dialog.count(), 0);
      assert.equal(await focused(), "Restart", "and comes back to where it was");
      assert.deepEqual(box.calls.filter((call) => call.startsWith("POST")), []);

      let answer;
      const answered = new Promise((resolve) => { answer = resolve; });
      box.hook = (method) => (method === "POST" ? answered : null);
      await page.keyboard.press("Enter");
      await dialog.getByRole("button", { name: "Restart" }).click();
      await page.getByText("Restarting…").waitFor();
      assert.equal(await button.isDisabled(), true);
      box.made.find("youeye-postgres").since = new Date().toISOString();
      answer([{ success: true }, 200]);
      await page.getByText("Running for a few seconds").waitFor({ timeout: 8_000 });
      assert.equal(await button.isEnabled(), true);
      assert.deepEqual(box.calls.filter((call) => call.startsWith("POST")), ["POST /api/containers/default/youeye-postgres/restart"]);

      box.hook = (method) => (method === "POST" ? [{ error: "Another operation is in progress", code: "operation_in_progress" }, 409] : null);
      await button.click();
      await dialog.getByRole("button", { name: "Restart" }).click();
      await page.getByText("An update, a backup or another change is running. Try again when it is done.").waitFor();
      await page.context().close();
    });

    await t.test("Summary, Network and Log by keys; a log is text, is read again and comes along as a file", async () => {
      usual();
      box.log = '<img src=x onerror="document.title=1">\n<b>bold</b>\n';
      const page = await open("/jellyfin");
      await page.getByRole("tab", { name: "Summary" }).focus();
      await page.keyboard.press("ArrowRight");
      await page.getByText("https://jellyfin.box.example").waitFor();
      assert.equal(await page.getByRole("tab", { name: "Network" }).getAttribute("aria-selected"), "true");
      await page.keyboard.press("End");
      const log = page.locator("pre");
      await log.waitFor();
      assert.equal(await log.textContent(), box.log);
      assert.equal(await log.locator("img, b").count(), 0);
      const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download" }).click()]);
      assert.equal(await readFile(await download.path(), "utf8"), box.log);
      assert.match(download.suggestedFilename(), /^app-jellyfin.*\.(log|txt)$/);
      box.log = "one more line\n";
      await page.getByRole("button", { name: "Refresh" }).click();
      await page.getByText("one more line").waitFor();
      box.hook = (_method, path) => (path.endsWith("/log") ? [{ error: "away" }, 502] : null);
      await page.getByRole("button", { name: "Refresh" }).click();
      await page.getByText("The log can't be read right now.").waitFor();
      assert.equal(await page.getByText("one more line").count(), 1, "what was read stays");
      await page.keyboard.press("Home");
      await page.context().close();
      box.log = "";
    });

    await t.test("a log that can't be shown says why", async () => {
      usual();
      for (const [answer, said] of [[{ available: false, text: "" }, "This box can't show logs yet"], [{ available: true, reason: "no-log", text: "" }, "There is no log for this container"],
        [{ available: true, reason: "stopped", text: "" }, "It is stopped, and its log can't be read"], [{ available: true, reason: "unreadable", text: "" }, "The log can't be read right now"], [{ available: true, text: "" }, "It has written nothing yet"]]) {
        box.hook = (_method, path) => (path.endsWith("/log") ? [answer, 200] : null);
        const page = await open("/jellyfin");
        await page.getByRole("tab", { name: "Log" }).click();
        await page.getByText(said).waitFor();
        await page.context().close();
      }
    });

    await t.test("a chart is read by keys, by pointer and by finger", async () => {
      usual();
      const page = await open("/immich");
      await page.getByRole("button", { name: "Day" }).click();
      const chart = page.getByRole("slider", { name: "Processor of Immich, the last 24 hours" });
      await chart.focus();
      const newest = await chart.getAttribute("aria-valuetext");
      await page.keyboard.press("ArrowLeft");
      assert.notEqual(await chart.getAttribute("aria-valuetext"), newest);
      await page.keyboard.press("Home");
      assert.equal(await chart.getAttribute("aria-valuenow"), "0");
      assert.match(await chart.getAttribute("aria-valuetext"), /, (under 1%|\d+%)$/);
      const tip = page.locator("figure > div[aria-hidden]");
      assert.equal(await tip.count(), 1);
      await page.keyboard.press("Escape");
      assert.equal(await tip.count(), 0);
      const place = await chart.boundingBox();
      await page.mouse.move(place.x + place.width / 2, place.y + 40);
      await tip.waitFor();
      await page.context().close();

      const phone = await open("/immich", { width: 390, height: 844, touch: true });
      await phone.getByRole("button", { name: "Day" }).tap();
      await phone.getByRole("slider", { name: /^Processor/ }).tap();
      await phone.locator("figure > div[aria-hidden]").waitFor();
      await phone.locator("h1").tap();
      assert.equal(await phone.locator("figure > div[aria-hidden]").count(), 0);
      await phone.context().close();
    });

    await t.test("a first reading that fails, a later one that fails, and the way back", async () => {
      usual();
      box.hook = (_method, path) => (path === "/api/containers" ? [{ error: "away" }, 502] : null);
      const page = await open();
      await page.getByText("The numbers can't be read right now. This page tries again by itself.").waitFor();
      box.hook = null;
      await page.getByRole("button", { name: "Try again" }).click();
      await page.getByText("Vaultwarden").waitFor();
      box.hook = (_method, path) => (path === "/api/usage" ? [{ error: "away" }, 502] : null);
      await page.getByText("These are from").waitFor({ timeout: 8_000 });
      assert.equal(await page.getByText("Vaultwarden").count(), 1);
      box.hook = null;
      await page.getByText("These are from").waitFor({ state: "detached", timeout: 8_000 });
      await page.context().close();
    });
  });
});

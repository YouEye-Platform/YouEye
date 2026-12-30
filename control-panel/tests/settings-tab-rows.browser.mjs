// The rows of tabs in Settings (an app's page, Network, a container's page, connecting an agent) in a real browser that always shows
// its scrollbars: a row has nothing to scroll up and down, scrolls sideways on a narrow screen, by hand and by keys,
// and the line under the chosen tab lies whole over the row's own.
// YOUEYE_BROWSER_TEST=1 node --test tests/settings-tab-rows.browser.mjs   (skips without it)
// Requires the lockfile-pinned Playwright browser. This is not installed acceptance.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { options, withUsage } from "./helpers/usage-page.mjs";

const [en, de] = await Promise.all(["en", "de"].map(async (locale) => JSON.parse(await readFile(new URL(`../messages/${locale}.json`, import.meta.url), "utf8")).agentAccess));

/** A folder for pictures of the rows, to look at: YOUEYE_SCREENSHOTS=<folder>. */
const pictures = process.env.YOUEYE_SCREENSHOTS;
const app = { id: "immich", displayName: "Immich", description: "Photos", icon: "Package", category: "user", type: "docker-lxd", containers: [{ name: "immich", status: "running" }],
  status: "running", enabled: true, desiredState: "running", updateAvailable: true, version: "1.0", hasSettingsPanel: true };
const pages = { app: "/settings/apps/immich", network: "/settings/network", usage: "/immich/app-immich-cache", agent: "/settings/keys" };
const agents = { address: "https://home.example/mcp", siteName: "Millhouse", certificate: { kind: "public" }, admin: false, server: null, scopes: ["apps:read"], keyScopes: ["apps:read"], keyDays: [30], agents: [], keys: [], apps: [] };
const row = (page) => page.locator("main [role=tablist]");

/** What the row looks like at its lower edge, read from the picture: the colours of its lowest lines of pixels, under
 *  `tab` and beside it. */
async function edge(page, tab) {
  const [bar, box] = [await row(page).boundingBox(), await tab.boundingBox()];
  const shot = await page.screenshot({ clip: { x: bar.x, y: box.y, width: bar.width, height: box.height } });
  return page.evaluate(async ({ png, from, to }) => {
    const image = new Image();
    image.src = `data:image/png;base64,${png}`;
    await image.decode();
    const canvas = Object.assign(document.createElement("canvas"), { width: image.width, height: image.height });
    const context = canvas.getContext("2d");
    context.drawImage(image, 0, 0);
    const line = (up, left, right) => {
      const { data } = context.getImageData(left, image.height - up, right - left, 1);
      return [...new Set(Array.from({ length: right - left }, (_, x) => data.slice(x * 4, x * 4 + 3).join()))];
    };
    // A pixel at each end of the tab is left out: where it ends need not be a whole one.
    const [left, right] = [Math.max(0, Math.ceil(from)), Math.min(image.width, Math.floor(to))];
    const beside = (up) => (left > 2 ? line(up, 0, left - 1) : line(up, right + 1, image.width));
    return { under: [line(1, left + 1, right - 1), line(2, left + 1, right - 1)], beside: beside(1), above: beside(3) };
  }, { png: shot.toString("base64"), from: box.x - bar.x, to: box.x + box.width - bar.x });
}

test("the rows of tabs in Settings", options, async (t) => {
  if (pictures) await mkdir(pictures, { recursive: true });
  // Without this Playwright hides every scrollbar.
  await withUsage(async ({ box, open }) => {
    box.hook = (method, path) => (path.endsWith("/apps/unified") ? [{ apps: [app] }] : path.endsWith("/apps/drawer") ? [{ apps: [] }] : path === "/settings/api/agents" ? [agents] : undefined);
    for (const [name, path] of Object.entries(pages)) {
      await t.test(name, async () => {
        for (const look of ["en-light", "en-dark", "de-light"]) await Promise.all([390, 820, 960, 1440].map(async (width) => {
          const at = `${name}, ${look} at ${width} px`;
          const page = await open(path, { width, look });
          page.setDefaultTimeout(8_000);
          if (name === "agent") {
            await page.getByRole("button", { name: look.startsWith("de") ? de.connect : en.connect }).and(page.locator(":enabled")).click();
            await page.locator("[role=dialog] summary").click();
          }
          await row(page).waitFor();
          await page.evaluate(() => document.fonts.ready);
          const chosen = row(page).locator("[aria-selected=true]");
          const sizes = () => row(page).evaluate((element) => ({ up: element.scrollHeight - element.clientHeight, bar: element.offsetWidth - element.clientWidth, side: element.scrollWidth - element.clientWidth }));
          const first = await sizes();
          assert.deepEqual([first.up, first.bar], [0, 0], `${at}: nothing to scroll up and down`);
          await row(page).evaluate((element) => { element.scrollTop = 9; });
          assert.equal(await row(page).evaluate((element) => element.scrollTop), 0, at);
          if (pictures) await page.screenshot({ path: join(pictures, `${name}-${look}-${width}.png`) });
          const whole = (lines, where) => {
            assert.equal(lines.under[0].length, 1, `${where}: one colour under the chosen tab`);
            assert.deepEqual(lines.under[0], lines.under[1], `${where}: its line is two pixels high`);
            assert.equal(lines.beside.length, 1, `${where}: the row's own line has no gap`);
            assert.notDeepEqual(lines.beside, lines.under[0], where);
            assert.notDeepEqual(lines.beside, lines.above, `${where}: and it is there, one pixel high`);
          };
          // The tabs for connecting an agent fold into lines in their narrow dialog: the first is then not at the row's edge.
          const folded = await row(page).evaluate((element) => element.firstElementChild.offsetTop !== element.lastElementChild.offsetTop);
          assert.ok(!folded || name === "agent", at);
          if (!folded) whole(await edge(page, chosen), at);

          const last = row(page).getByRole("tab").last();
          const seen = () => last.evaluate((tab) => { const [one, all] = [tab.getBoundingClientRect(), tab.parentElement.getBoundingClientRect()]; return one.right <= all.right + 1 && one.left >= all.left - 1; });
          if (width === 390 && (name === "app" || name === "network")) assert.ok(first.side > 15, `${at}: more tabs than fit`);
          // A row that is too long only by the width of the page's own scrollbar, which comes after the first layout:
          // Chromium notices with the next one. What is out of sight until then is the last tab's padding.
          if (first.side > 0 && first.side <= 15) {
            assert.ok(await last.evaluate((tab) => { const label = document.createRange(); label.selectNodeContents(tab); return label.getBoundingClientRect().right <= tab.parentElement.getBoundingClientRect().right; }), `${at}: the last label is in sight`);
          } else if (first.side > 0) {
            assert.equal(await seen(), false, at);
            await row(page).hover();
            await page.mouse.wheel(2_000, 0);
            await assert.doesNotReject(page.waitForFunction(() => { const bar = document.querySelector("main [role=tablist]"); return bar.scrollLeft >= bar.scrollWidth - bar.clientWidth - 1; }));
            assert.equal(await seen(), true, `${at}: scrolled to`);
            const rest = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
            assert.ok(rest <= 0, `${at}: the page itself stays`);
            await page.mouse.move(0, 0);
            await row(page).evaluate((element) => { element.scrollLeft = 0; });
          }
          await chosen.focus();
          for (let left = await row(page).getByRole("tab").count() - 1; left > 0; left -= 1) await page.keyboard.press("ArrowRight");
          assert.equal(await last.getAttribute("aria-selected"), "true", `${at}: by the arrow keys`);
          assert.equal(await last.evaluate((tab) => tab === document.activeElement), true, at);
          assert.equal(await seen(), true, `${at}: and it is in sight`);
          await page.waitForTimeout(250); // The colours of the tab that was left fade.
          whole(await edge(page, last), `${at}, at the end`);
          assert.equal((await sizes()).up, 0, at);
          assert.equal(await row(page).locator("[tabindex='0']").count(), 1, `${at}: one stop for the Tab key`);
          await page.keyboard.press("ArrowRight");
          assert.equal(await row(page).getByRole("tab").first().getAttribute("aria-selected"), "true", at);
          await page.keyboard.press("End");
          await page.keyboard.press("Home");
          assert.equal(await row(page).getByRole("tab").first().getAttribute("aria-selected"), "true", at);
          await page.context().close();
        }));
      });
    }
  }, { ignoreDefaultArgs: ["--hide-scrollbars"] });
});

// The desktop home's pages in a real browser: the dashboard's widget grid against a fixture API that keeps every
// save. Keys, the side arrows, + and an empty page that goes when it is left, one page per sideways trackpad
// gesture, a widget that snaps to the page's centre (with its guide line) and is carried to the next page (past an
// open gallery when carried right), Done
// closing up empty pages, Reduce Motion with the window resized mid-way, and a touch hold that starts editing.
// On a phone: a widget resized by its right, left and bottom sides.
// YOUEYE_BROWSER_TEST=1 node --test tests/desktop-home.browser.mjs   (skips without it)
import test from "node:test";
import assert from "node:assert/strict";
import { skip, withSurface, openPage } from "./browser/harness.mjs";

const W = 1280;
const H = 800;

const source = `
  import { WidgetGrid } from "@/components/dashboard/widget-grid";
  const widgets = [
    { id: "a", widgetType: "clock", positionX: 10, positionY: 10, width: 20, height: 10, order: 0, page: 0, settings: { homeKey: "a" } },
    { id: "b", widgetType: "clock", positionX: 60, positionY: 60, width: 20, height: 10, order: 1, page: 0, settings: { homeKey: "b" } },
    { id: "c", widgetType: "clock", positionX: 30, positionY: 30, width: 20, height: 10, order: 2, page: 1, settings: { homeKey: "c" } },
  ];
  function Fixture() {
    return <div style={{ position: "fixed", inset: 0 }}><WidgetGrid widgets={widgets} username="tester" /></div>;
  }
`;

/** Every saved layout, newest last; the phone's own layouts apart. */
const saves = [];
const phoneSaves = [];
const api = ({ method, path }, body) => {
  if (method === "PUT" && path === "/api/v1/widgets") { saves.push(body.widgets); return { json: { widgets: body.widgets } }; }
  if (method === "PUT" && path === "/api/v1/home/phone") { phoneSaves.push(body); return { json: { ok: true } }; }
  if (path === "/api/v1/apps/drawer") return { json: { apps: [] } };
  if (path === "/api/v1/apps/surfaces") return { json: { surfaces: [] } };
  // What the widget gallery's previews ask for (the header's name, and so on): nothing set.
  if (method === "GET") return { json: {} };
  return undefined;
};

/** Where the pages' track stands (px; -W is the second page). */
const trackX = (page) => page.evaluate(() => {
  const track = document.querySelector('[role="region"] > div');
  return new DOMMatrixReadOnly(getComputedStyle(track).transform).m41;
});
async function waitTrack(page, x, what) {
  const until = Date.now() + 4000;
  let at;
  while (Date.now() < until) {
    at = await trackX(page);
    if (Math.abs(at - x) < 1) return;
    await page.waitForTimeout(40);
  }
  assert.fail(`${what}: the pages stand at ${at}, not ${x}`);
}
const pageCount = (page) => page.locator('[role="region"] section').count();
/** The pages once a turn has come to rest (the spring ends a little after the track looks still). */
async function settledPageCount(page, want) {
  const until = Date.now() + 3000;
  let n;
  while (Date.now() < until) {
    n = await pageCount(page);
    if (n === want) return n;
    await page.waitForTimeout(50);
  }
  return n;
}
async function lastSave(since) {
  const until = Date.now() + 3000;
  while (Date.now() < until) {
    if (saves.length > since) return saves.at(-1);
    await new Promise((done) => setTimeout(done, 50));
  }
  assert.fail("the layout was not saved");
}
/** A widget's box on screen. */
const boxOf = (page, id) => page.locator(`[data-widget-id="${id}"]`).boundingBox();

test("desktop home pages in a real browser", { skip }, async () => {
  await withSurface({ source, api }, async ({ browser, origin }) => {
    await test.test("keys, the side arrows, + and an empty page that goes when it is left", async () => {
      const { page, errors } = await openPage(browser, origin, { width: W, height: H });
      await page.locator("[data-widget-id]").first().waitFor();
      assert.equal(await page.locator("[data-widget-id]").count(), 3);
      assert.equal(await pageCount(page), 2);
      assert.equal(await page.getByRole("button", { name: "Previous page" }).count(), 0, "no left arrow on the first page");
      await page.getByRole("button", { name: "Next page" }).waitFor();

      await page.keyboard.press("ArrowRight");
      await waitTrack(page, -W, "→ turns to page 2");
      await page.getByText("2 of 2", { exact: true }).waitFor();
      assert.equal(await page.locator('[aria-live="polite"]').textContent(), "Page 2 of 2");
      // Only the page in view takes focus and clicks.
      assert.equal(await page.locator('[data-widget-id="a"]').getAttribute("inert"), "");
      assert.equal(await page.locator('[data-widget-id="c"]').getAttribute("inert"), null);

      const add = page.getByRole("button", { name: "Add a page" });
      await add.click();
      await waitTrack(page, -2 * W, "+ turns to a new page");
      assert.equal(await pageCount(page), 3);
      assert.equal(await page.getByRole("button", { name: "Add a page" }).count(), 0, "no + on an empty last page");
      assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Add a widget", "focus goes to the new page's Add a widget");

      await page.getByRole("button", { name: "Previous page" }).click();
      await waitTrack(page, -W, "← goes back");
      assert.equal(await settledPageCount(page, 2), 2, "the empty page went when it was left");
      // The "2 of 2" fades about 1.2 s after the turn.
      await page.waitForTimeout(1800);
      assert.equal(await page.getByText("2 of 2", { exact: true }).evaluate((el) => getComputedStyle(el).opacity), "0");

      // A focused arrow that a key turns away hands its focus on, as after a click.
      await page.getByRole("button", { name: "Previous page" }).focus();
      await page.keyboard.press("ArrowLeft");
      await waitTrack(page, 0, "← from the focused arrow");
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Next page");

      await page.keyboard.press("End");
      await waitTrack(page, -W, "End goes to the last page");
      await page.keyboard.press("Home");
      await waitTrack(page, 0, "Home goes to the first page");
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("one page per sideways trackpad gesture, however long", async () => {
      const { page, errors } = await openPage(browser, origin, { width: W, height: H });
      await page.locator("[data-widget-id]").first().waitFor();
      await page.mouse.move(W / 2, H / 2);
      for (let i = 0; i < 25; i++) await page.mouse.wheel(30, 0);
      await waitTrack(page, -W, "a swipe turns one page");
      await page.waitForTimeout(300);
      assert.equal(await trackX(page), -W, "and only one");
      // Up and down is not the pages'.
      for (let i = 0; i < 10; i++) await page.mouse.wheel(0, 60);
      await page.waitForTimeout(300);
      assert.equal(await trackX(page), -W);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("edit mode: a widget snaps to the page's centre with a guide, is carried to the next page, and Done closes up", async () => {
      const { page, errors } = await openPage(browser, origin, { width: W, height: H });
      await page.locator("[data-widget-id]").first().waitFor();
      await page.getByRole("button", { name: "Edit home" }).click();
      await page.getByRole("button", { name: "Done" }).first().waitFor();

      // Widget a: 256 px wide from x 128 (centre 256). Moved so its centre is 5 px right of the page's.
      const a = await boxOf(page, "a");
      await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
      await page.mouse.down();
      for (let i = 1; i <= 10; i++) await page.mouse.move(a.x + a.width / 2 + (389 * i) / 10, a.y + a.height / 2);
      const guide = await page.evaluate(() => [...document.querySelectorAll("i")]
        .filter((el) => getComputedStyle(el).backgroundColor === "rgb(236, 72, 153)")
        .map((el) => Math.round(el.getBoundingClientRect().left + el.getBoundingClientRect().width / 2)));
      assert.deepEqual(guide, [W / 2], "the page's centre line shows");
      let since = saves.length;
      await page.mouse.up();
      let saved = await lastSave(since);
      const sa = saved.find((w) => w.settings.homeKey === "a");
      assert.ok(Math.abs(sa.positionX + sa.width / 2 - 50) < 0.01, `its centre is on the page's (${sa.positionX + sa.width / 2}%)`);
      assert.equal(sa.page, 0);

      // Widget b held at the right side for a moment: carried to page 2, arriving at its left side.
      const b = await boxOf(page, "b");
      await page.mouse.move(b.x + 20, b.y + b.height / 2);
      await page.mouse.down();
      for (let i = 1; i <= 10; i++) await page.mouse.move(b.x + 20 + ((W - 10 - b.x - 20) * i) / 10, b.y + b.height / 2);
      await page.waitForTimeout(900);
      since = saves.length;
      await page.mouse.up();
      await waitTrack(page, -W, "the carry turns the page");
      saved = await lastSave(since);
      const sb = saved.find((w) => w.settings.homeKey === "b");
      assert.equal(sb.page, 1);
      assert.equal(sb.positionX, 0);

      // A gallery open down the left side: the left arrow sits past it; Escape closes the gallery first.
      const prev = page.getByRole("button", { name: "Previous page" });
      assert.equal(Math.round((await prev.boundingBox()).x), 16);
      await page.getByRole("button", { name: "Add widget" }).first().click();
      await page.waitForFunction(() => Math.round(document.querySelector("[data-home-arrow]").getBoundingClientRect().x) === 472, null, { timeout: 2000 });
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => Math.round(document.querySelector("[data-home-arrow]").getBoundingClientRect().x) === 16, null, { timeout: 2000 });
      await page.getByRole("button", { name: "Done" }).first().waitFor();

      // Escape while a widget is held stays with the widget: editing goes on.
      const c = await boxOf(page, "c");
      await page.mouse.move(c.x + c.width / 2, c.y + c.height / 2);
      await page.mouse.down();
      await page.mouse.move(c.x + c.width / 2 + 30, c.y + c.height / 2 + 30, { steps: 4 });
      await page.keyboard.press("Escape");
      await page.mouse.up();
      await page.waitForTimeout(200);
      assert.equal(await page.getByRole("button", { name: "Done" }).count() > 0, true, "still editing");

      // + while editing, then Done: the empty page goes.
      await page.getByRole("button", { name: "Add a page" }).click();
      await waitTrack(page, -2 * W, "+ while editing");
      assert.equal(await pageCount(page), 3);
      await page.getByRole("button", { name: "Done" }).first().click();
      // The page position counts the pages as they are at each moment: never "3 of 2" or "2 of 1".
      const shown = new Set();
      for (let i = 0; i < 20; i++) {
        for (const text of await page.getByText(/^\d of \d$/).allTextContents()) shown.add(text);
        await page.waitForTimeout(50);
      }
      assert.ok([...shown].every((text) => { const [n, , total] = text.split(" ").map(Number); return n <= total && total >= 2; }), [...shown].join(", "));
      assert.equal(await settledPageCount(page, 2), 2, "Done drops the empty page");
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("a widget carried to the right with the gallery open arrives past the gallery, in sight", async () => {
      const { page, errors } = await openPage(browser, origin, { width: W, height: H });
      await page.locator("[data-widget-id]").first().waitFor();
      await page.getByRole("button", { name: "Edit home" }).click();
      await page.getByRole("button", { name: "Add widget" }).first().click();
      // The gallery covers the left 16 + 440 + 16 px (the left arrow sits past it, once there is one).
      const reach = 472;
      await page.getByRole("button", { name: "Done" }).first().waitFor();
      await page.waitForTimeout(500);

      const b = await boxOf(page, "b");
      await page.mouse.move(b.x + 20, b.y + b.height / 2);
      await page.mouse.down();
      for (let i = 1; i <= 10; i++) await page.mouse.move(b.x + 20 + ((W - 10 - b.x - 20) * i) / 10, b.y + b.height / 2);
      await page.waitForTimeout(900);
      const since = saves.length;
      await page.mouse.up();
      await waitTrack(page, -W, "the carry turns the page");
      const sb = (await lastSave(since)).find((w) => w.settings.homeKey === "b");
      assert.equal(sb.page, 1);
      await page.waitForFunction((x) => Math.round(document.querySelector('[data-home-arrow][aria-label="Previous page"]')?.getBoundingClientRect().x) === x, reach, { timeout: 2000 });
      assert.ok(Math.abs(sb.positionX - (reach / W) * 100) < 0.01, `it arrives past the gallery (${sb.positionX}%)`);
      await page.waitForTimeout(400);
      const box = await boxOf(page, "b");
      assert.ok(box.x >= reach - 1, `its box starts at ${box.x}, past the gallery`);
      // Nothing covers it: the topmost element at its centre is the widget itself.
      assert.equal(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest("[data-widget-id]")?.getAttribute("data-widget-id") ?? null,
        { x: box.x + box.width / 2, y: box.y + box.height / 2 }), "b");
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("Reduce Motion: a turn is at once, and the page stays in view when the window changes size", async () => {
      const { page, errors } = await openPage(browser, origin, { width: W, height: H, reducedMotion: true });
      await page.locator("[data-widget-id]").first().waitFor();
      await page.keyboard.press("End");
      await waitTrack(page, -W, "End");
      await page.setViewportSize({ width: 1000, height: H });
      await waitTrack(page, -1000, "after the window narrows");
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("phone: a widget's sides resize it to the sizes it comes in; the left side keeps its right edge", async () => {
      const { page, errors } = await openPage(browser, origin, { width: 390, height: 844, mobile: true });
      await page.locator('[data-home-key="w:a"]').waitFor();
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("youeye:edit-home")));
      const grips = (key) => page.locator(`[data-home-key="${key}"] > div[data-cell-action][aria-hidden="true"]`);
      await grips("w:a").first().waitFor();
      assert.equal(await grips("w:a").count(), 3, "a clock comes in two widths and two heights: left, right and bottom");
      /** Drags a grip (0 left, 1 right, 2 bottom) by dx, dy and returns the phone layout saved after it. */
      async function dragGrip(key, which, dx, dy) {
        const g = await grips(key).nth(which).boundingBox();
        const x = g.x + g.width / 2;
        const y = g.y + g.height / 2;
        const since = phoneSaves.length;
        await page.mouse.move(x, y);
        await page.mouse.down();
        for (let i = 1; i <= 12; i++) await page.mouse.move(x + (dx * i) / 12, y + (dy * i) / 12);
        await page.mouse.up();
        const until = Date.now() + 3000;
        while (Date.now() < until && phoneSaves.length === since) await page.waitForTimeout(50);
        assert.ok(phoneSaves.length > since, `a ${["left", "right", "bottom"][which]} drag on ${key} saves`);
        await page.waitForTimeout(350);
        return phoneSaves.at(-1);
      }
      const spot = (layout, key) => layout.pages.flat().find((s) => s.key === key);
      const cell = await page.locator('[data-home-key="w:a"]').boundingBox();
      const step = cell.width / 2 + 5; // a column and its gap

      // a (2×2 at the left) by its right side, two columns: 4×2; b moves out of its way.
      let layout = await dragGrip("w:a", 1, 2 * step, 0);
      assert.equal(layout.sizes["w:a"], "4x2");
      assert.deepEqual([spot(layout, "w:a").row, spot(layout, "w:a").col], [0, 0]);
      assert.ok(spot(layout, "w:b").row >= 2, "b made room");

      // c, 2×2 in the right half, by its left side, two columns left: 4×2 with its right edge kept.
      const c = spot(layout, "w:c");
      assert.equal(c.col, 2, "c starts in the right half");
      layout = await dragGrip("w:c", 0, -2 * step, 0);
      assert.equal(layout.sizes["w:c"], "4x2");
      assert.equal(spot(layout, "w:c").col, 0, "grown leftwards from the right half: it now starts at the left");

      // a by its bottom: down never picks a size a clock does not come in (no 4×4); up a row makes it a strip.
      const before = phoneSaves.length;
      const g = await grips("w:a").nth(2).boundingBox();
      await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
      await page.mouse.down();
      for (let i = 1; i <= 12; i++) await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2 + (220 * i) / 12);
      await page.mouse.up();
      await page.waitForTimeout(900);
      assert.equal(phoneSaves.length, before, "no 4×4 for a clock: it stays 4×2 and nothing is saved");
      assert.equal(await grips("w:a").count(), 3, "and the home is still being edited");
      layout = await dragGrip("w:a", 2, 0, -100);
      assert.equal(layout.sizes["w:a"], "4x1");
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("a touch hold on a widget starts editing", async () => {
      const { page, errors } = await openPage(browser, origin, { width: 1024, height: 768, mobile: true });
      await page.locator("[data-widget-id]").first().waitFor();
      const c = await boxOf(page, "a");
      const cdp = await page.context().newCDPSession(page);
      const at = [{ x: c.x + c.width / 2, y: c.y + c.height / 2 }];
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at });
      await page.waitForTimeout(700);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await page.getByRole("button", { name: "Done" }).first().waitFor({ timeout: 2000 });
      assert.deepEqual(errors, []);
      await page.context().close();
    });
  });
});

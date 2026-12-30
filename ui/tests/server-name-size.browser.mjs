// The server's name made bigger and smaller in a real browser. On a computer by the corners of its box, in
// proportion: the other corner stays where it is, also during the drag, and the size is there after a reload, in a
// smaller window and after the server is renamed. A home saved before names had a size opens and is edited without
// anything moving or a size being saved. By Shift and an arrow key. On a phone by the bottom side of its tile.
// YOUEYE_BROWSER_TEST=1 node --test tests/server-name-size.browser.mjs   (skips without it)
import test from "node:test";
import assert from "node:assert/strict";
import { skip, withSurface, openPage } from "./browser/harness.mjs";

const W = 1440;
const H = 900;

// The home as the server has it saved, read again at every load.
const source = `
  import { useEffect, useState } from "react";
  import { WidgetGrid } from "@/components/dashboard/widget-grid";
  import { PhoneHome } from "@/components/dashboard/phone-home";
  const phone = location.pathname === "/" && new URLSearchParams(location.search).has("phone");
  function Fixture() {
    const [home, setHome] = useState(null);
    useEffect(() => { fetch("/api/fixture").then((r) => r.json()).then(setHome); }, []);
    if (!home) return null;
    if (phone) return <PhoneHome widgets={home.widgets} initialLayout={home.phone} renderWidgetGallery={() => null} onOpenWallpaper={() => {}} onOpenSettings={() => {}} nameOf={(w) => w.widgetType} />;
    return <div style={{ position: "fixed", inset: 0 }}><WidgetGrid widgets={home.widgets} username="Maria" /></div>;
  }
`;

const inter = { fontFamily: "Inter", fontSize: "48px", fontWeight: 700, letterSpacing: "0.02em", color: "#1d4ed8", gradient: null, textShadow: "none", textTransform: "none" };
const title = (settings = {}) => ({ id: "s", widgetType: "server-name", positionX: 40, positionY: 35, width: 21, height: 9, order: 0, page: 0, settings: { homeKey: "s", ...settings } });
const clock = { id: "c", widgetType: "clock", positionX: 5, positionY: 5, width: 14, height: 9, order: 1, page: 0, settings: { homeKey: "c" } };
let name = "The Riveras";
let widgets = [];
let phone = null;
const saves = [];
const phoneSaves = [];
const api = ({ method, path }, body) => {
  if (path === "/api/fixture") return { json: { widgets, phone } };
  if (method === "PUT" && path === "/api/v1/widgets") { widgets = body.widgets.map((w, i) => ({ id: w.settings.homeKey, order: i, ...w })); saves.push(widgets); return { json: { widgets } }; }
  if (method === "PUT" && path === "/api/v1/home/phone") { phone = body; phoneSaves.push(body); return { json: { ok: true } }; }
  if (path === "/api/v1/header/config") return { json: { branding: { site_name: name, site_name_style: inter } } };
  if (path === "/api/v1/apps/drawer") return { json: { apps: [] } };
  if (path === "/api/v1/apps/surfaces") return { json: { surfaces: [] } };
  if (method === "GET") return { json: {} };
  return undefined;
};

/** Letters are as wide as whole pixels here, so a title of one size can end up to a percent wider or narrower. */
const letters = (width) => Math.max(4, width / 100);
const near = (a, b, by, what) => assert.ok(Math.abs(a - b) <= by, `${what}: ${a}, not ${b} ± ${by}`);
/** The title's box on the home and its letters (a phone's tile stands still for it while the home is edited). */
const measure = (page) => page.evaluate(() => {
  const still = document.head.appendChild(document.createElement("style"));
  still.textContent = ".ye-jiggle{animation:none!important}";
  const rect = (el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom }; };
  const box = document.querySelector('[data-widget-id="s"]') ?? document.querySelector('[data-home-key="w:s"]');
  const at = { box: rect(box), text: rect(box.querySelector("h1")) };
  still.remove();
  return at;
});
/** Once it has stopped changing. */
async function settled(page) {
  let last = "";
  let same = 0;
  await page.locator('[data-widget-id="s"] h1, [data-home-key="w:s"] h1').waitFor({ state: "visible" });
  for (let i = 0; i < 60; i++) {
    const now = await measure(page);
    same = JSON.stringify(now) === last ? same + 1 : 0;
    if (same === 4) return now;
    last = JSON.stringify(now);
    await page.waitForTimeout(50);
  }
  assert.fail(`the title never settled: ${last}`);
}
async function open(browser, origin, options = {}) {
  const opened = await openPage(browser, origin, { width: W, height: H, ...options });
  opened.page.setDefaultTimeout(5000);
  await opened.page.locator("h1").first().waitFor();
  await opened.page.evaluate(() => document.fonts.ready);
  return { ...opened, at: await settled(opened.page) };
}
const edit = async (page) => {
  await page.getByRole("button", { name: "Edit home" }).click();
  await page.locator('[data-widget-id="s"] [data-resize-handle]').first().waitFor();
};
/** Once nothing is being saved any more: a change is saved about 750 ms after it was made. */
const quiet = async () => { for (let count = -1; count !== saves.length;) { count = saves.length; await new Promise((done) => setTimeout(done, 1200)); } };
const saved = async (since) => {
  const until = Date.now() + 3000;
  while (Date.now() < until && saves.length === since) await new Promise((done) => setTimeout(done, 40));
  assert.ok(saves.length > since, "the home is saved");
  // The last of them: the title's box may have been saved to its letters just before.
  await quiet();
  return saves.at(-1).find((w) => w.settings.homeKey === "s");
};
/** Drags a corner; `each` sees the box after every move. */
async function dragCorner(page, side, dx, dy, each, { free = true } = {}) {
  const grip = await page.locator(`[data-widget-id="s"] [data-resize-handle="${side}"]`).boundingBox();
  const x = grip.x + grip.width / 2;
  const y = grip.y + grip.height / 2;
  await page.mouse.move(x, y);
  // Alt: without the snapping, so the corner goes just where the pointer does.
  if (free) await page.keyboard.down("Alt");
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) {
    await page.mouse.move(x + (dx * i) / 10, y + (dy * i) / 10);
    await each?.(await measure(page), i);
  }
  // Not from before the drag: the save from opening the page may come during it.
  const since = saves.length;
  await page.mouse.up();
  if (free) await page.keyboard.up("Alt");
  return saved(since);
}

test("the server's name at another size, in a real browser", { skip }, async () => {
  await withSurface({ source, api }, async ({ browser, origin }) => {
    await test.test("a home saved before opens and is edited without anything moving or a size saved", async () => {
      widgets = [title(), clock];
      // Its box as the older dashboard left it: round the title.
      const none = saves.length;
      const first = await open(browser, origin);
      await saved(none);
      await first.page.context().close();
      const since = saves.length;
      const { page, errors, at } = await open(browser, origin);
      await page.waitForTimeout(1500);
      assert.deepEqual(saves.slice(since), [], `opening it saves nothing (it was ${JSON.stringify(saves[since - 1])})`);
      await edit(page);
      await page.waitForTimeout(400);
      assert.deepEqual(await measure(page), at, "editing moves nothing");
      assert.deepEqual(await page.locator('[data-widget-id="s"] [data-resize-handle]').evaluateAll((els) => els.map((el) => el.dataset.resizeHandle).sort()), ["ne", "nw", "se", "sw"], "only its corners are handles");
      await page.getByRole("button", { name: "Done" }).first().click();
      await page.waitForTimeout(600);
      assert.deepEqual(await measure(page), at, "nor does Done");
      for (const save of saves) for (const w of save) assert.ok(!("titleScale" in w.settings), "no size is saved");
      assert.ok(saves.slice(since).every((save) => JSON.stringify(save) === JSON.stringify(saves[since - 1] ?? save)), "and nothing else changes");
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("a corner dragged out keeps the other corner; the size stays after a reload, in a smaller window and after a rename; back at the usual size it is what it was", async () => {
      widgets = [title(), clock];
      name = "The Riveras";
      const { page, errors, at: usual } = await open(browser, origin);
      await edit(page);
      const ratio = usual.text.w / usual.text.h;
      const w = await dragCorner(page, "se", 200, 200 / ratio, ({ box, text }) => {
        near(box.x, usual.box.x, 1, "the left side stays during the drag");
        near(box.y, usual.box.y, 1, "the top stays during the drag");
        assert.ok(text.x >= box.x - 1 && text.right <= box.right + 1, "the title stays inside its box");
      });
      const big = await settled(page);
      near(big.box.x, usual.box.x, 1, "the left side");
      near(big.box.y, usual.box.y, 1, "the top");
      near(big.box.w - usual.box.w, 200, 3, "200 px wider");
      near(big.text.w / big.text.h, ratio, 0.05, "the title keeps its shape");
      near(big.text.w - usual.text.w, 200, 3 + letters(big.text.w), "and its letters grew with it");
      near(w.settings.titleScale, (usual.text.w + 200) / usual.text.w, 0.02, "saved as a factor");
      near((w.width / 100) * W, big.box.w, 1, "in the same save as its box");

      await page.reload();
      await page.locator("h1").first().waitFor();
      const again = await settled(page);
      for (const k of ["x", "y", "w", "h"]) near(again.box[k], big.box[k], 1, `after a reload, ${k}`);
      near(again.text.w, big.text.w, letters(big.text.w), "after a reload, the title");

      // A window 1024 px wide: the usual size there times the same factor (a window over 900 px keeps the usual size).
      await page.setViewportSize({ width: 1024, height: H });
      await page.waitForTimeout(300);
      const small = await settled(page);
      near(small.text.w, big.text.w, letters(big.text.w), "in a 1024 px window");
      near(small.box.w, small.text.w + 8, 6, "its box round it");
      assert.ok(small.box.x >= 0 && small.box.right <= 1024, "on the page");
      await page.setViewportSize({ width: W, height: H });
      await page.waitForTimeout(300);

      // Renamed: another shape, the same factor.
      name = "Rivera-Lindqvist Family Server";
      await page.reload();
      await page.locator("h1").first().waitFor();
      const renamed = await settled(page);
      const factor = widgets.find((x) => x.settings.homeKey === "s").settings.titleScale;
      near(factor, w.settings.titleScale, 0, "the factor stays");
      // This page saves no more over the homes that follow.
      await quiet();
      await page.goto("about:blank");
      widgets = widgets.map((x) => (x.settings.homeKey === "s" ? title() : x));
      const plain = await open(browser, origin);
      near(renamed.text.w / plain.at.text.w, factor, 0.02, "the longer name is as much bigger");
      await plain.page.context().close();
      name = "The Riveras";
      widgets = [title({ titleScale: factor }), clock];
      await page.goto(origin);
      await page.locator("h1").first().waitFor();
      const before = await settled(page);

      // Back: let go within 8 px of the usual size it takes that, says so, and the saved home has no size again.
      await edit(page);
      let said = "";
      const dx = usual.text.w - before.text.w + 5;
      const back = await dragCorner(page, "se", dx, dx / ratio, async (_, i) => { if (i === 10) said = await page.locator('[data-widget-id="s"]').innerText(); }, { free: false });
      assert.match(said, /Usual size/);
      assert.ok(!("titleScale" in back.settings), "no size saved");
      const last = await settled(page);
      near(last.text.w, usual.text.w, letters(usual.text.w), "the title is what it was");
      near(last.text.h, usual.text.h, 0.6, "the title is what it was");
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("every corner keeps the one across from it; the page's edges and the smallest and largest size hold", async () => {
      name = "The Riveras";
      for (const side of ["nw", "ne", "sw", "se"]) {
        widgets = [title({ titleScale: 1.5 }), clock];
        const { page, errors, at } = await open(browser, origin);
        await edit(page);
        const held = ({ box }) => {
          if (side.includes("e")) near(box.x, at.box.x, 1, `${side}: left`); else near(box.right, at.box.right, 1, `${side}: right`);
          if (side.includes("s")) near(box.y, at.box.y, 1, `${side}: top`); else near(box.bottom, at.box.bottom, 1, `${side}: bottom`);
          assert.ok(box.x >= -1 && box.y >= -1 && box.right <= W + 1 && box.bottom <= H + 1, `${side}: on the page`);
        };
        const ox = side.includes("e") ? 1 : -1;
        const oy = side.includes("s") ? 1 : -1;
        await dragCorner(page, side, ox * 700, oy * 300, held);
        const large = await settled(page);
        held(large);
        assert.ok(large.text.h <= 0.6 * H + 1 && large.text.w <= W - 31, `${side}: no larger than it may be`);
        const s = await dragCorner(page, side, -ox * 1300, -oy * 400, held);
        held(await settled(page));
        assert.equal(s.settings.titleScale, 0.5, `${side}: the smallest`);
        assert.deepEqual(errors, []);
        await page.context().close();
      }
    });

    await test.test("a title whose font is slow to come is measured, and saved, only in that font", async () => {
      widgets = [title(), clock];
      name = "The Riveras";
      const { page, errors, at } = await open(browser, origin);
      await quiet();
      await page.goto("about:blank");
      widgets = [title()];
      const since = saves.length;
      let answer;
      const asked = new Promise((done) => { page.route(/\/fonts\/.*\.css/, async (route) => { await new Promise((go) => { answer = go; done(); }); await route.continue(); }); });
      await page.goto(origin);
      await asked;
      await page.waitForTimeout(1200);
      assert.equal(saves.length, since, "nothing is saved in another font's proportions");
      answer();
      await saved(since);
      near((await settled(page)).text.w, at.text.w, 0.1, "the same size as when the font is quick");
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("a short window shows the title on the page and leaves its place alone", async () => {
      widgets = [{ ...title({ titleScale: 3 }), positionY: 65 }, clock];
      const { page, errors, at } = await open(browser, origin);
      await page.setViewportSize({ width: 1000, height: 420 });
      await page.waitForTimeout(400);
      const short = await settled(page);
      assert.ok(short.box.y >= 0 && short.box.bottom <= 421, JSON.stringify(short.box));
      await quiet();
      await page.setViewportSize({ width: W, height: H });
      await page.waitForTimeout(400);
      const again = await settled(page);
      near(again.box.y, at.box.y, 1, "down the page");
      near(again.box.x + again.box.w / 2, at.box.x + at.box.w / 2, 2, "its middle");
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("Shift and an arrow key: 10 px wider or narrower, and the usual size on the way", async () => {
      widgets = [title(), clock];
      const { page, errors, at } = await open(browser, origin);
      await edit(page);
      await page.locator('[data-widget-id="s"]').focus();
      await page.keyboard.press("Shift+ArrowRight");
      let now = await settled(page);
      near(now.box.w - at.box.w, 10, letters(at.text.w), "wider");
      near(now.box.x, at.box.x, 1, "its left side stays");
      await page.keyboard.press("Shift+ArrowLeft");
      now = await settled(page);
      near(now.text.w, at.text.w, letters(at.text.w), "back at the usual size");
      const since = saves.length;
      await page.keyboard.press("Shift+ArrowLeft");
      near((await settled(page)).box.w - at.box.w, -10, letters(at.text.w), "narrower");
      assert.ok((await saved(since)).settings.titleScale < 1);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("on a phone its tile is a strip, and a Medium one has a larger title", async () => {
      // A size from the computer is not used here; a phone's home without a size shows the strip.
      widgets = [title({ titleScale: 3 }), { ...clock }];
      const spots = [{ key: "w:s", row: 0, col: 0 }, { key: "w:c", row: 1, col: 0 }];
      phone = { version: 2, pages: [spots], sizes: {}, hidden: [] };
      const { page, errors, at: strip } = await open(browser, origin, { width: 390, height: 844, mobile: true, path: "/?phone" });
      assert.ok(strip.box.h < 120, `a strip (${strip.box.h} px high)`);
      const whole = ({ box, text }, what) => assert.ok(text.x >= box.x - 1 && text.right <= box.right + 1 && text.y >= box.y - 1 && text.bottom <= box.bottom + 1, `${what}: the title is whole (${JSON.stringify({ box, text })})`);
      whole(strip, "strip");
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("youeye:edit-home")));
      const grip = page.locator('[data-home-key="w:s"] > div[data-cell-action][aria-hidden="true"]');
      await grip.first().waitFor();
      assert.equal(await grip.count(), 1, "one width, two heights: only the bottom side");
      const pull = async (dy) => {
        const g = await grip.first().boundingBox();
        const since = phoneSaves.length;
        await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
        await page.mouse.down();
        for (let i = 1; i <= 12; i++) await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2 + (dy * i) / 12);
        await page.mouse.up();
        const until = Date.now() + 3000;
        while (Date.now() < until && phoneSaves.length === since) await page.waitForTimeout(40);
        assert.ok(phoneSaves.length > since, "saved");
        await page.waitForTimeout(500);
        return phoneSaves.at(-1);
      };
      assert.equal((await pull(100)).sizes["w:s"], "4x2");
      const medium = await settled(page);
      whole(medium, "Medium");
      assert.ok(medium.text.w > strip.text.w * 1.2, `larger: ${medium.text.w} px wide, not ${strip.text.w}`);
      assert.ok(medium.text.h <= medium.box.h * 0.75 + 1 || medium.text.w <= medium.box.w + 1);
      const sizes = (await pull(-100)).sizes;
      assert.ok(sizes["w:s"] === undefined || sizes["w:s"] === "4x1", JSON.stringify(sizes));
      const again = await settled(page);
      whole(again, "strip again");
      near(again.text.w, strip.text.w, letters(strip.text.w), "as it was");
      assert.deepEqual(errors, []);
      await page.context().close();
    });
  });
});

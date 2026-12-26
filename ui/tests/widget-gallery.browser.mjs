// Add widgets in a real browser: the dashboard's widget grid with six apps against a fixture API. The widgets by app
// under a search and a row of apps that stay at the top; every preview drawn as the home draws the widget (its card,
// its text, its shape) on the home's wallpaper, light and dark, for short, long and designed server names; a live
// wallpaper copied, not run again; at most six app widgets live; adding by keyboard; a phone; the widget settings
// saying what the home draws; the greeting's name; and everything in German.
// YOUEYE_BROWSER_TEST=1 node --test tests/widget-gallery.browser.mjs   (skips without it)
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { skip, withSurface, openPage } from "./browser/harness.mjs";

const SOLID = { type: "solid", settings: { solidColor: "linear-gradient(135deg,#dfe9f3,#9fb8d0)" } };
const source = `
  import { WidgetGrid } from "@/components/dashboard/widget-grid";
  import { ThemeProvider } from "next-themes";
  import { initialDesign } from "@youeye/branding/studio";
  import { defaultDesign } from "@youeye/branding";
  window.__design = initialDesign("Casa Rivera");
  const w = (id, widgetType, positionX, positionY, width, height, settings = {}) => ({ id, widgetType, positionX, positionY, width, height, order: 0, page: 0, settings: { homeKey: id, ...settings } });
  const full = [
    w("s", "server-name", 60, 18, 15, 4), w("g", "greeting", 50, 32, 35, 8), w("c", "clock", 82, 5, 14, 6),
    w("b", "bookmarks", 50, 50, 25, 14), w("d", "drive", 80, 50, 16, 8),
  ];
  const clocks = [
    w("c1", "clock", 50, 10, 14, 6), w("c2", "clock", 70, 10, 14, 6, { backgroundStyle: "transparent" }), w("c3", "clock", 50, 30, 14, 6, { backgroundStyle: "default" }),
    w("c4", "clock", 70, 30, 14, 6, { backgroundStyle: "glass" }), w("c5", "clock", 50, 50, 14, 6, { backgroundStyle: "custom", customBackgroundColor: "#336699" }),
    w("g", "greeting", 50, 70, 35, 8),
    { ...w("a", "app-widget", 5, 70, 25, 20), settings: { homeKey: "a", appId: "notes", widgetId: "recent" } },
  ];
  const q = new URLSearchParams(location.search);
  // A title saved with this name, for whoever the greeting greets now.
  window.__savedTitle = { ...defaultDesign, name: "Good morning, Maria" };
  const titled = [w("g", "greeting", 50, 32, 35, 8, { displayName: q.get("name"), mytitle: window.__savedTitle })];
  function Fixture() {
    return <ThemeProvider attribute="class" defaultTheme="system" enableSystem><div style={{ position: "fixed", inset: 0 }}>
      <WidgetGrid widgets={q.has("widgets") ? JSON.parse(q.get("widgets")) : q.get("home") === "clocks" ? clocks : q.get("home") === "titled" ? titled : q.get("home") === "none" ? [] : full} username="Maria" initialBackground={JSON.parse(q.get("wallpaper"))} />
    </div></ThemeProvider>;
  }
`;
const url = (home = "full", wallpaper = SOLID) => `/?home=${home}&wallpaper=${encodeURIComponent(JSON.stringify(wallpaper))}`;

const apps = [
  ["weather", "Weather", "current", "Current weather", 22, 28], ["weather", "Weather", "forecast", "Forecast", 35, 25],
  ["wiki", "Wiki", "featured", "Featured article", 25, 28], ["wiki", "Wiki", "today", "Today in history", 18, 20],
  ["notes", "Notes", "recent", "Recent notes", 25, 20], ["notes", "Notes", "quick", "Quick note", 25, 16],
  ["cinema", "Cinema", "trending", "Trending", 40, 30], ["search", "Search", "box", "Quick search", 30, 8], ["translate", "Translate", "quick", "Quick translate", 25, 20],
];
const surfaces = apps.map(([app, name, id, title, width, height]) => ({
  id: `${app}:${id}`, app_id: app, app_name: name, app_url: `https://${app}.box.example`, icon: "/icons/drive.svg", icon_dark: null, category: null,
  // This person calls Weather "Zephyr": it stands last.
  custom_name: app === "weather" ? "Zephyr" : null, custom_icon_url: app === "weather" ? "/icons/drive.svg?own" : null,
  surface_id: id, kind: "widget", placement: "dashboard", name: title, description: `${title} on your home`, embed_path: `/embed/widget/${id}`, default_size: { width, height },
}));

let branding;
const inter = { fontFamily: "Inter", fontSize: "48px", fontWeight: 700, letterSpacing: "0.02em", color: "#1d4ed8", gradient: null, textShadow: "none", textTransform: "none" };
const named = (name, style = inter) => ({ site_name: name, site_name_style: style });
branding = named("The Riveras");
const saves = [];
const api = ({ method, path }, body) => {
  if (method === "PUT" && path === "/api/v1/widgets") { saves.push(body.widgets); return { json: { widgets: body.widgets } }; }
  if (method === "PUT") return { json: {} };
  if (path === "/api/v1/header/config") return { json: { branding } };
  if (path === "/api/v1/apps/drawer") return { json: { apps: [] } };
  if (path === "/api/v1/apps/surfaces") return { json: { surfaces } };
  if (method === "GET") return { json: {} };
  return undefined;
};

const card = '<!doctype html><body style="margin:0"><p>An app</p><script>parent.postMessage({type:"youeye:ready"},"*")</script>';
async function home(browser, origin, options) {
  const opened = await openPage(browser, origin, { path: url(), ...options });
  opened.page.setDefaultTimeout(5000);
  await opened.page.route("https://*.box.example/**", (route) => route.fulfill({ contentType: "text/html", body: card }));
  await (options?.mobile && options.width < 700 ? opened.page.locator("[data-home-key]").first() : opened.page.getByRole("button", { name: /^(Edit home|Startseite bearbeiten)$/ })).waitFor();
  return opened;
}
async function openGallery(page, mobile = false) {
  if (mobile) await page.evaluate(() => window.dispatchEvent(new CustomEvent("youeye:edit-home")));
  else await page.getByRole("button", { name: "Edit home" }).click();
  await page.getByRole("button", { name: "Add widget" }).first().click();
  await page.locator("[data-gallery-widget]").first().waitFor();
  // The previews' own sizes, the fonts and the panel's way in.
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(700);
}
const lastSave = async (since) => {
  const until = Date.now() + 3000;
  while (Date.now() < until && saves.length === since) await new Promise((done) => setTimeout(done, 40));
  assert.ok(saves.length > since, "the layout was saved");
  return saves.at(-1);
};

/** How each widget is drawn on the home and in the gallery: its body's look and shape, its text's colour and place. */
const looks = (page) => page.evaluate(() => {
  const rect = (el) => { const { x, y, width, height } = el.getBoundingClientRect(); return { x, y, width, height }; };
  const look = (body) => {
    const s = getComputedStyle(body);
    const texts = [];
    const walk = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) {
      if (walk.currentNode.parentElement.closest("svg")) continue;
      const range = document.createRange();
      range.selectNodeContents(walk.currentNode);
      // Across the letters themselves; down the line they stand on (a font's own box can be higher than its line).
      const line = rect(walk.currentNode.parentElement);
      const r = { ...rect(range), y: line.y, height: line.height };
      if (walk.currentNode.textContent.trim() && r.width > 0) texts.push({ text: walk.currentNode.textContent, color: getComputedStyle(walk.currentNode.parentElement).color, rect: r });
    }
    const art = [...body.querySelectorAll(".mytitle-brand svg")].filter((el) => el.checkVisibility({ visibilityProperty: true, opacityProperty: true })).map(rect).filter((r) => r.width > 0);
    return { rect: rect(body), background: s.backgroundColor, border: s.border, radius: s.borderRadius, padding: s.padding, shadow: s.boxShadow, texts, art };
  };
  const ids = { s: "server-name", g: "greeting", c: "clock", b: "bookmarks", d: "drive" };
  return Object.fromEntries(Object.entries(ids).map(([id, type]) => {
    const tile = document.querySelector(`[data-gallery-widget="${type}"]`);
    return [type, {
      home: look(document.querySelector(`[data-widget-id="${id}"] [data-widget-body]`)),
      preview: look(tile.querySelector("[data-widget-body]")),
      tile: rect(tile.querySelector("[data-gallery-ground]")),
    }];
  }));
});
const inside = (r, outer, slack = 1) => r.x >= outer.x - slack && r.y >= outer.y - slack && r.x + r.width <= outer.x + outer.width + slack && r.y + r.height <= outer.y + outer.height + slack;

test("Add widgets in a real browser", { skip }, async (t) => {
  await withSurface({ source, api }, async ({ browser, origin }) => {
    for (const [width, height, mobile] of [[1440, 900], [1024, 700], [390, 844, true]]) {
      await t.test(`by app, the search and the row of apps in reach: ${width} × ${height}`, async () => {
        const { page, errors } = await home(browser, origin, { width, height, mobile });
        await openGallery(page, mobile);
        const sections = await page.locator("[data-gallery-section]").evaluateAll((all) => all.map((s) => [
          s.querySelector("h3").textContent, !!s.querySelector("h3 img, h3 svg"), s.querySelectorAll("[data-gallery-widget]").length,
        ]));
        assert.deepEqual(sections, [["YouEye", true, 4], ["Drive", true, 1], ["Cinema", true, 1], ["Notes", true, 2], ["Search", true, 1], ["Translate", true, 1], ["Wiki", true, 2], ["Zephyr", true, 2]]);
        const own = await page.locator('[data-gallery-section="weather"] h3 img').first().getAttribute("src");
        assert.equal(own, "/icons/drive.svg?own", "the person's own icon");

        const head = () => page.evaluate(() => {
          const header = document.querySelector("[data-gallery-header]");
          const box = (el) => { const r = el.getBoundingClientRect(); return [Math.round(r.top), Math.round(r.height)]; };
          return { search: box(header.querySelector("label")), buttons: [...header.querySelectorAll("button")].map(box) };
        });
        const before = await head();
        assert.ok(before.search[1] >= 40, `the search is ${before.search[1]} px high`);
        assert.equal(before.buttons.length, 9);
        for (const [, h] of before.buttons) assert.ok(h >= 32, `a button of the row is ${h} px high`);
        const scrolled = await page.evaluate(() => {
          let el = document.querySelector("[data-gallery-header]").parentElement;
          while (!/auto|scroll/.test(getComputedStyle(el).overflowY)) el = el.parentElement;
          el.scrollTop = el.scrollHeight;
          return el.scrollTop;
        });
        assert.ok(scrolled > 200);
        await page.waitForTimeout(150);
        assert.deepEqual(await head(), before, "scrolled to the end, both stand where they were");

        // One app, then a search over all: empty sections go.
        await page.getByRole("group", { name: "Widgets from" }).getByRole("button", { name: /^Notes/ }).click();
        assert.deepEqual(await page.locator("[data-gallery-section] h3").allTextContents(), ["Notes"]);
        await page.getByRole("group", { name: "Widgets from" }).getByRole("button", { name: /^All widgets/ }).click();
        await page.getByRole("searchbox", { name: "Search widgets" }).fill("zephyr");
        assert.deepEqual(await page.locator("[data-gallery-section] h3").allTextContents(), ["Zephyr"], "an app is found by the person's own name for it");
        assert.deepEqual(errors, []);
        await page.context().close();
      });
    }

    await t.test("the keyboard reaches the search, the row and every widget, and Enter adds one", async () => {
      const { page, errors } = await home(browser, origin, { path: url("none") });
      await openGallery(page);
      await page.getByRole("searchbox").focus();
      const seen = [];
      for (let i = 0; i < 9 + 14; i++) {
        await page.keyboard.press("Tab");
        seen.push(await page.evaluate(() => {
          const el = document.activeElement;
          const r = el.getBoundingClientRect();
          const head = document.querySelector("[data-gallery-header]").getBoundingClientRect();
          const widget = el.closest("[data-gallery-widget]")?.dataset.galleryWidget;
          return { widget, label: el.getAttribute("aria-label") ?? el.textContent, covered: !!widget && r.top < head.bottom - 1 };
        }));
      }
      assert.equal(seen.filter((s) => !s.widget).length, 9, "the row first");
      assert.deepEqual(seen.slice(9).map((s) => s.widget), ["server-name", "greeting", "clock", "bookmarks", "drive", "cinema:trending", "notes:recent", "notes:quick", "search:box", "translate:quick", "wiki:featured", "wiki:today", "weather:current", "weather:forecast"]);
      assert.deepEqual(seen.filter((s) => s.covered), [], "a focused widget is never under the search");
      const since = saves.length;
      await page.locator('[data-gallery-widget="clock"]').getByRole("button", { name: "Add Clock" }).focus();
      await page.keyboard.press("Enter");
      const added = (await lastSave(since)).at(-1);
      assert.equal(added.widgetType, "clock");
      await page.getByText("Clock added to your home.").waitFor();
      // It has the size it was shown with.
      const [preview, onHome] = await Promise.all(['[data-gallery-widget="clock"] [data-widget-body]', "[data-widget-id] [data-widget-body]"].map((s) => page.locator(s).first().boundingBox()));
      assert.ok(Math.abs(preview.width / preview.height / (onHome.width / onHome.height) - 1) < 0.02, `shown at ${preview.width} × ${preview.height}, added at ${onHome.width} × ${onHome.height}`);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    // The design comes from the studio itself.
    const probe = await openPage(browser, origin, { path: url("none") });
    const design = await probe.page.evaluate(() => window.__design);
    await probe.page.context().close();
    for (const [what, title] of Object.entries({
      "a short name": named("Bo"), "The Riveras": named("The Riveras"), "a name of 30 letters": named("The Montgomery-Fitzgerald Home"), "a Title Studio title": named("Casa Rivera", { ...inter, mytitle: design }),
    })) {
      await t.test(`previews are drawn as on the home, light and dark: ${what}`, async (t) => {
        branding = title;
        t.after(() => { branding = named("The Riveras"); });
        await Promise.all([false, true].map(async (dark) => {
          const { page, errors } = await home(browser, origin, { dark });
          await openGallery(page);
          const all = await looks(page);
          for (const [type, { home: h, preview: p, tile }] of Object.entries(all)) {
            const at = `${type}, ${dark ? "dark" : "light"}`;
            for (const part of ["background", "border", "radius", "padding", "shadow"]) assert.equal(p[part], h[part], `${at}: ${part}`);
            // The title by its own letters: its box on the home may stay a few px off them (that is not worth a save).
            const drawn = (look) => type === "server-name" ? (look.art[0] ?? look.texts[0].rect) : look.rect;
            const shape = (drawn(p).width / drawn(p).height) / (drawn(h).width / drawn(h).height);
            assert.ok(Math.abs(shape - 1) < 0.02, `${at}: the preview is ${p.rect.width} × ${p.rect.height}, on the home ${h.rect.width} × ${h.rect.height}`);
            assert.ok(p.rect.height <= 201 && p.rect.width <= h.rect.width + 1, `${at}: never above its real size, at most 200 px high: ${JSON.stringify(p.rect)} of ${JSON.stringify(h.rect)}`);
            assert.ok(inside({ x: p.rect.x - 12, y: p.rect.y - 12, width: p.rect.width + 24, height: p.rect.height + 24 }, tile), `${at}: 12 px free around it`);
            if (type !== "clock") assert.deepEqual(p.texts.map((x) => x.text), h.texts.map((x) => x.text), at);
            assert.deepEqual(p.texts.map((x) => x.color), h.texts.map((x) => x.color), `${at}: the text's colours`);
            if (type === "clock" || type === "server-name") {
              const parts = [...p.texts.map((x) => x.rect), ...p.art];
              assert.ok(parts.length >= (type === "clock" ? 2 : 1), `${at}: something is drawn`);
              for (const r of parts) assert.ok(inside(r, p.rect, 1.5), `${at}: ${JSON.stringify(r)} lies whole inside ${JSON.stringify(p.rect)}`);
            }
          }
          // The same ground as the home.
          const grounds = await page.evaluate(() => {
            const image = (el) => getComputedStyle(el).backgroundImage;
            return { home: image(document.querySelector("[data-wallpaper-picture]")), tiles: [...new Set([...document.querySelectorAll("[data-gallery-ground]")].map(image))] };
          });
          assert.deepEqual(grounds.tiles, [grounds.home]);
          assert.deepEqual(errors, []);
          await page.context().close();
        }));
      });
    }

    await t.test("a live wallpaper is copied once, not run again, and again when it goes dark", async () => {
      const { page, errors } = await home(browser, origin, { path: url("full", { type: "animated", settings: { animatedStyle: "aurora" } }) });
      await page.locator("[data-wallpaper] canvas").first().waitFor();
      await page.waitForTimeout(500);
      const running = () => page.evaluate(() => document.querySelectorAll("canvas").length);
      const before = await running();
      await openGallery(page);
      const ground = () => page.locator("[data-gallery-ground]").evaluateAll((all) => [...new Set(all.map((el) => getComputedStyle(el).backgroundImage))]);
      const light = await ground();
      assert.equal(light.length, 1);
      assert.match(light[0], /^url\("data:image\/jpeg/);
      assert.equal(await running(), before, "no painter more than before");
      await page.emulateMedia({ colorScheme: "dark" });
      await page.waitForTimeout(600);
      assert.ok((await ground())[0] !== light[0], "copied again in its dark colours");
      assert.equal(await running(), before);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await t.test("at most six app widgets are live, in the home's own frame; the others show their icon and name", async () => {
      const { page } = await home(browser, origin, { width: 1440, height: 3600 });
      await openGallery(page);
      const frames = page.locator("[data-gallery-widget] iframe");
      assert.equal(await frames.count(), 6);
      assert.ok(await frames.first().getAttribute("sandbox"), "with the embed's sandbox");
      const still = page.locator('[data-gallery-widget="weather:forecast"] [data-widget-body]');
      assert.equal(await still.locator("img, svg").count() > 0, true);
      assert.equal(await still.innerText(), "Forecast");
      await page.context().close();
    });

    await t.test("on a phone a widget stands at its tile's size, in the size picked", async () => {
      const { page, errors } = await home(browser, origin, { width: 390, height: 844, mobile: true });
      const strip = await page.locator('[data-home-key="w:s"]').boundingBox();
      await openGallery(page, true);
      const body = page.locator('[data-gallery-widget="server-name"] [data-widget-body]');
      const small = await body.boundingBox();
      assert.ok(Math.abs(small.width - strip.width) < 1.5 && Math.abs(small.height - strip.height) < 1.5, `${JSON.stringify(small)} is not ${JSON.stringify(strip)}`);
      await page.locator('[data-gallery-widget="server-name"]').getByRole("radio", { name: "Medium" }).click();
      await page.waitForTimeout(400);
      const medium = await body.boundingBox();
      assert.ok(medium.height > 1.8 * small.height);
      const title = await body.locator("h1").boundingBox();
      assert.ok(inside(title, medium) && title.width > 0.9 * medium.width, `the title fills its tile (${title.width} of ${medium.width})`);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await t.test("the widget settings say what the home draws, and Save without a change draws the same", async () => {
      const { page, errors } = await home(browser, origin, { path: url("clocks") });
      await page.getByRole("button", { name: "Edit home" }).click();
      const drawn = (id) => page.locator(`[data-widget-id="${id}"] [data-widget-body]`).evaluate((el) => { const s = getComputedStyle(el); return [s.backgroundColor, s.borderTopWidth, s.padding]; });
      const settings = async (id) => {
        await page.locator(`[data-widget-id="${id}"]`).hover();
        await page.locator(`[data-widget-id="${id}"]`).getByRole("button", { name: "Widget settings" }).click();
        return page.getByRole("dialog");
      };
      // A clock on a card shows its time and date whole.
      for (const id of ["c1", "c3", "c4", "c5"]) {
        const cut = () => page.locator(`[data-widget-id="${id}"] [data-widget-body]`).evaluate((el) => {
          const room = el.firstElementChild.getBoundingClientRect();
          const [time, date] = [...el.querySelectorAll("span")].map((x) => x.getBoundingClientRect());
          return Math.max(room.top - time.top, date.bottom - room.bottom);
        });
        for (let i = 0; i < 20 && (await cut()) > 0.5; i++) await page.waitForTimeout(100);
        assert.ok((await cut()) <= 0.5, `${id} is cut by ${await cut()} px`);
      }
      for (const [id, choice] of [["c1", "None"], ["c2", "None"], ["c3", "Card"], ["c4", "Card"], ["c5", "Colour"]]) {
        const before = await drawn(id);
        const dialog = await settings(id);
        assert.deepEqual(await dialog.getByRole("radio").evaluateAll((all) => all.map((r) => r.closest("label").textContent)), ["None", "Card", "Colour"]);
        assert.ok(await dialog.getByRole("radio", { name: choice }).isChecked(), `${id}: ${choice}`);
        await dialog.getByRole("button", { name: "Save" }).click();
        await dialog.waitFor({ state: "detached" });
        assert.deepEqual(await drawn(id), before, `${id} is drawn as before`);
      }
      // Colour takes the colour it shows.
      let since = saves.length;
      let dialog = await settings("c1");
      await dialog.getByText("Colour", { exact: true }).click();
      const shown = await dialog.locator('input[type="color"]').inputValue();
      await dialog.getByRole("button", { name: "Save" }).click();
      const saved = (await lastSave(since)).find((w) => w.settings.homeKey === "c1").settings;
      assert.deepEqual([saved.backgroundStyle, saved.customBackgroundColor], ["custom", shown]);
      // Settled before the next one: Escape closes the dialog and leaves editing on.
      dialog = await settings("c3");
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
      assert.equal(await page.getByRole("button", { name: "Edit home" }).count(), 0);

      // The greeting's name, and back to the profile's.
      const greeting = page.locator('[data-widget-id="g"]');
      since = saves.length;
      dialog = await settings("g");
      await dialog.getByLabel("Display name").fill("Mimi");
      await dialog.getByRole("button", { name: "Save" }).click();
      await greeting.getByText("Mimi").waitFor();
      const kept = await lastSave(since);
      assert.equal(kept.find((w) => w.settings.homeKey === "g").settings.displayName, "Mimi");
      // The home as it is saved, opened anew.
      const again = await home(browser, origin, { path: `${url()}&widgets=${encodeURIComponent(JSON.stringify(kept.map((w, order) => ({ id: w.settings.homeKey, order, ...w }))))}` });
      await again.page.locator('[data-widget-id="g"]').getByText("Mimi").waitFor();
      await again.page.context().close();
      dialog = await settings("g");
      assert.equal(await dialog.getByLabel("Display name").inputValue(), "Mimi");
      await dialog.getByLabel("Display name").fill("");
      await dialog.getByRole("button", { name: "Save" }).click();
      await greeting.getByText("Maria").waitFor();

      // An app's widget goes by its own name.
      dialog = await settings("a");
      await dialog.getByRole("heading", { name: "Recent notes settings" }).waitFor();
      await page.keyboard.press("Escape");
      assert.match(await page.locator('[data-widget-id="a"]').getAttribute("aria-label"), /^Recent notes\./);
      assert.deepEqual(errors, []);
      await page.context().close();
    });
  });

  await t.test("a clock stays whole at every step while its side is held; a widget dragged out leaves its button working; Colour without a colour", async (t) => {
    await withSurface({ source, api }, async ({ browser, origin }) => {
      for (const settings of [{}, { backgroundStyle: "default" }]) await t.test(`the clock's side, ${settings.backgroundStyle ? "on a card" : "without a background"}`, async () => {
        const clock = [{ id: "c", widgetType: "clock", positionX: 30, positionY: 20, width: 14, height: 6, order: 0, page: 0, settings: { homeKey: "c", ...settings } }];
        const { page, errors } = await home(browser, origin, { path: `${url()}&widgets=${encodeURIComponent(JSON.stringify(clock))}` });
        await page.getByRole("button", { name: "Edit home" }).click();
        await page.evaluate(() => document.fonts.ready);
        await page.waitForTimeout(500);
        const grip = await page.locator('[data-widget-id="c"] [data-resize-handle="e"]').first().boundingBox();
        const [x, y] = [grip.x + grip.width / 2, grip.y + grip.height / 2];
        await page.mouse.move(x, y);
        await page.mouse.down();
        for (const dx of [60, 120, 180, 240, 120, -40]) {
          await page.mouse.move(x + dx, y);
          await page.waitForTimeout(120);
          const at = await page.locator('[data-widget-id="c"]').evaluate((el) => {
            const box = el.getBoundingClientRect();
            const [time, date] = [...el.querySelectorAll("[data-widget-body] span")].map((span) => span.getBoundingClientRect());
            return { box: [box.width, box.height], cut: Math.max(box.top - time.top, date.bottom - box.bottom) };
          });
          assert.ok(at.cut <= 0.5, `held ${dx} px out it is cut by ${at.cut} px (${at.box})`);
        }
        await page.mouse.up();
        assert.deepEqual(errors, []);
        await page.context().close();
      });

      await t.test("the first Enter after a drag adds the widget", async () => {
        const { page, errors } = await home(browser, origin, {});
        await openGallery(page);
        const widgets = page.locator("[data-widget-id]");
        const count = await widgets.count();
        const card = await page.locator('[data-gallery-widget="greeting"]').boundingBox();
        await page.mouse.move(card.x + 60, card.y + 30);
        await page.mouse.down();
        await page.mouse.move(700, 600, { steps: 6 });
        await page.mouse.up();
        await page.waitForTimeout(500);
        assert.equal(await widgets.count(), count + 1, "dragged onto the home");
        await page.locator('[data-gallery-widget="greeting"] button').first().focus();
        await page.keyboard.press("Enter");
        await page.waitForTimeout(500);
        assert.equal(await widgets.count(), count + 2, "added by the first Enter");
        assert.deepEqual(errors, []);
        await page.context().close();
      });

      await t.test("a widget saved as Colour without a colour shows none, and a click on Colour saves the one it then shows", async () => {
        const clock = [{ id: "c", widgetType: "clock", positionX: 60, positionY: 20, width: 14, height: 7, order: 0, page: 0, settings: { homeKey: "c", backgroundStyle: "custom" } }];
        const { page, errors } = await home(browser, origin, { path: `${url()}&widgets=${encodeURIComponent(JSON.stringify(clock))}` });
        await page.getByRole("button", { name: "Edit home" }).click();
        await page.locator('[data-widget-id="c"]').hover();
        await page.locator('[data-widget-id="c"]').getByRole("button", { name: "Widget settings" }).click();
        const dialog = page.getByRole("dialog");
        const tile = dialog.locator("label", { has: page.getByRole("radio", { name: "Colour" }) });
        const swatch = () => tile.locator("span").first().evaluate((el) => getComputedStyle(el).backgroundColor);
        assert.ok(await dialog.getByRole("radio", { name: "Colour" }).isChecked());
        assert.equal(await swatch(), "rgba(0, 0, 0, 0)", "as the home draws it");
        await tile.click();
        assert.equal(await swatch(), "rgb(59, 130, 246)");
        const since = saves.length;
        await dialog.getByRole("button", { name: "Save" }).click();
        assert.equal((await lastSave(since))[0].settings.customBackgroundColor, "#3b82f6");
        assert.deepEqual(errors, []);
        await page.context().close();
      });
    });
  });

  await t.test("a finger on a widget scrolls the gallery and adds nothing; Title Studio keeps its own Escape and its sheet", async () => {
    await withSurface({ source, api }, async ({ browser, origin }) => {
      const touch = await home(browser, origin, { width: 1024, height: 700, mobile: true });
      await touch.page.getByRole("button", { name: "Edit home" }).click();
      await touch.page.getByRole("button", { name: "Add widget" }).first().click();
      const card = touch.page.locator("[data-gallery-widget]").nth(1);
      await card.waitFor();
      await touch.page.waitForTimeout(700);
      const box = await card.boundingBox();
      const count = await touch.page.locator("[data-widget-id]").count();
      const cdp = await touch.page.context().newCDPSession(touch.page);
      const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
      let at = Date.now() / 1000;
      const finger = (type, points) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points, timestamp: (at += 0.016) });
      await finger("touchStart", [{ x, y, id: 1 }]);
      for (let i = 1; i <= 15; i++) await finger("touchMove", [{ x, y: y - i * 14, id: 1 }]);
      await finger("touchEnd", []);
      await touch.page.waitForTimeout(300);
      const after = await card.boundingBox();
      assert.ok(box.y - after.y > 150, `the list scrolled (${box.y - after.y} px)`);
      assert.equal(await touch.page.locator("[data-widget-id]").count(), count, "nothing was added");
      await touch.page.context().close();

      const desk = await home(browser, origin, {});
      await desk.page.getByRole("button", { name: "Edit home" }).click();
      const greeting = desk.page.locator('[data-widget-id="g"]');
      await greeting.hover();
      await greeting.getByRole("button", { name: "Widget settings" }).click();
      const dialog = desk.page.getByRole("dialog", { name: "Greeting settings" });
      await dialog.locator(".mytitle-scope [aria-expanded]").first().click();
      await dialog.locator(".t-gallery").waitFor();
      await desk.page.keyboard.press("Escape");
      await dialog.locator(".t-gallery").waitFor({ state: "detached" });
      assert.ok(await dialog.isVisible(), "the settings stay open");
      await desk.page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
      await desk.page.getByRole("button", { name: "Done" }).first().waitFor();
      await desk.page.context().close();

      const phone = await home(browser, origin, { width: 390, height: 844, mobile: true });
      await phone.page.evaluate(() => window.dispatchEvent(new CustomEvent("youeye:edit-home")));
      await phone.page.locator('[data-home-key="w:g"]').getByRole("button", { name: /ettings/ }).click();
      await phone.page.locator(".mytitle-scope [aria-expanded]").first().click();
      await phone.page.locator(".t-sheet").waitFor();
      await phone.page.waitForTimeout(400);
      const sheet = await phone.page.locator(".t-sheet").boundingBox();
      assert.deepEqual([sheet.x, sheet.width, Math.round(sheet.y + sheet.height)], [0, 390, 844], "the sheet stands at the bottom of the screen");
      assert.deepEqual([...touch.errors, ...desk.errors, ...phone.errors], []);
      await phone.page.context().close();
    });
  });

  await t.test("a greeting's saved title is drawn whatever its name and language are now", async () => {
    // The title's font has neither Cyrillic nor the letters of the Russian greeting.
    const shown = async (locale, displayName, font) => withSurface({ source, api, locale }, async ({ browser, origin }) => {
      const messages = JSON.parse(await readFile(join(import.meta.dirname, `../messages/${locale}.json`), "utf8"));
      const { page, errors } = await openPage(browser, origin, { path: `${url("titled")}&name=${encodeURIComponent(displayName)}` });
      page.setDefaultTimeout(8000);
      const design = await page.evaluate(() => window.__savedTitle);
      const what = `${locale}, ${displayName}`;
      const fonts = () => page.evaluate(() => performance.getEntriesByType("resource").map((r) => r.name).filter((name) => name.includes("/mytitle/fonts/")).join(" "));
      const drawn = async (where) => {
        await where.locator(".artwork svg path[d]").first().waitFor({ state: "attached" });
        assert.equal(await where.locator(".font-error").count(), 0, what);
        assert.ok(await where.locator(".artwork svg path[d]").evaluateAll((all) => all.some((path) => path.getAttribute("d").length > 200)), what);
      };
      const widget = page.locator('[data-widget-id="g"]');
      await drawn(widget);
      assert.equal(/righteous/i.test(await fonts()), font === "righteous", what);
      assert.match(await widget.locator(".greeting-studio-title").getAttribute("aria-label"), new RegExp(`, ${displayName}$`));
      // Its settings show the same words, and keep the saved title as long as nobody changes it.
      await page.getByRole("button", { name: messages.shell.editHome }).first().click();
      await widget.hover();
      await widget.getByRole("button", { name: messages.widgetGrid.widgetSettings }).click();
      const dialog = page.getByRole("dialog");
      await drawn(dialog.locator(".wild-studio"));
      assert.equal(await dialog.locator(".wild-studio").getByText("Maria").count() > 0 && displayName !== "Maria", false, what);
      const since = saves.length;
      await dialog.getByRole("button", { name: messages.common.save, exact: true }).click();
      await dialog.waitFor({ state: "detached" });
      await page.waitForTimeout(300);
      assert.deepEqual(saves.slice(since).map(([w]) => w.settings.mytitle), saves.slice(since).map(() => design), what);
      assert.deepEqual(errors, []);
    });
    await shown("en", "Миша", "other");
    await shown("ru", "Maria", "other");
    await shown("en", "Maria", "righteous");
  });

  await t.test("in German nothing of the widgets' own words is English", async () => {
    const words = async (locale) => {
      const { widgets } = JSON.parse(await readFile(join(import.meta.dirname, `../messages/${locale}.json`), "utf8"));
      const all = [];
      const walk = (v) => { if (typeof v === "string") all.push(v); else Object.values(v).forEach(walk); };
      [widgets.catalog, widgets.clockThemes, widgets.clockCategories].forEach(walk);
      return all;
    };
    const [english, german] = [await words("en"), await words("de")];
    // Words both languages share (Terminal, Retro) are not a fault.
    const only = english.filter((w) => !german.includes(w));
    await withSurface({ source, api, locale: "de" }, async ({ browser, origin }) => {
      const { page } = await home(browser, origin, {});
      const de = JSON.parse(await readFile(join(import.meta.dirname, "../messages/de.json"), "utf8"));
      await page.getByRole("button", { name: de.dashboardShell?.editHome ?? /Startseite|bearbeiten/i }).first().click();
      const clean = async (where, locator) => {
        const text = await locator.evaluate((el) => [el.innerText, ...[...el.querySelectorAll("[aria-label],[title]")].flatMap((x) => [x.getAttribute("aria-label"), x.getAttribute("title")])].filter(Boolean).join("\n").split("\n").map((l) => l.trim()));
        assert.deepEqual(text.filter((line) => only.includes(line)), [], where);
      };
      for (const id of ["c", "g", "b"]) {
        await page.locator(`[data-widget-id="${id}"]`).hover();
        await page.locator(`[data-widget-id="${id}"]`).getByRole("button", { name: de.widgetGrid.widgetSettings }).click();
        await clean(`the settings of ${id}`, page.getByRole("dialog"));
        await page.keyboard.press("Escape");
      }
      await page.getByRole("button", { name: de.widgetGrid.addWidget }).first().click();
      await page.locator("[data-gallery-widget]").first().waitFor();
      await page.waitForTimeout(300);
      await clean("the gallery", page.locator("[data-gallery-header]").locator(".."));
      await page.getByRole("searchbox").fill(de.widgets.catalog.clock.name);
      assert.ok(await page.locator('[data-gallery-widget="clock"]').count(), "the search finds the translated name");
      await page.context().close();
    });
  });
});

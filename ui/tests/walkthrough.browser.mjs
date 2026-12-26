// YOUEYE_BROWSER_TEST=1 node --test tests/walkthrough.browser.mjs
// Real header, same-origin drawer frame, phone home, sheet and account menus against a fixture API.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { skip, withSurface, openPage } from "./browser/harness.mjs";

const source = `
  import { Navbar } from "@/components/layout/navbar";
  import { PhoneHome } from "@/components/dashboard/phone-home";
  import { Walkthrough } from "@/components/walkthrough/walkthrough";
  import Drawer from "@/app/embed/drawer/page";
  if (matchMedia("(prefers-color-scheme: dark)").matches) document.documentElement.classList.add("dark");
  function Fixture() {
    if (location.pathname === "/embed/drawer") return <Drawer />;
    if (location.pathname.startsWith("/embed/")) return null;
    const params = new URLSearchParams(location.search);
    const admin = !params.has("member");
    return <>
      <Navbar username="Sam" email="person@example.test" isAdmin={admin} siteName="Maple" hideOnPhone />
      <main style={{position:"fixed",inset:0,background:matchMedia("(prefers-color-scheme: dark)").matches ? "#263441" : "#e0ecf2"}}>
        {innerWidth <= 640 && <PhoneHome widgets={[]} initialLayout={null} renderWidgetGallery={() => null}
          onOpenWallpaper={() => {}} onOpenSettings={() => {}} />}
      </main>
      <Walkthrough name="Sam" isAdmin={admin} unseen={!params.has("seen")} unfinished={!params.has("done")} />
    </>;
  }
`;

const dir = process.env.WALKTHROUGH_SHOTS;
const button = (page, name) => page.locator(".ye-tour-panel").getByRole("button", { name, exact: true });
async function settled(page, stop) {
  const panel = page.locator(`[data-stop="${stop}"]`);
  await panel.waitFor({ timeout: 4000 });
  await page.waitForTimeout(stop === "welcome" ? 240 : 760);
  return panel;
}
async function checkStop(page, id, n, count) {
  const panel = await settled(page, id);
  const state = await panel.evaluate(el => {
    const rect = node => node.getBoundingClientRect().toJSON();
    const light = document.querySelector(".ye-tour-light");
    return { panel: rect(el), light: rect(light), tip: rect(el.querySelector(".ye-tour-tip")), side: el.dataset.side,
      dots: el.querySelectorAll("[data-dot]").length, focused: document.activeElement.textContent,
      transition: getComputedStyle(light).transitionDuration, width: innerWidth, height: innerHeight };
  });
  const { panel: b, light: l, tip, side, width, height } = state;
  const info = id + " " + JSON.stringify(state);
  assert.equal(state.dots, count, info);
  assert.equal(await panel.locator("[data-primary]").getAttribute("aria-describedby"), "tour-title tour-text tour-progress");
  assert.equal(state.focused, n === count ? "Done" : "Next", info);
  assert.equal(await button(page, "Skip").count(), n === count ? 0 : 1);
  assert.equal(await button(page, "Back").count(), n === 1 ? 0 : 1);
  assert.ok(b.left >= 11 && b.top >= 11 && b.right <= width - 11 && b.bottom <= height - 11, info);
  assert.ok(l.width && l.height && (b.right <= l.left || b.bottom <= l.top || b.top >= l.bottom || b.left >= l.right), info);
  const x = side === "left" ? tip.right : side === "right" ? tip.left : tip.x + tip.width / 2;
  const y = side === "below" ? tip.top : side === "above" ? tip.bottom : tip.y + tip.height / 2;
  assert.ok(Math.hypot(Math.max(l.left - x, x - l.right, 0), Math.max(l.top - y, y - l.bottom, 0)) <= 10, info);
  return state;
}

test("the first visit, replay, dismissal and keyboard on the dashboard", { skip, timeout: 150000 }, async () => {
  let chat = true, drive = true;
  const api = ({ path }) => {
    if (path.endsWith("/walkthrough-seen")) return { json: { first: true } };
    if (path.endsWith("/header/config")) return { json: { branding: { site_name: "Maple" } } };
    if (path.endsWith("/apps/drawer")) {
      const entries = [...(drive ? [["platform-drive", "Drive"]] : []), ...(chat ? [["open-webui", "Open WebUI"]] : []),
        ["notes", "Notes"], ["weather", "Weather"]];
      const apps = entries.map(([id, name], order) => ({ id, name, order, launcher_order: order, launcher_visible: true,
        icon: id === "platform-drive" ? "/icons/drive.svg" : null, url: "/app/" + id, status: "running", folder_id: null }));
      return { json: { apps, pins: [], suggestions: apps.map(a => a.id), folders: [] } };
    }
    return { json: { unread_count: 0, notifications: [] } };
  };
  await withSurface({ source, api }, async ({ browser, origin, calls }) => {
    if (dir) mkdirSync(dir, { recursive: true });
    for (const [width, height, dark, admin, withChat, withDrive] of [
      [1440, 900, false, true, true, true], [1024, 640, true, false, false, true],
      [390, 844, false, true, true, true], [390, 844, true, false, false, true],
      [1024, 640, false, true, true, false], [1440, 900, true, false, false, false],
    ]) {
      chat = withChat;
      drive = withDrive;
      const mobile = width === 390;
      const { page, errors } = await openPage(browser, origin, { width, height, dark, mobile, path: admin ? "/" : "/?member" });
      page.setDefaultTimeout(3500);
      const press = el => mobile ? el.tap() : el.click();
      const shot = async id => { if (dir) await page.screenshot({ path: join(dir, width + (dark ? "-dark-" : "-light-") + id + ".png") }); };
      const welcome = await settled(page, "welcome");
      for (const name of ["dots", "picture", "bell", "search", "all", "you"]) {
        assert.equal(await page.locator(`[data-walkthrough="${name}"]`).count(), 1);
      }
      const ids = ["apps", ...(drive ? ["drive"] : []), "more", "you"];
      assert.match(await welcome.innerText(), new RegExp("in " + ids.length + " stops"));
      await shot("welcome");
      await press(button(page, "Show me"));
      for (const [i, id] of ids.entries()) {
        await checkStop(page, id, i + 1, ids.length);
        await shot(id);
        const words = await page.locator("[data-stop]").innerText();
        if (id === "drive") {
          assert.match(words, /^Drive\n+Your files, kept on your box\./);
          // The chat app sits next to Drive. The light is on Drive alone.
          const layer = mobile ? page : page.frameLocator('iframe[src^="/embed/drawer"]');
          const tile = app => layer.locator(mobile ? `[data-home-key="a:${app}"]` : `[data-flip-key="app:${app}"]`).first().boundingBox();
          const light = await page.locator(".ye-tour-light").boundingBox();
          const covers = box => Math.min(light.x + light.width, box.x + box.width) - Math.max(light.x, box.x) > box.width / 2
            && Math.min(light.y + light.height, box.y + box.height) - Math.max(light.y, box.y) > box.height / 2;
          assert.ok(covers(await tile("platform-drive")));
          if (withChat) assert.ok(!covers(await tile("open-webui")));
          if (!mobile) {
            // Rows touch. The light must not cut into the heading above (4px of space below its words) or the next row's icon.
            const heading = await layer.getByText("Suggested apps", { exact: true }).boundingBox();
            const next = await layer.locator("[data-drawer-row]").nth(1).boundingBox();
            assert.ok(light.y >= heading.y + heading.height - 4 && light.y + light.height <= next.y + 6, JSON.stringify({ light, heading, next }));
          }
        }
        if (id === "more") {
          const layer = mobile ? page : page.frameLocator('iframe[src^="/embed/drawer"]');
          assert.equal(await layer.locator('[data-walkthrough="drawer"]').count(), 1);
          assert.equal(await layer.locator('[data-walkthrough="settings"]').count(), 1);
          assert.equal(await layer.locator('[data-walkthrough="market"]').count(), admin ? 1 : 0);
          assert.equal(words.includes("Market"), admin);
          assert.equal(words.includes("Set up AI in Settings."), admin);
          assert.equal(words.includes("Search opens this"), mobile);
        }
        if (!mobile) {
          const frame = page.locator('iframe[src^="/embed/drawer"]');
          assert.equal(await frame.evaluate(el => el.style.opacity), id === "you" ? "0" : "1");
          assert.equal(await frame.evaluate(el => el.contentDocument.activeElement.tagName === "INPUT"), false);
        } else assert.equal(await page.locator('[data-app-drawer="sheet"]').count(), id === "more" ? 1 : 0);
        await press(button(page, i + 1 === ids.length ? "Done" : "Next"));
      }
      assert.equal(await page.locator(".ye-tour-panel").count(), 0);
      // Finished: the button is gone, and the way back is Settings, Profile, which opens this address.
      assert.equal(await page.locator("[data-tour-open]").count(), 0);
      await page.goto(origin + (admin ? "/?seen&done&walkthrough=1" : "/?member&seen&done&walkthrough=1"));
      await settled(page, "welcome");
      await press(button(page, "Not now"));
      await page.locator(".ye-tour-note").waitFor();
      await page.waitForTimeout(600);
      await shot("reminder");
      await press(button(page, "OK"));
      assert.equal(await page.locator(".ye-tour-note").count(), 0);
      assert.deepEqual(errors, []);
      await page.context().close();
    }
    assert.equal(calls.filter(c => c.path.endsWith("/walkthrough-seen") && c.method === "POST").length, 6);
    const { page, errors } = await openPage(browser, origin, { reducedMotion: true, path: "/?seen&walkthrough=1&keep=yes#home" });
    page.setDefaultTimeout(3500);
    await settled(page, "welcome");
    assert.equal(new URL(page.url()).search, "?seen=&keep=yes");
    assert.equal(new URL(page.url()).hash, "#home");
    await page.keyboard.press("Enter");
    assert.equal((await checkStop(page, "apps", 1, 3)).transition, "0s");
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement.textContent), "Skip");
    await page.keyboard.press("Shift+Tab");
    assert.equal(await page.evaluate(() => document.activeElement.textContent), "Next");
    await page.keyboard.press("ArrowRight");
    await settled(page, "more");
    await page.setViewportSize({ width: 1024, height: 640 });
    await checkStop(page, "more", 2, 3);
    await page.keyboard.press("ArrowLeft");
    await settled(page, "apps");
    await page.mouse.click(8, 8);
    await page.keyboard.press("Escape");
    await page.locator(".ye-tour-note").waitFor();
    await page.reload();
    await page.waitForTimeout(950);
    assert.equal(await page.locator(".ye-tour-panel").count(), 0);
    await page.locator("[data-tour-open]").click();
    await button(page, "Show me").click();
    await button(page, "Skip").click();
    await page.locator(".ye-tour-note").waitFor();
    assert.deepEqual(errors, []);
    await page.context().close();

    // A cold drawer that is still loading after someone has read the welcome for a while.
    const slow = await browser.newPage();
    slow.setDefaultTimeout(4500);
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    await slow.route("**/embed/drawer?*", async route => { await gate; await route.continue(); });
    await slow.goto(origin + "/?seen&walkthrough=1", { waitUntil: "domcontentloaded" });
    await settled(slow, "welcome");
    await slow.waitForTimeout(2100);
    await button(slow, "Show me").click();
    await slow.waitForTimeout(150);
    assert.equal(await slow.locator('[data-stop="welcome"]').count(), 1, "no unpositioned bubble while the frame loads");
    release();
    await checkStop(slow, "apps", 1, 3);
    await slow.close();
  });
});

test("a slow app list cannot make the welcome promise three stops before Drive appears", { skip, timeout: 45000 }, async () => {
  const api = ({ path }) => {
    if (path.endsWith("/header/config")) return { json: { branding: { site_name: "Maple" } } };
    if (path.endsWith("/apps/drawer")) return { json: {
      apps: [{ id: "platform-drive", name: "Drive", order: 0, launcher_order: 0, launcher_visible: true,
        url: "/app/platform-drive", status: "running", folder_id: null }],
      pins: [], suggestions: ["platform-drive"], folders: [],
    } };
    return { json: { unread_count: 0, notifications: [] } };
  };
  await withSurface({ source, api }, async ({ browser, origin }) => {
    for (const mobile of [false, true]) {
      const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
        isMobile: mobile, hasTouch: mobile });
      page.setDefaultTimeout(5000);
      const gate = Promise.withResolvers();
      await page.route("**/api/v1/apps/drawer", async route => { await gate.promise; await route.continue(); });
      const pending = page.waitForRequest("**/api/v1/apps/drawer");
      await page.goto(origin + "/?seen&walkthrough=1");
      await pending;
      const welcome = await settled(page, "welcome");
      // Let the frame load, the drawer show placeholders and the initial measurement window expire.
      await page.waitForTimeout(2200);
      if (dir) {
        mkdirSync(dir, { recursive: true });
        await page.screenshot({ path: join(dir, (mobile ? "390" : "1440") + "-pending.png") });
      }
      const text = await welcome.locator("#tour-text").innerText();
      gate.resolve();
      assert.equal(text, "A quick look at where things are.");
      const tile = mobile ? page.locator('[data-home-key="a:platform-drive"]')
        : page.frameLocator('iframe[src^="/embed/drawer"]').locator('[data-flip-key="app:platform-drive"]');
      await tile.waitFor({ state: "attached" });
      await button(page, "Show me").click();
      await checkStop(page, "apps", 1, 4);
      await button(page, "Next").click();
      await checkStop(page, "drive", 2, 4);
      await page.close();
    }
  });
});

test("Drive has its stop when the app list answers only after Show me, or fails the first time", { skip, timeout: 150000 }, async () => {
  const apps = [{ id: "platform-drive", name: "Drive", order: 0, launcher_order: 0, launcher_visible: true,
    url: "/app/platform-drive", status: "running", folder_id: null }];
  const api = ({ path }) => {
    if (path.endsWith("/header/config")) return { json: { branding: { site_name: "Maple" } } };
    if (path.endsWith("/apps/drawer")) return { json: { apps, pins: [], suggestions: ["platform-drive"], folders: [] } };
    return { json: { unread_count: 0, notifications: [] } };
  };
  await withSurface({ source, api }, async ({ browser, origin }) => {
    async function open(mobile, answer) {
      const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
        isMobile: mobile, hasTouch: mobile });
      page.setDefaultTimeout(5000);
      await page.route("**/api/v1/apps/drawer", answer);
      const asked = page.waitForRequest("**/api/v1/apps/drawer");
      await page.goto(origin + "/?seen&walkthrough=1");
      await asked;
      const welcome = await settled(page, "welcome");
      assert.equal(await welcome.locator("#tour-text").innerText(), "A quick look at where things are.");
      return page;
    }
    for (const mobile of [false, true]) {
      // Within the wait the tour starts with the right dots. After it, the open stop catches up before Next.
      for (const late of [700, 3200]) {
        const gate = Promise.withResolvers();
        const page = await open(mobile, async route => { await gate.promise; await route.continue(); });
        await button(page, "Show me").click();
        await page.waitForTimeout(late);
        assert.equal(await page.locator('[data-stop="apps"]').count(), late > 2000 ? 1 : 0);
        gate.resolve();
        await page.waitForFunction(() => document.querySelectorAll('[data-stop="apps"] [data-dot]').length === 4);
        await checkStop(page, "apps", 1, 4);
        await button(page, "Next").click();
        await checkStop(page, "drive", 2, 4);
        await page.close();
      }
    }
    // The apps answer as the wait runs out, while the drawer is still growing to its full size. The light goes with it.
    for (const late of [1850, 1950, 2000]) {
      const gate = Promise.withResolvers();
      const page = await open(false, async route => { await gate.promise; await route.continue(); });
      // Count from the press in the page itself, so a slow test machine does not move the answer.
      await page.evaluate(() => addEventListener("click", () => { window.pressed = performance.now(); }, { capture: true, once: true }));
      await button(page, "Show me").click();
      await page.waitForFunction(ms => performance.now() - window.pressed >= ms, late, { polling: "raf" });
      gate.resolve();
      await checkStop(page, "apps", 1, 4);
      await page.waitForTimeout(1500);
      const light = await page.locator(".ye-tour-light").boundingBox();
      const drawer = await page.frameLocator('iframe[src^="/embed/drawer"]').locator('[data-walkthrough="drawer"]').boundingBox();
      for (const [side, wanted] of Object.entries({ x: drawer.x - 8, y: drawer.y - 8, width: drawer.width + 16, height: drawer.height + 16 })) {
        assert.ok(Math.abs(light[side] - wanted) <= 1, late + " ms: " + side + " " + JSON.stringify({ light, drawer }));
      }
      await page.close();
    }
    // The first read fails. The drawer reads again as it opens.
    let failed = false;
    const page = await open(false, route => failed ? route.continue() : route.fulfill({ status: 503, body: "{}" }));
    failed = true;
    await button(page, "Show me").click();
    await checkStop(page, "apps", 1, 4);
    await page.close();
  });
});

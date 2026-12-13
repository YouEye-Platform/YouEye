// The phone's sheets by touch in a real browser (Chromium's touch input through CDP, so the list's own scrolling
// takes part): a sheet rises with the sheet spring and the backdrop's dimming follows it; dragged down by its handle
// it follows 1:1 (and resists upwards); let go a quarter of the way it springs back, half way it closes, a short flick
// closes it; from its list it drags only while the list is at its top, and a touch something in the list takes first
// never moves it; a new touch catches it mid-way; Escape closes it and focus goes back to the opener; with Reduce
// Motion it fades; while it slides away it shows what it showed. The Control Panel's sheet moves the same way, and its `flush` body (a frame) never drags it.
// YOUEYE_BROWSER_TEST=1 node --test tests/bottom-sheet.browser.mjs   (skips without it)
import test from "node:test";
import assert from "node:assert/strict";
import { skip, withSurface, openPage } from "./browser/harness.mjs";

const W = 390;
const H = 844;

const source = `
  import { useEffect, useState } from "react";
  import { BottomSheet } from "@/components/layout/bottom-sheet";
  import { BottomSheet as PanelSheet } from "../control-panel/src/components/control-surface/bottom-sheet";
  window.__closes = 0;
  // A row that takes its touch at once (as a held icon being moved does): it cancels the touchmove on the window.
  function Taker() {
    return <div data-taker="" style={{ height: 60 }} onTouchStart={() => {
      const take = (e) => e.preventDefault();
      addEventListener("touchmove", take, { capture: true, passive: false });
      addEventListener("touchend", () => removeEventListener("touchmove", take, { capture: true }), { once: true });
    }}>Held icon</div>;
  }
  // A row that takes its touch only after a hold (as the drawer's reorder does at 350 ms).
  function LateTaker() {
    return <div data-late-taker="" style={{ height: 60 }} onTouchStart={() => {
      const at = performance.now();
      const take = (e) => { if (performance.now() - at > 300) e.preventDefault(); };
      addEventListener("touchmove", take, { capture: true, passive: false });
      addEventListener("touchend", () => removeEventListener("touchmove", take, { capture: true }), { once: true });
    }}>Held later</div>;
  }
  // Content that grows after the sheet opened (a list that loaded).
  function Grows() {
    const [tall, setTall] = useState(false);
    useEffect(() => { const t = setTimeout(() => setTall(true), 300); return () => clearTimeout(t); }, []);
    return <div data-grows="" style={{ height: tall ? 600 : 120 }}>Notifications</div>;
  }
  function Fixture() {
    const [open, setOpen] = useState(null);
    const close = () => { window.__closes += 1; setOpen(null); };
    const rows = Array.from({ length: 40 }, (_, i) => <div key={i} style={{ height: 44 }}>Row {i}</div>);
    return <div style={{ padding: 20 }}>
      <button id="open-ui" onClick={() => setOpen("ui")}>Open</button>
      <button id="open-cp" onClick={() => setOpen("cp")}>Open panel</button>
      <button id="open-flush" onClick={() => setOpen("flush")}>Open flush</button>
      <button id="open-drop" onClick={() => setOpen("drop")}>Open gallery</button>
      <button id="open-grows" onClick={() => setOpen("grows")}>Open growing</button>
      <button id="open-cp-drop" onClick={() => setOpen("cp-drop")}>Open panel list</button>
      <BottomSheet open={open === "ui"} onClose={close} title="Apps" closeLabel="Close" tall><Taker /><LateTaker />{rows}</BottomSheet>
      <BottomSheet open={open === "grows"} onClose={close} title="You" closeLabel="Close"><Grows /></BottomSheet>
      <PanelSheet open={open === "cp-drop"} onClose={close} title="Apps" closeLabel="Close" tall flush>
        {open === "cp-drop" && <div id="cp-drop-content">Frame</div>}
      </PanelSheet>
      <BottomSheet open={open === "drop"} onClose={close} title="Wallpaper" closeLabel="Cancel" height="58dvh" dim={false}
        footer={open === "drop" && <div id="drop-footer">Colours</div>}>{open === "drop" && <div id="drop-content">Gallery</div>}</BottomSheet>
      <PanelSheet open={open === "cp"} onClose={close} title="You" closeLabel="Close">{rows}</PanelSheet>
      <PanelSheet open={open === "flush"} onClose={close} title="Apps" closeLabel="Close" tall flush>
        <iframe title="list" srcDoc="<body style='height:2000px'>frame</body>" style={{ flex: 1, border: 0 }} />
      </PanelSheet>
    </div>;
  }
`;

/** Touch through CDP: each dispatch waits for a frame, so every event says when it happened, `ms` apart. */
function touch(cdp) {
  let t = Date.now() / 1000;
  const send = (type, points, ms) => { t += ms / 1000; return cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points, timestamp: t }); };
  return {
    start: (x, y) => send("touchStart", [{ x, y, id: 1 }], 0),
    end: (ms = 16) => send("touchEnd", [], ms),
    async path(x0, y0, x1, y1, steps, ms = 16) {
      for (let i = 1; i <= steps; i++) await send("touchMove", [{ x: x0 + ((x1 - x0) * i) / steps, y: y0 + ((y1 - y0) * i) / steps, id: 1 }], ms);
    },
    async wait(page, ms) { await page.waitForTimeout(ms); t += ms / 1000; },
  };
}

async function until(page, fn, what, ms = 3000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await page.waitForTimeout(30);
  }
  assert.fail(`${what} (last: ${JSON.stringify(last)})`);
}

const sheetY = (page) => page.evaluate(() => {
  const panel = document.querySelector('[role="dialog"]');
  return panel ? new DOMMatrixReadOnly(getComputedStyle(panel).transform === "none" ? undefined : getComputedStyle(panel).transform).m42 : null;
});
const dim = (page) => page.evaluate(() => Number(document.querySelector('[role="dialog"]')?.previousElementSibling?.style.opacity || 1));
const closes = (page) => page.evaluate(() => window.__closes);
const travel = (page) => page.evaluate(() => document.querySelector('[role="dialog"]').offsetHeight + 16);

async function phone(browser, origin, options = {}) {
  const opened = await openPage(browser, origin, { width: W, height: H, mobile: true, ...options });
  const cdp = await opened.page.context().newCDPSession(opened.page);
  return { ...opened, finger: touch(cdp) };
}

/** Opens a sheet by its button and waits until it rests. */
async function openSheet(page, id) {
  await page.locator(`#${id}`).click();
  await page.locator('[role="dialog"]').waitFor();
  await until(page, async () => (await sheetY(page)) === 0, "the sheet rests in place");
}

/** The handle's centre (the grab area's top part). */
const handle = async (page) => {
  const b = await page.locator("[data-sheet-grab]").boundingBox();
  return { x: b.x + b.width / 3, y: b.y + 8 };
};

test("the phone's sheets by touch in a real browser", { skip }, async () => {
  await withSurface({ source, api: () => undefined }, async ({ browser, origin }) => {
    await test.test("it rises with a spring and the backdrop darkens with it", async () => {
      const { page, errors } = await phone(browser, origin);
      await page.locator("#open-ui").click();
      await page.locator('[role="dialog"]').waitFor();
      const first = await sheetY(page);
      assert.ok(first > 40, `it starts below its place (${first})`);
      assert.ok((await dim(page)) < 0.95, "the backdrop is not yet fully dark");
      await until(page, async () => (await sheetY(page)) === 0, "it settles in place");
      assert.equal(await dim(page), 1);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("dragged by the handle it follows 1:1; a quarter springs back, half way closes", async () => {
      const { page, errors, finger } = await phone(browser, origin);
      await openSheet(page, "open-ui");
      const h = await handle(page);
      const tr = await travel(page);
      await finger.start(h.x, h.y);
      await finger.path(h.x, h.y, h.x, h.y + tr / 4, 10, 40);
      await page.waitForTimeout(50); // pointer moves from touch are delivered with the next frame
      const y = await sheetY(page);
      assert.ok(Math.abs(y - tr / 4) < 2, `1:1 (${y} for ${tr / 4})`);
      const d = await dim(page);
      assert.ok(Math.abs(d - 0.75) < 0.02, `the backdrop follows (${d})`);
      await finger.wait(page, 120);
      await finger.end();
      await until(page, async () => (await sheetY(page)) === 0, "a quarter springs back");
      assert.equal(await closes(page), 0);

      await finger.start(h.x, h.y);
      await finger.path(h.x, h.y, h.x, h.y + tr / 2, 12, 40);
      await finger.wait(page, 120);
      await finger.end();
      await until(page, async () => (await page.locator('[role="dialog"]').count()) === 0, "half way closes");
      assert.equal(await closes(page), 1);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("a short flick closes it; upwards it resists", async () => {
      const { page, errors, finger } = await phone(browser, origin);
      await openSheet(page, "open-ui");
      const h = await handle(page);
      await finger.start(h.x, h.y);
      await finger.path(h.x, h.y, h.x, h.y - 100, 5, 30);
      await page.waitForTimeout(50);
      const up = await sheetY(page);
      assert.ok(up < -10 && up > -40, `up 100 px moves it a little (${up})`);
      await finger.end();
      await until(page, async () => (await sheetY(page)) === 0, "back in place");
      const before = await closes(page);
      await finger.start(h.x, h.y);
      await finger.path(h.x, h.y, h.x, h.y + 60, 3, 16);
      await finger.end(16);
      await until(page, async () => (await page.locator('[role="dialog"]').count()) === 0, "a flick closes it");
      assert.equal(await closes(page), before + 1);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("from its list: at the top it drags the sheet, scrolled down the list scrolls", async () => {
      const { page, errors, finger } = await phone(browser, origin);
      await openSheet(page, "open-ui");
      const list = page.locator("[data-sheet-list]");
      const b = await list.boundingBox();
      const x = b.x + b.width / 2;
      const y0 = b.y + 200;
      // Scrolled down: the finger moving down scrolls the list back, the sheet stays.
      await list.evaluate((el) => { el.scrollTop = 300; });
      await finger.start(x, y0);
      await finger.path(x, y0, x, y0 + 200, 10, 30);
      assert.equal(await sheetY(page), 0, "a list scrolled down never starts a drag");
      await finger.end();
      const scrolled = await list.evaluate((el) => el.scrollTop);
      assert.ok(scrolled < 300, `the list scrolled (${scrolled})`);
      await list.evaluate((el) => { el.scrollTop = 0; });
      await page.waitForTimeout(50);

      // Up from the top: the list scrolls, the sheet stays.
      await finger.start(x, y0 + 200);
      await finger.path(x, y0 + 200, x, y0, 8, 30);
      assert.equal(await sheetY(page), 0, "up scrolls the list");
      await finger.end();
      await page.waitForTimeout(400);
      await list.evaluate((el) => { el.scrollTop = 0; });
      await page.waitForTimeout(50);

      // Down from the top: the sheet follows, from where the drag was told apart.
      const tr = await travel(page);
      await finger.start(x, y0);
      await finger.path(x, y0, x, y0 + tr / 2, 14, 40);
      const y = await sheetY(page);
      const step = tr / 2 / 14;
      assert.ok(Math.abs(y - (tr / 2 - step)) < 2, `the sheet follows from the move that told it apart (${y} for ${tr / 2 - step})`);
      assert.equal(await list.evaluate((el) => el.scrollTop), 0, "the list did not scroll");
      await finger.wait(page, 120);
      await finger.end();
      await until(page, async () => (await page.locator('[role="dialog"]').count()) === 0, "half way from the list closes it");
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("a touch something in the list takes first never moves the sheet", async () => {
      const { page, errors, finger } = await phone(browser, origin);
      await openSheet(page, "open-ui");
      const b = await page.locator("[data-taker]").boundingBox();
      const x = b.x + b.width / 2;
      const y = b.y + b.height / 2;
      await finger.start(x, y);
      await finger.path(x, y, x, y + 250, 10, 30);
      assert.equal(await sheetY(page), 0);
      await finger.end();
      assert.equal(await closes(page), 0);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("a new touch catches it mid-way and moves it from there", async () => {
      const { page, errors, finger } = await phone(browser, origin);
      await openSheet(page, "open-ui");
      const h = await handle(page);
      const tr = await travel(page);
      await finger.start(h.x, h.y);
      await finger.path(h.x, h.y, h.x, h.y + tr / 4, 8, 40);
      await finger.wait(page, 120);
      await finger.end();
      await page.waitForTimeout(40);
      const caught = await sheetY(page);
      assert.ok(caught > 10, `still on its way back (${caught})`);
      const list = await page.locator("[data-sheet-list]").boundingBox();
      const x = list.x + list.width / 2;
      const y0 = list.y + 150;
      await finger.start(x, y0);
      const held = await sheetY(page);
      await page.waitForTimeout(120);
      assert.equal(await sheetY(page), held, "the touch stopped it where it was");
      await finger.path(x, y0, x, y0 + 40, 4, 30);
      await page.waitForTimeout(50);
      const moved = await sheetY(page);
      // From the move that told the drag apart (the browser sends the first past its own slop), so it never jumps.
      assert.ok(moved - held >= 15 && moved - held <= 40, `it moves on from there (${held} -> ${moved})`);
      await finger.end(200);
      await until(page, async () => (await sheetY(page)) === 0, "then springs back");
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("a touch held by something in the list after the sheet started moving gives the sheet back", async () => {
      const { page, errors, finger } = await phone(browser, origin);
      await openSheet(page, "open-ui");
      const b = await page.locator("[data-late-taker]").boundingBox();
      const x = b.x + b.width / 2;
      const y = b.y + b.height / 2;
      await finger.start(x, y);
      await finger.path(x, y, x, y + 40, 4, 30);
      await page.waitForTimeout(50);
      const first = await sheetY(page);
      assert.ok(first >= 15, `the sheet follows at first (${first})`);
      await finger.wait(page, 350);
      await finger.path(x, y + 40, x, y + 200, 8, 30);
      await until(page, async () => (await sheetY(page)) === 0, "then springs back once the row has the touch");
      await finger.end();
      await page.waitForTimeout(300);
      assert.equal(await sheetY(page), 0);
      assert.equal(await closes(page), 0);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("a tap while it rises lets it go on rising; it never closes", async () => {
      const { page, errors, finger } = await phone(browser, origin);
      await page.locator("#open-ui").click();
      await page.locator('[role="dialog"]').waitFor();
      const list = await page.locator("[data-sheet-list]").boundingBox();
      const y = await sheetY(page);
      assert.ok(y > 100, `still low (${y})`);
      const at = Math.min(list.y + y + 300, H - 40);
      await finger.start(list.x + 100, at);
      await finger.end(40);
      await until(page, async () => (await sheetY(page)) === 0, "it rests in place");
      assert.equal(await closes(page), 0, "the tap closed nothing");
      // The handle the same way.
      await page.keyboard.press("Escape");
      await until(page, async () => (await page.locator('[role="dialog"]').count()) === 0, "closed");
      await page.locator("#open-ui").click();
      await page.locator('[role="dialog"]').waitFor();
      const g = await page.locator("[data-sheet-grab]").boundingBox();
      await finger.start(g.x + 40, g.y + 8);
      await finger.end(40);
      await until(page, async () => (await sheetY(page)) === 0, "a tap on the handle while it rises lets it rest");
      assert.equal(await closes(page), 1, "only the Escape closed it");
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("Escape during a drag: the drag ends and the sheet goes, never stuck on screen", async () => {
      const { page, errors, finger } = await phone(browser, origin);
      await openSheet(page, "open-ui");
      const h = await handle(page);
      await finger.start(h.x, h.y);
      await finger.path(h.x, h.y, h.x, h.y + 60, 4, 30);
      await page.keyboard.press("Escape");
      await finger.path(h.x, h.y + 60, h.x, h.y + 40, 3, 30);
      await finger.end();
      await until(page, async () => (await page.locator('[role="dialog"]').count()) === 0, "it is gone");
      assert.equal(await closes(page), 1, "closed once");
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("a sheet that grew after it opened slides all the way out", async () => {
      const { page, errors } = await phone(browser, origin);
      await openSheet(page, "open-grows");
      await until(page, async () => (await page.locator("[data-grows]").evaluate((el) => el.offsetHeight)) === 600, "it grew");
      await page.waitForTimeout(100);
      const height = await page.evaluate(() => document.querySelector('[role="dialog"]').offsetHeight);
      await page.evaluate(() => {
        window.__lastY = 0;
        const look = () => {
          const d = document.querySelector('[role="dialog"]');
          if (!d) return;
          const t = getComputedStyle(d).transform;
          window.__lastY = t === "none" ? 0 : new DOMMatrixReadOnly(t).m42;
          requestAnimationFrame(look);
        };
        requestAnimationFrame(look);
      });
      await page.keyboard.press("Escape");
      await until(page, async () => (await page.locator('[role="dialog"]').count()) === 0, "it is gone");
      const last = await page.evaluate(() => window.__lastY);
      assert.ok(last > height - 30, `its last frame is (nearly) off screen: ${last} of ${height}`);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("Escape slides it away and focus goes back to the opener", async () => {
      const { page, errors } = await phone(browser, origin);
      await openSheet(page, "open-ui");
      await page.keyboard.press("Escape");
      await page.waitForTimeout(30);
      const leaving = await sheetY(page);
      assert.ok(leaving !== null && leaving > 0, `it slides away (${leaving})`);
      assert.equal(await page.evaluate(() => document.activeElement?.id), "open-ui");
      await until(page, async () => (await page.locator('[role="dialog"]').count()) === 0, "then it is gone");
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("a sheet whose owner drops its content as it closes slides away still showing it", async () => {
      const { page, errors } = await phone(browser, origin);
      await openSheet(page, "open-drop");
      await page.keyboard.press("Escape");
      await page.waitForTimeout(30);
      assert.ok((await sheetY(page)) > 0, "it slides away");
      assert.equal(await page.locator("#drop-content").count(), 1, "the content is still there");
      assert.equal(await page.locator("#drop-footer").count(), 1, "and the footer");
      await until(page, async () => (await page.locator('[role="dialog"]').count()) === 0, "then it is gone");
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("the Control Panel's sheet drags the same way; its flush body (a frame) never drags it", async () => {
      const { page, errors, finger } = await phone(browser, origin);
      await openSheet(page, "open-cp");
      const list = await page.locator("[data-sheet-list]").boundingBox();
      const x = list.x + list.width / 2;
      const tr = await travel(page);
      await finger.start(x, list.y + 40);
      await finger.path(x, list.y + 40, x, list.y + 40 + tr / 2, 12, 40);
      await finger.wait(page, 120);
      await finger.end();
      await until(page, async () => (await page.locator('[role="dialog"]').count()) === 0, "half way from its list closes it");

      await openSheet(page, "open-flush");
      const frame = await page.locator("iframe").boundingBox();
      await finger.start(frame.x + 100, frame.y + 60);
      await finger.path(frame.x + 100, frame.y + 60, frame.x + 100, frame.y + 460, 10, 30);
      assert.equal(await sheetY(page), 0, "the frame's touches stay in the frame");
      await finger.end();
      const h = await handle(page);
      const ftr = await travel(page);
      await finger.start(h.x, h.y);
      await finger.path(h.x, h.y, h.x, h.y + ftr / 2, 12, 40);
      await finger.wait(page, 120);
      await finger.end();
      await until(page, async () => (await page.locator('[role="dialog"]').count()) === 0, "its handle closes it");

      // Its content stays while it slides away (the app list's frame would load again).
      await openSheet(page, "open-cp-drop");
      await page.keyboard.press("Escape");
      await page.waitForTimeout(30);
      assert.ok((await sheetY(page)) > 0, "it slides away");
      assert.equal(await page.locator("#cp-drop-content").count(), 1, "showing what it showed");
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    await test.test("with Reduce Motion it fades instead of moving", async () => {
      const { page, errors } = await phone(browser, origin, { reducedMotion: true });
      await page.locator("#open-ui").click();
      await page.locator('[role="dialog"]').waitFor();
      assert.equal(await sheetY(page), 0, "it never starts below");
      const fades = await page.evaluate(() => document.querySelector('[role="dialog"]').getAnimations().map((a) => a.effect.getKeyframes().map((k) => k.opacity)));
      assert.ok(fades.some((k) => k.map(Number).includes(0)), `the sheet fades in (${JSON.stringify(fades)})`);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(30);
      assert.equal(await sheetY(page), 0, "and away without moving");
      await until(page, async () => (await page.locator('[role="dialog"]').count()) === 0, "then it is gone");
      assert.deepEqual(errors, []);
      await page.context().close();
    });
  });
});

// The motion package in a real browser: FLIP caught mid-way and moved again, between containers, from React, and
// the pointer drag with a mouse and a finger. A static fixture page; no app, no box.
// YOUEYE_BROWSER_TEST=1 node --test packages/motion/tests/flip.browser.mjs
// Requires the lockfile-pinned Playwright browser (never `playwright install` on a shared machine).
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { packageRoot, requireTools } from "./helpers.mjs";

const repo = join(packageRoot, "../..");

const fixture = `
  import * as motion from "@youeye/motion";
  import { useFlip, usePrefersReducedMotion } from "@youeye/motion/react";
  import React, { useRef, useState } from "react";
  import { createRoot } from "react-dom/client";
  import { flushSync } from "react-dom";
  window.motion = motion;

  let reorder;
  function List() {
    const root = useRef(null);
    const [order, setOrder] = useState(["a", "b", "c", "d"]);
    const reduced = usePrefersReducedMotion();
    const { capture } = useFlip(root);
    reorder = (next) => { capture(); flushSync(() => setOrder(next)); };
    return React.createElement("div", { ref: root, id: "list", "data-reduced": String(reduced) },
      order.map((key) => React.createElement("div", { key, className: "item", "data-flip-key": key }, key)));
  }
  createRoot(document.getElementById("react")).render(React.createElement(List));
  window.reorder = (next) => reorder(next);
`;

const page = `<!doctype html><html><head><style>
  body { margin: 0; font: 12px sans-serif; }
  .stage { position: relative; height: 300px; }
  .box { position: absolute; width: 80px; height: 80px; background: #48c; }
  #one { left: 0; top: 0; }
  #left, #right { position: absolute; top: 320px; width: 200px; height: 200px; outline: 1px solid #ccc; }
  #left { left: 0; } #right { left: 400px; }
  #left .tile { width: 80px; height: 80px; background: #c84; }
  #right .tile { width: 40px; height: 40px; margin: 30px; background: #c84; }
  #react { position: absolute; top: 560px; left: 0; }
  #list { display: flex; gap: 10px; }
  .item { width: 50px; height: 50px; background: #8c4; }
  #scroller { position: absolute; top: 0; left: 600px; width: 200px; height: 200px; overflow: auto; }
  #scroller .long { height: 2000px; }
  #drag { position: absolute; left: 20px; top: 20px; width: 60px; height: 60px; background: #c4c; touch-action: none; }
</style></head><body>
  <div class="stage"><div class="box" id="one" data-key="one"></div></div>
  <div id="left"><div class="tile" id="moving" data-key="moving"></div></div>
  <div id="right"></div>
  <div id="react"></div>
  <div id="scroller"><div class="long"></div><div id="drag"></div></div>
</body></html>`;

test("FLIP, useFlip and the pointer drag in a browser", {
  skip: process.env.YOUEYE_BROWSER_TEST !== "1", timeout: 90000,
}, async (t) => {
  const { build } = requireTools("esbuild");
  const { chromium } = requireTools(join(repo, "node_modules/.pnpm/playwright@1.59.1/node_modules/playwright"));
  const bundle = await build({
    stdin: { contents: fixture, resolveDir: packageRoot, loader: "js", sourcefile: "motion-fixture.js" },
    bundle: true, write: false, platform: "browser", format: "iife",
    // The package by its own name (through its exports), react from the apps' installs.
    nodePaths: [join(repo, "ui/node_modules"), join(repo, "control-panel/node_modules")],
    define: { "process.env.NODE_ENV": '"production"' },
    logLevel: "silent",
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const tab = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  const errors = [];
  tab.on("pageerror", (error) => errors.push(error.message));
  await tab.setContent(page);
  await tab.addScriptTag({ content: bundle.outputFiles[0].text });
  await tab.waitForFunction(() => document.querySelectorAll("#list .item").length === 4);

  await t.test("this browser takes linear() easings", async () => {
    const easing = await tab.evaluate(() => motion.timing("reflow").easing);
    assert.match(easing, /^linear\(/);
    assert.equal(await tab.evaluate(() => motion.supportsLinearEasing()), true);
  });

  await t.test("a box caught mid-animation and moved again starts where it is drawn and ends where the DOM puts it", async () => {
    const result = await tab.evaluate(async () => {
      const el = document.getElementById("one");
      const keyOf = (node) => node.dataset.key;
      const rect = () => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; };
      const first = motion.flip(() => [el], () => { el.style.left = "300px"; }, keyOf);
      const firstCount = first.length;
      await new Promise((resolve) => setTimeout(resolve, 90));
      const caught = rect();
      const before = motion.measure([el], keyOf);
      el.style.left = "100px"; el.style.top = "200px";
      const second = motion.play(before, [el], keyOf);
      const justAfter = rect();
      const runningAfterSecond = el.getAnimations().length;
      await Promise.all(second.map((a) => a.finished));
      return { firstCount, caught, justAfter, end: rect(), runningAfterSecond, left: getComputedStyle(el).left, running: el.getAnimations().length };
    });
    assert.equal(result.firstCount, 1);
    assert.ok(result.caught.left > 5 && result.caught.left < 295, `caught mid-way at ${result.caught.left}`);
    assert.ok(Math.abs(result.justAfter.left - result.caught.left) < 1, `starts where drawn: ${result.justAfter.left} vs ${result.caught.left}`);
    assert.ok(Math.abs(result.justAfter.top - result.caught.top) < 1);
    assert.equal(result.runningAfterSecond, 1, "the first FLIP was cancelled, not stacked");
    assert.deepEqual(result.end, { left: 100, top: 200, width: 80, height: 80 });
    assert.equal(result.running, 0);
  });

  await t.test("an item that changes container and size flies from its old place and lands exactly", async () => {
    const result = await tab.evaluate(async () => {
      const el = document.getElementById("moving");
      const keyOf = (node) => node.dataset.key;
      const rect = () => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; };
      const old = rect();
      const before = motion.measure(document.querySelectorAll("[data-key]"), keyOf);
      document.getElementById("right").appendChild(el); // a smaller tile in another container
      const animations = motion.play(before, document.querySelectorAll("[data-key]"), keyOf, { name: "sheet" });
      const start = rect();
      await Promise.all(animations.map((a) => a.finished));
      return { old, start, end: rect(), count: animations.length };
    });
    assert.equal(result.count, 1);
    for (const side of ["left", "top", "width", "height"]) {
      assert.ok(Math.abs(result.start[side] - result.old[side]) < 1, `${side}: ${result.start[side]} vs ${result.old[side]}`);
    }
    assert.deepEqual(result.end, { left: 430, top: 350, width: 40, height: 40 });
  });

  await t.test("useFlip moves React's reordered items from where they were drawn", async () => {
    const result = await tab.evaluate(async () => {
      const at = (key) => document.querySelector(`[data-flip-key="${key}"]`).getBoundingClientRect().left;
      const before = { a: at("a"), d: at("d") };
      window.reorder(["d", "c", "b", "a"]);
      // flushSync committed and the layout effect played: nothing has been painted yet.
      const afterCommit = { a: at("a"), d: at("d") };
      const animations = [...document.querySelectorAll("#list .item")].flatMap((el) => el.getAnimations());
      await Promise.all(animations.map((a) => a.finished));
      return { before, afterCommit, end: { a: at("a"), d: at("d") }, count: animations.length };
    });
    assert.equal(result.count, 4);
    assert.ok(Math.abs(result.afterCommit.a - result.before.a) < 1, "a starts where it was");
    assert.ok(Math.abs(result.afterCommit.d - result.before.d) < 1, "d starts where it was");
    assert.equal(result.end.a, result.before.d);
    assert.equal(result.end.d, result.before.a);
  });

  await t.test("with Reduce Motion nothing moves and the hook hears it", async () => {
    const result = await tab.evaluate(async () => {
      motion.setReducedMotion(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const reduced = document.getElementById("list").dataset.reduced;
      const el = document.getElementById("one");
      const animations = motion.flip(() => [el], () => { el.style.left = "0px"; }, (n) => n.dataset.key);
      const pureMove = motion.animate(el, [{ transform: "translateX(20px)" }, { transform: "none" }], "push");
      const fadeOnly = motion.animate(el, [{ transform: "scale(.9)", opacity: 0 }, { transform: "none", opacity: 1 }], "app");
      const keyframes = fadeOnly.effect.getKeyframes().map((k) => Object.keys(k).filter((p) => !["offset", "computedOffset", "easing", "composite"].includes(p)));
      const duration = fadeOnly.effect.getTiming().duration;
      fadeOnly.cancel();
      motion.setReducedMotion(null);
      return { reduced, count: animations.length, left: el.getBoundingClientRect().left, pureMove, keyframes, duration };
    });
    assert.equal(result.reduced, "true");
    assert.equal(result.count, 0);
    assert.equal(result.left, 0);
    assert.equal(result.pureMove, null);
    assert.deepEqual(result.keyframes, [["opacity"], ["opacity"]]);
    assert.equal(result.duration, 150);
  });

  await t.test("a mouse drag starts after the slop, lifts a copy, scrolls at the edge and ends on Escape or release", async () => {
    await tab.evaluate(() => {
      window.log = [];
      window.clicks = 0;
      const el = document.getElementById("drag");
      document.addEventListener("click", () => { window.clicks++; }); // any click, wherever it lands
      el.addEventListener("pointerdown", (event) => {
        let layer = null;
        window.drag = motion.createPointerDrag(event, {
          scroller: document.getElementById("scroller"),
          onStart: (p) => { layer = motion.liftLayer(el, { x: p.startX, y: p.startY, className: "lifted" }); log.push(["start", p.x, p.y]); },
          onMove: (p) => { layer?.move(p.x, p.y); log.push(["move", p.x, p.y]); },
          onEnd: (end) => { log.push(["end", end.cancelled, Math.round(end.velocity.vx), Math.round(end.velocity.vy)]); layer?.remove(); },
        });
      });
    });
    // A press and a tiny move is a click, not a drag.
    await tab.mouse.move(650, 50);
    await tab.mouse.down();
    await tab.mouse.move(652, 51);
    await tab.mouse.up();
    let state = await tab.evaluate(() => ({ log: window.log, clicks: window.clicks, state: window.drag.state }));
    assert.deepEqual(state.log, []);
    assert.equal(state.clicks, 1);

    // Press, move past the slop: the drag starts with a copy on its own layer; Escape cancels it.
    await tab.mouse.move(650, 50);
    await tab.mouse.down();
    await tab.mouse.move(660, 60, { steps: 3 });
    state = await tab.evaluate(() => {
      const layer = document.querySelector(".lifted");
      return { log: window.log, layer: layer && { pe: layer.style.pointerEvents, z: layer.style.zIndex, position: layer.style.position } };
    });
    assert.equal(state.log[0][0], "start");
    assert.deepEqual(state.layer, { pe: "none", z: "2147483000", position: "fixed" });
    await tab.keyboard.press("Escape");
    state = await tab.evaluate(() => ({ log: window.log, layer: !!document.querySelector(".lifted"), state: window.drag.state }));
    assert.deepEqual(state.log.at(-1), ["end", true, 0, 0]);
    assert.equal(state.layer, false);
    assert.equal(state.state, "ended");
    await tab.mouse.up();

    // Near the scroller's bottom edge it scrolls; the release reports a velocity; the click after it is swallowed.
    await tab.evaluate(() => { window.log = []; window.clicks = 0; });
    await tab.mouse.move(650, 50);
    await tab.mouse.down();
    await tab.mouse.move(650, 190, { steps: 6 });
    await tab.waitForTimeout(300);
    const scrolled = await tab.evaluate(() => document.getElementById("scroller").scrollTop);
    assert.ok(scrolled > 20, `scrolled ${scrolled} px`);
    await tab.mouse.move(700, 150, { steps: 4 });
    await tab.mouse.up();
    state = await tab.evaluate(() => ({ log: window.log, clicks: window.clicks }));
    const end = state.log.at(-1);
    assert.equal(end[0], "end");
    assert.equal(end[1], false);
    assert.ok(end[2] > 0 && end[3] < 0, `released moving right and up: ${end[2]}, ${end[3]} px/s`);
    assert.ok(state.log.some((entry) => entry[0] === "move"));
    assert.equal(state.clicks, 0, "the click after a drag does not open the item");
  });

  await t.test("touch: moving before the hold gives the press back; a hold, then a move, drags", async () => {
    const context = await browser.newContext({ viewport: { width: 1000, height: 800 }, hasTouch: true });
    const phone = await context.newPage();
    phone.on("pageerror", (error) => errors.push(error.message));
    await phone.setContent(page);
    await phone.addScriptTag({ content: bundle.outputFiles[0].text });
    await phone.evaluate(() => {
      window.log = [];
      const el = document.getElementById("one");
      el.addEventListener("pointerdown", (event) => {
        motion.createPointerDrag(event, {
          onHold: () => log.push(["hold"]),
          onStart: (p) => log.push(["start", p.pointerType]),
          onEnd: (end) => log.push(["end", end.cancelled]),
        });
      });
    });
    const cdp = await context.newCDPSession(phone);
    const touch = (type, x, y) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y }] });
    // A quick swipe: no hold, no drag.
    await touch("touchStart", 40, 40);
    await touch("touchMove", 40, 70);
    await phone.waitForTimeout(450);
    await touch("touchEnd");
    assert.deepEqual(await phone.evaluate(() => window.log), []);
    // Hold, then move: the drag starts after the hold and ends on release.
    await touch("touchStart", 40, 40);
    await phone.waitForTimeout(450);
    await touch("touchMove", 45, 45);
    await touch("touchMove", 80, 90);
    await touch("touchEnd");
    assert.deepEqual(await phone.evaluate(() => window.log), [["hold"], ["start", "touch"], ["end", false]]);
    await context.close();
  });

  assert.deepEqual(errors, []);
});

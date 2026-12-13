import test from "node:test";
import assert from "node:assert/strict";
import { loadMotion } from "./helpers.mjs";

const { releaseVelocity, settle, animate, fade, finished, setReducedMotion, prefersReducedMotion, subscribeReducedMotion } = loadMotion();

test("release velocity comes from the last 90 ms of moves", () => {
  // Slow for a long time, then 30 px per 10 ms (3000 px/s) for the last 90 ms.
  const samples = [];
  for (let t = 0; t <= 400; t += 10) samples.push([t, t * 0.1, 0]);
  let x = samples[samples.length - 1][1];
  for (let t = 410; t <= 490; t += 10) { x += 30; samples.push([t, x, (t - 400) * 0.5]); }
  const { vx, vy } = releaseVelocity(samples, 495);
  assert.ok(Math.abs(vx - 3000) < 400, `vx ${vx}`);
  assert.ok(vx > 2400, "the slow start does not count");
  assert.ok(Math.abs(vy - 500) < 150, `vy ${vy}`);
});

test("release velocity is 0 after an 80 ms rest", () => {
  const samples = [[0, 0, 0], [16, 40, 0], [32, 80, 0]];
  assert.ok(releaseVelocity(samples, 40).vx > 1000);
  assert.deepEqual(releaseVelocity(samples, 32 + 81), { vx: 0, vy: 0 });
});

test("release velocity needs two samples within the window", () => {
  assert.deepEqual(releaseVelocity([], 0), { vx: 0, vy: 0 });
  assert.deepEqual(releaseVelocity([[0, 5, 5]], 0), { vx: 0, vy: 0 });
  assert.deepEqual(releaseVelocity(null, 0), { vx: 0, vy: 0 });
  // The one before the last is older than 90 ms: no speed to speak of.
  assert.deepEqual(releaseVelocity([[0, 0, 0], [200, 50, 0]], 210), { vx: 0, vy: 0 });
});

test("release velocity keeps its sign", () => {
  const { vx, vy } = releaseVelocity([[0, 100, 100], [16, 80, 120], [32, 60, 140]], 32);
  assert.ok(vx < 0 && vy > 0);
});

test("settle: past a third of the size goes on", () => {
  assert.equal(settle({ offset: 140, size: 400, velocity: 0 }), 1);
  assert.equal(settle({ offset: -140, size: 400, velocity: 0 }), -1);
  assert.equal(settle({ offset: 120, size: 400, velocity: 0 }), 0);
  assert.equal(settle({ offset: 120, size: 400, velocity: 0, past: 0.25 }), 1);
});

test("settle: a flick goes on in its direction, however short", () => {
  assert.equal(settle({ offset: 10, size: 400, velocity: 900 }), 1);
  assert.equal(settle({ offset: -10, size: 400, velocity: -900 }), -1);
  // Dragged far one way, flicked back the other: the flick wins.
  assert.equal(settle({ offset: 300, size: 400, velocity: -900 }), -1);
  assert.equal(settle({ offset: 10, size: 400, velocity: 900, flick: 1000 }), 0);
});

test("settle: a small slow move stays", () => {
  assert.equal(settle({ offset: 30, size: 400, velocity: 200 }), 0);
  assert.equal(settle({ offset: 0, size: 400, velocity: 0 }), 0);
});

function fakeElement() {
  const calls = [];
  return { calls, animate(keyframes, options) { calls.push({ keyframes, options }); return { finished: Promise.resolve(), keyframes, options }; } };
}

test("animate uses the named spring's timing", () => {
  setReducedMotion(false);
  const el = fakeElement();
  const animation = animate(el, [{ transform: "scale(.9)", opacity: 0 }, { transform: "none", opacity: 1 }], "sheet", { fill: "both" });
  assert.ok(animation);
  assert.match(el.calls[0].options.easing, /^linear\(/);
  assert.equal(el.calls[0].options.fill, "both");
  assert.ok(el.calls[0].options.duration > 200);
  setReducedMotion(null);
});

test("with Reduce Motion a pure move does not animate and a move with a fade only fades, over 150 ms", () => {
  setReducedMotion(true);
  assert.equal(prefersReducedMotion(), true);
  const el = fakeElement();
  assert.equal(animate(el, [{ transform: "translateX(40px)" }, { transform: "none" }], "push"), null);
  assert.equal(el.calls.length, 0);
  animate(el, [{ transform: "scale(.9)", opacity: 0 }, { transform: "none", opacity: 1 }], "app");
  assert.deepEqual(el.calls[0].keyframes, [{ opacity: 0 }, { opacity: 1 }]);
  assert.equal(el.calls[0].options.duration, 150);
  fade(el, 1, 0);
  assert.equal(el.calls[1].options.duration, 150);
  setReducedMotion(null);
  fade(el, 1, 0);
  assert.equal(el.calls[2].options.duration, 160);
});

test("finished runs once the animation ends, or at once without one", async () => {
  let ran = 0;
  finished(null, () => ran++);
  assert.equal(ran, 1);
  await new Promise((resolve) => finished({ finished: Promise.reject(new Error("cancelled")) }, () => { ran++; resolve(); }));
  assert.equal(ran, 2);
});

test("Reduce Motion changes are announced", () => {
  let heard = 0;
  const stop = subscribeReducedMotion(() => heard++);
  setReducedMotion(true);
  setReducedMotion(true);
  setReducedMotion(null);
  stop();
  setReducedMotion(false);
  setReducedMotion(null);
  assert.equal(heard, 2);
});

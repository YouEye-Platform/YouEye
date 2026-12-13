import test from "node:test";
import assert from "node:assert/strict";
import { fakeFrames, loadMotion } from "./helpers.mjs";

const motion = loadMotion();

test("the named springs and times are the approved ones", () => {
  assert.deepEqual(motion.SPRINGS, {
    sheet: { response: 0.32, damping: 1 },
    push: { response: 0.3, damping: 1 },
    app: { response: 0.34, damping: 0.96 },
    reflow: { response: 0.27, damping: 1 },
    lift: { response: 0.2, damping: 0.9 },
  });
  assert.equal(motion.FADE_MS, 160);
  assert.equal(motion.REDUCED_MS, 150);
});

test("a spring ends exactly at its target", () => {
  for (const name of Object.keys(motion.SPRINGS)) {
    const stepper = motion.springStepper({ from: 0, to: 240, name });
    let state, steps = 0;
    do { state = stepper.step(16); steps++; } while (!state.done && steps < 1000);
    assert.equal(state.done, true, name);
    assert.equal(state.value, 240, name);
    assert.ok(steps * 16 < 1500, `${name} settles in ${steps * 16} ms`);
  }
});

test("a spring starts at the release velocity, even against the target", () => {
  // Thrown upwards at 2000 px/s while the target is below: it first keeps going up, then comes down to the target.
  const stepper = motion.springStepper({ from: 0, to: 100, velocity: -2000, name: "sheet" });
  const first = stepper.step(4).value;
  const second = stepper.step(4).value;
  assert.ok(first < 0, `first step ${first} moves with the velocity`);
  assert.ok(second < first, `second step ${second} still moves with it`);
  let state, lowest = second;
  do { state = stepper.step(16); lowest = Math.min(lowest, state.value); } while (!state.done);
  assert.ok(lowest < -10, `turns at ${lowest}`);
  assert.equal(state.value, 100);
});

test("a spring thrown towards its target gets there sooner than one let go at rest", () => {
  const timeTo = (velocity) => {
    const stepper = motion.springStepper({ from: 0, to: 100, velocity, name: "push" });
    let t = 0;
    while (stepper.value < 90) { stepper.step(4); t += 4; }
    return t;
  };
  assert.ok(timeTo(1500) < timeTo(0));
});

test("a spring started at rest and at the target with a velocity still comes back", () => {
  const stepper = motion.springStepper({ from: 50, to: 50, velocity: 800, name: "push" });
  assert.ok(stepper.step(16).value > 50);
  let state, steps = 0;
  do { state = stepper.step(16); steps++; } while (!state.done && steps < 500);
  assert.equal(state.value, 50);
});

test("spring() runs on frames, and stop() returns where it is", () => {
  motion.setReducedMotion(false);
  const frames = fakeFrames(1000);
  const seen = [];
  let done = false;
  const handle = motion.spring({ from: 0, to: 100, name: "push", frames, onUpdate: (v) => seen.push(v), onDone: () => { done = true; } });
  for (let i = 0; i < 5; i++) frames.tick(16);
  const last = seen[seen.length - 1];
  assert.ok(last > 0 && last < 100, `mid-way at ${last}`);
  const stopped = handle.stop();
  assert.equal(stopped, last);
  assert.equal(frames.waiting, 0, "no frame left waiting");
  frames.tick(16);
  assert.equal(seen.length, 5, "no update after stop");
  assert.equal(done, false, "a stopped spring is not done");
  motion.setReducedMotion(null);
});

test("spring() calls onDone once, with the target as the last value", () => {
  motion.setReducedMotion(false);
  const frames = fakeFrames();
  const seen = [];
  let done = 0;
  const handle = motion.spring({ from: 10, to: -20, velocity: -3000, name: "lift", frames, onUpdate: (v) => seen.push(v), onDone: () => { done++; } });
  while (frames.tick(16));
  assert.equal(done, 1);
  assert.equal(seen[seen.length - 1], -20);
  assert.ok(Math.min(...seen) < -20, "thrown at its target, it overshoots and comes back");
  assert.equal(handle.stop(), -20);
  motion.setReducedMotion(null);
});

test("with Reduce Motion a spring jumps to its target", () => {
  motion.setReducedMotion(true);
  const frames = fakeFrames();
  const seen = [];
  let done = false;
  const handle = motion.spring({ from: 0, to: 100, velocity: 900, frames, onUpdate: (v) => seen.push(v), onDone: () => { done = true; } });
  assert.deepEqual(seen, [100]);
  assert.equal(done, true);
  assert.equal(frames.waiting, 0);
  assert.equal(handle.stop(), 100);
  motion.setReducedMotion(null);
});

test("the linear() easing starts at 0, ends at 1 and has at most 40 points", () => {
  for (const name of Object.keys(motion.SPRINGS)) {
    const { easing, duration } = motion.timing(name, true);
    const match = /^linear\((.*)\)$/.exec(easing);
    assert.ok(match, `${name}: ${easing}`);
    const points = match[1].split(",").map(Number);
    assert.ok(points.length >= 10 && points.length <= 40, `${name}: ${points.length} points`);
    assert.equal(points[0], 0);
    assert.equal(points[points.length - 1], 1);
    assert.ok(duration > 150 && duration < 900, `${name}: ${duration} ms`);
  }
});

test("a damping-1 spring never goes back or past; damping below 1 overshoots a little", () => {
  for (const name of ["sheet", "push", "reflow"]) {
    const { points } = motion.sampleSpring(name);
    for (let i = 1; i < points.length; i++) assert.ok(points[i] >= points[i - 1], `${name} at ${i}`);
    assert.ok(Math.max(...points) <= 1, `${name} does not overshoot`);
  }
  // From rest, damping 0.9 (lift) peaks just past the target (about 0.15 %; app's 0.96 only 0.002 %).
  for (const name of ["lift"]) {
    const stepper = motion.springStepper({ from: 0, to: 1, name });
    let peak = 0;
    for (let t = 0; t < 1000 && !stepper.done; t++) peak = Math.max(peak, stepper.step(1).value);
    assert.ok(peak > 1, `${name} peaks at ${peak}`);
  }
  const sheet = motion.springStepper({ from: 0, to: 1, name: "sheet" });
  let peak = 0;
  for (let t = 0; t < 1000 && !sheet.done; t++) peak = Math.max(peak, sheet.step(1).value);
  assert.ok(peak <= 1, `sheet peaks at ${peak}`);
});

test("the linear() points are evenly spaced in time along the spring", () => {
  const { points, duration } = motion.sampleSpring("reflow");
  const { stiffness } = motion.springCoefficients("reflow");
  const omega = Math.sqrt(stiffness);
  // Critically damped from rest: x(t) = 1 − (1 + ωt)·e^(−ωt).
  for (let i = 1; i < points.length - 1; i++) {
    const t = ((i / (points.length - 1)) * duration) / 1000;
    const exact = 1 - (1 + omega * t) * Math.exp(-omega * t);
    assert.ok(Math.abs(points[i] - exact) < 0.01, `point ${i}: ${points[i]} vs ${exact}`);
  }
});

test("a quicker spring takes less time", () => {
  assert.ok(motion.timing("lift").duration < motion.timing("reflow").duration);
  assert.ok(motion.timing("reflow").duration < motion.timing("sheet").duration);
});

test("without linear() support the easing falls back to a cubic-bezier with the same duration", () => {
  const fallback = motion.timing("sheet", false);
  assert.equal(fallback.easing, motion.FALLBACK_EASING);
  assert.match(fallback.easing, /^cubic-bezier\(/);
  assert.equal(fallback.duration, motion.timing("sheet", true).duration);
  assert.equal(motion.springEasing("sheet"), motion.timing("sheet", true).easing, "no browser here: linear() assumed");
});

test("importing the package touches no browser global", () => {
  for (const name of ["window", "document", "matchMedia"]) assert.equal(typeof globalThis[name], "undefined");
  assert.equal(motion.prefersReducedMotion(), false);
});

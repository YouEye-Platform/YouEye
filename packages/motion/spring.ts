// A spring driven by animation frames, for things that follow a finger and are then let go:
// it starts at the release velocity and can be stopped mid-way, returning where it is.

import { prefersReducedMotion } from "./reduced";
import { springStepper, type SpringName, type SpringSpec } from "./springs";

/** Frame scheduling, replaceable in tests. */
export interface FrameClock {
  request(callback: (time: number) => void): number;
  cancel(id: number): void;
  now(): number;
}

const browserFrames: FrameClock = {
  request: (callback) => requestAnimationFrame(callback),
  cancel: (id) => cancelAnimationFrame(id),
  now: () => performance.now(),
};

export interface SpringOptions {
  from: number;
  to: number;
  /** Start speed in units per second (a drag's release velocity), in the direction of travel or against it. */
  velocity?: number;
  name?: SpringName | SpringSpec;
  /** Called with the value on every frame, and once with `to` at the end. */
  onUpdate: (value: number) => void;
  /** Called once the spring has settled (not when it is stopped). */
  onDone?: () => void;
  /** Frame scheduling; the browser's requestAnimationFrame by default. */
  frames?: FrameClock;
}

export interface SpringHandle {
  /** Stops the spring where it is and returns that value (the end value once it has settled). */
  stop(): number;
}

/** Runs a spring from `from` to `to`. With Reduce Motion it jumps to `to` at once and calls `onDone`. */
export function spring({ from, to, velocity = 0, name = "push", onUpdate, onDone, frames = browserFrames }: SpringOptions): SpringHandle {
  if (prefersReducedMotion()) {
    onUpdate(to);
    onDone?.();
    return { stop: () => to };
  }
  const stepper = springStepper({ from, to, velocity, name });
  let last = frames.now();
  let live = true;
  let id = 0;
  const frame = (time: number) => {
    if (!live) return;
    const now = Number.isFinite(time) ? time : frames.now();
    const { value, done } = stepper.step(now - last);
    last = now;
    onUpdate(value);
    if (done) { live = false; onDone?.(); return; }
    id = frames.request(frame);
  };
  id = frames.request(frame);
  return {
    stop() {
      if (live) { live = false; frames.cancel(id); }
      return stepper.value;
    },
  };
}

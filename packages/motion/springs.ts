// The named springs of YouEye's motion, and the same springs as CSS easings for the Web Animations API.
// A spring is given as `response` (seconds for one swing) and `damping` (1 = no overshoot, below 1 = a little).
// Nothing here touches the DOM at import time: the module is safe to import while rendering on the server.

export interface SpringSpec {
  /** Seconds for one swing. */
  response: number;
  /** 1 settles without overshoot; below 1 overshoots a little. */
  damping: number;
}

/** YouEye's motion feel: every moving thing uses one of these. */
export const SPRINGS = {
  /** Sheets, galleries, menus, the drawer. */
  sheet: { response: 0.32, damping: 1 },
  /** Pages and screens pushed in, page turns. */
  push: { response: 0.3, damping: 1 },
  /** An app growing from its icon. */
  app: { response: 0.34, damping: 0.96 },
  /** Tiles and icons making room, resizes. */
  reflow: { response: 0.27, damping: 1 },
  /** Picking a tile or an icon up. */
  lift: { response: 0.2, damping: 0.9 },
} as const satisfies Record<string, SpringSpec>;

export type SpringName = keyof typeof SPRINGS;

/** Fades (things appearing and going without moving). */
export const FADE_MS = 160;
/** With Reduce Motion every movement becomes a fade this long. */
export const REDUCED_MS = 150;
/** The easing used where a browser has no CSS `linear()`. */
export const FALLBACK_EASING = "cubic-bezier(.2,.9,.25,1)";

const MAX_POINTS = 40;
const SAMPLE_DT = 1 / 240;
const MAX_SECONDS = 2;
// Simulation substeps per sample (about 1 ms each: small enough that the path matches the exact spring).
const SUBSTEPS = 4;

/** The spec of a named spring (an unknown name falls back to `push`). */
export function springSpec(name: SpringName | SpringSpec = "push"): SpringSpec {
  if (typeof name === "object") return name;
  return SPRINGS[name] ?? SPRINGS.push;
}

/** Stiffness and friction of a unit-mass spring with this response and damping. */
export function springCoefficients(name: SpringName | SpringSpec = "push"): { stiffness: number; friction: number } {
  const { response, damping } = springSpec(name);
  return { stiffness: Math.pow((2 * Math.PI) / response, 2), friction: (4 * Math.PI * damping) / response };
}

export interface SpringStepper {
  /** Advances by `dtMs` (capped at 64 ms, so a stalled tab does not jump) and says where the spring is. */
  step(dtMs: number): { value: number; velocity: number; done: boolean };
  /** Where the spring is now. */
  readonly value: number;
  /** Its speed now, in value units per second. */
  readonly velocity: number;
  readonly done: boolean;
}

/**
 * A pure spring from `from` to `to`, starting at `velocity` (units per second, e.g. a drag's release velocity).
 * No timers and no DOM: the caller steps it (`spring()` in ./spring.ts steps it once per frame).
 */
export function springStepper({ from, to, velocity = 0, name = "push" }: {
  from: number; to: number; velocity?: number; name?: SpringName | SpringSpec;
}): SpringStepper {
  const spec = springSpec(name);
  const { stiffness, friction } = springCoefficients(spec);
  let x = from - to; // offset from the target
  let v = velocity;
  let done = false;
  // What "close enough" means scales with how far the spring travels (from the distance or from the start speed).
  const span = Math.max(Math.abs(from - to), (Math.abs(velocity) * spec.response) / (2 * Math.PI), 1e-3);
  const settled = () => Math.abs(x) < span * 0.0008 && Math.abs(v) < span * 0.01;
  return {
    step(dtMs) {
      if (!done) {
        const dt = Math.min(0.064, Math.max(0, dtMs) / 1000);
        const n = Math.max(1, Math.ceil(dt / 0.001));
        const h = dt / n;
        for (let i = 0; i < n; i++) {
          v += (-stiffness * x - friction * v) * h;
          x += v * h;
        }
        if (settled()) { x = 0; v = 0; done = true; }
      }
      return { value: to + x, velocity: v, done };
    },
    get value() { return to + x; },
    get velocity() { return v; },
    get done() { return done; },
  };
}

export interface SpringTiming {
  /** A CSS easing: the spring sampled into `linear(...)`, or a cubic-bezier where `linear()` is not supported. */
  easing: string;
  /** Milliseconds until the spring has settled. */
  duration: number;
}

/**
 * The spring's path from 0 to 1, sampled at even times (at most 40 points, starting at 0 and ending exactly at 1),
 * and how long it takes to settle.
 */
export function sampleSpring(name: SpringName | SpringSpec = "push"): { points: number[]; duration: number } {
  const { stiffness, friction } = springCoefficients(name);
  const path: number[] = [];
  let x = 0, v = 0, t = 0;
  while (t < MAX_SECONDS) {
    for (let i = 0; i < SUBSTEPS; i++) {
      v += (-stiffness * (x - 1) - friction * v) * (SAMPLE_DT / SUBSTEPS);
      x += v * (SAMPLE_DT / SUBSTEPS);
    }
    t += SAMPLE_DT;
    path.push(x);
    if (t > 0.1 && Math.abs(x - 1) < 0.001 && Math.abs(v) < 0.02) break;
  }
  // Evenly spaced in time (what linear() assumes), interpolated between the simulation's samples.
  const full = [0, ...path];
  const n = Math.min(MAX_POINTS - 1, path.length);
  const points = [0];
  for (let i = 1; i < n; i++) {
    const at = (i * path.length) / n, j = Math.floor(at);
    points.push(+(full[j] + (full[j + 1] - full[j]) * (at - j)).toFixed(4));
  }
  points.push(1);
  return { points, duration: Math.round(path.length * SAMPLE_DT * 1000) };
}

let linearSupport: boolean | undefined;
/** Whether this browser understands CSS `linear()` easings (asked once, only in a browser; elsewhere true). */
export function supportsLinearEasing(): boolean {
  if (linearSupport === undefined) {
    const css = (globalThis as { CSS?: { supports?: (p: string, v: string) => boolean } }).CSS;
    if (typeof document === "undefined" || typeof css?.supports !== "function") return true;
    try { linearSupport = css.supports("animation-timing-function", "linear(0, 1)"); } catch { linearSupport = false; }
  }
  return linearSupport;
}

const timings = new Map<string, SpringTiming>();
/** The named spring as `{ easing, duration }` for `element.animate()`. */
export function timing(name: SpringName = "push", linear = supportsLinearEasing()): SpringTiming {
  const key = `${name in SPRINGS ? name : "push"}:${linear}`;
  let found = timings.get(key);
  if (!found) {
    const { points, duration } = sampleSpring(name);
    found = { easing: linear ? `linear(${points.join(", ")})` : FALLBACK_EASING, duration };
    timings.set(key, found);
  }
  return found;
}

/** Just the easing string of a named spring. */
export function springEasing(name: SpringName = "push"): string {
  return timing(name).easing;
}

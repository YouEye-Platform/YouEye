// Web Animations with the named springs. Only `transform` and `opacity` are animated anywhere in YouEye's motion:
// they stay on the compositor and never make the page lay out again.

import { prefersReducedMotion } from "./reduced";
import { FADE_MS, REDUCED_MS, timing, type SpringName } from "./springs";

type Animatable = Pick<Element, "animate">;

/**
 * Animates `el` through `keyframes` with a named spring (`extra` overrides timing options, e.g. `fill`).
 * With Reduce Motion only the opacity of the keyframes plays, over 150 ms; a pure move returns null (it jumps).
 */
export function animate(
  el: Animatable | null | undefined,
  keyframes: Keyframe[],
  name: SpringName = "push",
  extra: KeyframeAnimationOptions = {},
): Animation | null {
  if (!el || typeof el.animate !== "function") return null;
  try {
    if (prefersReducedMotion()) {
      if (!keyframes.length || !keyframes.every((frame) => frame.opacity != null)) return null;
      const opacity = keyframes.map((frame) => ({ opacity: frame.opacity, ...(frame.offset != null ? { offset: frame.offset } : {}) }));
      return el.animate(opacity, { duration: REDUCED_MS, easing: "ease-out", fill: extra.fill ?? "none" });
    }
    return el.animate(keyframes, { ...timing(name), fill: "none", ...extra });
  } catch {
    return null;
  }
}

/** Fades `el` from one opacity to another (160 ms; 150 ms with Reduce Motion). */
export function fade(
  el: Animatable | null | undefined,
  from: number,
  to: number,
  extra: KeyframeAnimationOptions = {},
): Animation | null {
  if (!el || typeof el.animate !== "function") return null;
  try {
    return el.animate([{ opacity: from }, { opacity: to }], {
      duration: prefersReducedMotion() ? REDUCED_MS : FADE_MS, easing: "ease-out", ...extra,
    });
  } catch {
    return null;
  }
}

/** Runs `fn` once the animation has finished or was cancelled; at once when there is no animation. */
export function finished(animation: Animation | null | undefined, fn: () => void): void {
  if (!animation) { fn(); return; }
  animation.finished.then(fn, fn);
}

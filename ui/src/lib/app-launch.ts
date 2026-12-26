/**
 * An app opens from its icon and closes back into it (the phone app). Apps live on their own address, so the open is
 * an overlay that grows from the icon's box to the whole screen with the app spring (the theme's background and the
 * app's icon at icon size in the middle) while the browser goes to the app at the same moment: the animation never
 * delays the open. The tap leaves a note `{ app, page, time }` in sessionStorage; when the home is shown again (back
 * from the app, from the back/forward cache or a fresh load within 10 minutes), a full-screen overlay shrinks into the
 * app's icon when it is on the page in view, and fades otherwise. A page restored from the cache never shows the
 * opening overlay. With Reduce Motion nothing grows or shrinks (the return only fades).
 *
 * Only the dashboard's own surfaces grow apps (its phone home, its app list and All apps in the dashboard); a drawer
 * embedded in Settings, the Market or a native app opens apps as before.
 */

import { SPRINGS, fade, finished, flipOffset, offsetAt, offsetTransform, prefersReducedMotion, spring, type Box } from "@youeye/motion";

export const LAUNCH_KEY = "youeye:app-launch";
/** A note older than this is not a return from that app. */
export const RETURN_WITHIN_MS = 10 * 60 * 1000;
/** Where apps grow from their icon: the phone's width. */
const PHONE_QUERY = "(max-width: 640px)";
/** The rounding of an icon's tile (its share of the icon's size) at the start of the grow and the end of the shrink. */
const ICON_ROUNDING = 0.24;
/** The background is solid from this far on; before, it fades, so no box stands behind an icon that has none. */
const SOLID_FROM = 0.3;
/** An open that never navigated (a blocked or failed open) takes its overlay away after this long. */
const STUCK_MS = 6000;

export interface LaunchNote {
  /** The app's id. */
  app: string;
  /** The home page the app was opened from (-1: not from the home's pages). */
  page: number;
  /** When (Date.now()). */
  time: number;
}

export type ReturnMotion = "shrink" | "fade" | "none";

/** A launch note read back; null when it is missing or not one. */
export function parseLaunchNote(raw: string | null | undefined): LaunchNote | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<LaunchNote> | null;
    if (!value || typeof value.app !== "string" || !value.app || typeof value.time !== "number" || !Number.isFinite(value.time)) return null;
    return { app: value.app, page: typeof value.page === "number" && Number.isInteger(value.page) ? value.page : -1, time: value.time };
  } catch {
    return null;
  }
}

/**
 * How the home shows itself again: "shrink" into the app's icon when it is on the page in view, "fade" when it is not
 * (or with Reduce Motion), and "none" without a note, or with one older than 10 minutes (or from the future).
 */
export function returnMotion({ note, now, iconInView, reducedMotion }: {
  note: LaunchNote | null;
  now: number;
  iconInView: boolean;
  reducedMotion: boolean;
}): ReturnMotion {
  if (!note) return "none";
  const age = now - note.time;
  if (!(age >= 0) || age > RETURN_WITHIN_MS) return "none";
  if (reducedMotion) return "fade";
  return iconInView ? "shrink" : "fade";
}

// ── In the browser ──────────────────────────────────────────────────────────────────────────────────

const ICON_SELECTOR = "[data-launch-icon], [data-drawer-icon], [data-plate-wrap]";

/** Whether this document grows apps from their icons: the dashboard itself, or a frame the dashboard opened with
 *  `host=home` (All apps), at a phone's width. */
function growsHere(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  if (!window.matchMedia(PHONE_QUERY).matches) return false;
  if (window.top === window) return true;
  return new URLSearchParams(window.location.search).get("host") === "home";
}

function screenBox(): Box {
  return { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
}

/** The full-screen overlay: the theme's background with the app's icon in the middle. */
function makeOverlay(kind: "open" | "return", icon: Element | null, iconBox: Box | null): { layer: HTMLDivElement; mark: HTMLElement | null } {
  const layer = document.createElement("div");
  layer.setAttribute("data-app-launch", kind);
  layer.setAttribute("aria-hidden", "true");
  Object.assign(layer.style, {
    position: "fixed", left: "0", top: "0", width: "100vw", height: "100dvh", zIndex: "2147483000",
    background: "var(--background, #fff)", pointerEvents: "none", transformOrigin: "0 0", overflow: "hidden",
    display: "grid", placeItems: "center", willChange: "transform",
  } satisfies Partial<CSSStyleDeclaration>);
  document.body.append(layer);
  const mark = icon && iconBox ? addMark(layer, icon, iconBox) : null;
  return { layer, mark };
}

/** Draws the overlay `progress` of the way from the icon's box (0) to the whole screen (1). */
function paint(layer: HTMLElement, mark: HTMLElement | null, iconBox: Box, progress: number) {
  const screen = screenBox();
  const start = flipOffset(iconBox, screen, { x: 0, y: 0 });
  const at = start ? offsetAt(start, progress) : { tx: 0, ty: 0, sx: 1, sy: 1 };
  layer.style.transform = offsetTransform(at);
  // The corners stay round like the icon's as it grows, and square once it fills the screen.
  const radius = ICON_ROUNDING * Math.min(iconBox.width, iconBox.height) * Math.max(0, Math.min(1, 1 - progress));
  layer.style.borderRadius = `${radius / at.sx}px / ${radius / at.sy}px`;
  const solid = Math.round(100 * Math.max(0, Math.min(1, progress / SOLID_FROM)));
  layer.style.background = `color-mix(in srgb, var(--background, #fff) ${solid}%, transparent)`;
  // The icon keeps its size while the layer scales, and gives way to the screen near the end.
  if (mark) {
    mark.style.transform = `scale(${1 / at.sx}, ${1 / at.sy})`;
    mark.style.opacity = String(Math.max(0, Math.min(1, (1 - progress) / 0.35)));
  }
}

/** The icon inside a tapped element (itself when it is one). */
function iconIn(from: Element | null | undefined): Element | null {
  if (!from) return null;
  return from.matches(ICON_SELECTOR) ? from : from.querySelector(ICON_SELECTOR) ?? from;
}

/** Takes overlays away: the opening ones, or every one. */
function removeOverlays(kind: "open" | "all" = "all") {
  const selector = kind === "open" ? '[data-app-launch="open"]' : "[data-app-launch]";
  for (const layer of document.querySelectorAll(selector)) layer.remove();
}

let restoreWatch = false;
/** A page restored from the back/forward cache never shows the opening overlay. */
function watchRestore() {
  if (restoreWatch) return;
  restoreWatch = true;
  // Only the opening overlay: the way back may already be playing its own.
  window.addEventListener("pageshow", (event) => { if (event.persisted) removeOverlays("open"); });
}

/**
 * An app is being opened from `from` (the tapped tile, row or icon): leaves the note for the way back and grows the
 * overlay from its icon. Call it in the tap's handler and let the open go ahead at the same moment. Says whether the
 * overlay grows (it covers the screen until the app is there).
 */
export function launchFromIcon(appId: string, from: Element | null | undefined, page = -1): boolean {
  if (typeof window === "undefined" || !appId) return false;
  // Only where apps grow: a drawer embedded elsewhere (or a wide screen) leaves no note, so the home never plays a
  // way back from an app it did not open. With Reduce Motion the note is still left (the way back fades).
  if (!growsHere()) return false;
  const time = Date.now();
  try {
    window.sessionStorage.setItem(LAUNCH_KEY, JSON.stringify({ app: appId, page, time } satisfies LaunchNote));
  } catch { /* private mode or full: no way back to animate */ }
  const layer = grow(from);
  // An open that never left this page (blocked, or a download) forgets its note (there is nothing to come back from)
  // and gives the page back.
  window.setTimeout(() => {
    if (layer && !layer.isConnected) return;
    try {
      if (parseLaunchNote(window.sessionStorage.getItem(LAUNCH_KEY))?.time === time) window.sessionStorage.removeItem(LAUNCH_KEY);
    } catch { /* no storage */ }
    if (layer) finished(fade(layer, 1, 0, { fill: "forwards" }), () => layer.remove());
  }, STUCK_MS);
  return layer !== null;
}

/** Grows the opening overlay from the tapped element's icon; null when nothing grows (Reduce Motion, no icon). */
function grow(from: Element | null | undefined): HTMLElement | null {
  if (prefersReducedMotion()) return null;
  const icon = iconIn(from);
  if (!icon) return null;
  const rect = icon.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  const iconBox: Box = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  watchRestore();
  removeOverlays();
  const { layer, mark } = makeOverlay("open", icon, iconBox);
  paint(layer, mark, iconBox, 0);
  spring({ from: 0, to: 1, name: "app", onUpdate: (p) => paint(layer, mark, iconBox, p) });
  return layer;
}

/**
 * Where the app's icon is: the element, null when it is not on the page in view (or not there at all), undefined while
 * the surface does not know yet (the home's apps are still loading).
 */
export type IconFor = (appId: string) => Element | null | undefined;

/** How long the way back waits for the app's icon (the home's apps still loading) before the screen fades instead. */
export const ICON_WAIT_MS = 800;

/** Puts the app's icon in the middle of an overlay put up without one. */
function addMark(layer: HTMLElement, icon: Element, iconBox: Box): HTMLElement {
  const mark = document.createElement("div");
  Object.assign(mark.style, { width: `${iconBox.width}px`, height: `${iconBox.height}px`, display: "grid", placeItems: "center" });
  const copy = icon.cloneNode(true) as HTMLElement;
  copy.removeAttribute("id");
  copy.style.width = `${iconBox.width}px`;
  copy.style.height = `${iconBox.height}px`;
  copy.style.transform = "none";
  mark.append(copy);
  layer.append(mark);
  return mark;
}

/**
 * The home is shown again: takes the opening overlay away and reads (and removes) the note. With a fresh note a
 * full-screen overlay goes up at once, before the home knows its apps; it shrinks into the app's icon once
 * `iconFor(appId)` finds it on the page in view, and fades when it is not there (or not found within ICON_WAIT_MS, or
 * with Reduce Motion). Call it when the home mounts and on `pageshow`.
 */
export function playReturn(iconFor: IconFor): void {
  if (typeof window === "undefined") return;
  removeOverlays("open");
  let note: LaunchNote | null = null;
  try {
    note = parseLaunchNote(window.sessionStorage.getItem(LAUNCH_KEY));
    window.sessionStorage.removeItem(LAUNCH_KEY);
  } catch { /* no storage: nothing to come back from */ }
  if (!note || typeof window.matchMedia !== "function" || !window.matchMedia(PHONE_QUERY).matches) return;
  const reducedMotion = prefersReducedMotion();
  // An old note (or one from the future) is no return.
  if (returnMotion({ note, now: Date.now(), iconInView: false, reducedMotion }) === "none") return;
  const app = note.app;
  removeOverlays();
  const { layer } = makeOverlay("return", null, null);
  // While it hides the home, the cover takes the taps meant for what it hides; once it moves they reach the home.
  layer.style.pointerEvents = "auto";
  const started = performance.now();
  const look = () => {
    if (!layer.isConnected) return;
    const found = reducedMotion ? null : iconFor(app);
    if (found === undefined && performance.now() - started < ICON_WAIT_MS) {
      requestAnimationFrame(look);
      return;
    }
    layer.style.pointerEvents = "none";
    const icon = found ? iconIn(found) : null;
    const rect = icon?.getBoundingClientRect();
    const inView = !!rect && rect.width > 0 && rect.height > 0
      && rect.right > 0 && rect.left < window.innerWidth && rect.bottom > 0 && rect.top < window.innerHeight;
    if (!icon || !rect || !inView || reducedMotion) {
      finished(fade(layer, 1, 0, { fill: "forwards" }), () => layer.remove());
      return;
    }
    const iconBox: Box = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
    const mark = addMark(layer, icon, iconBox);
    paint(layer, mark, iconBox, 1);
    // Closing settles without overshoot.
    spring({
      from: 1, to: 0, name: { ...SPRINGS.app, damping: 1 },
      onUpdate: (p) => paint(layer, mark, iconBox, p),
      onDone: () => layer.remove(),
    });
  };
  look();
}

/**
 * Plays the way back when the surface mounts (call it before it knows where its icons are: `iconFor` says undefined
 * until then) and again whenever the page is shown from the back/forward cache.
 */
export function watchReturn(iconFor: IconFor): () => void {
  if (typeof window === "undefined") return () => {};
  const onShow = (event: PageTransitionEvent) => { if (event.persisted) playReturn(iconFor); };
  playReturn(iconFor);
  window.addEventListener("pageshow", onShow);
  return () => window.removeEventListener("pageshow", onShow);
}

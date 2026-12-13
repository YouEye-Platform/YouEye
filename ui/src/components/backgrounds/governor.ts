/**
 * The frame governor: the one place that decides when a live wallpaper draws and what pointer it sees.
 *
 * - At most 30 frames a second on a touch screen (`pointer: coarse`), canvas pixel ratio at most 1.5.
 * - Nothing while the page is hidden or something covers the home (home-cover.ts); it picks up again
 *   where it stopped.
 * - A gallery tile (preview) draws 20 frames a second at pixel ratio 1, only while it is on screen,
 *   and never sees the pointer.
 * - Reduced motion (the system's or the wallpaper's own Turn off animation) draws one still frame.
 * - The pointer comes from pointer events, so a finger counts; with React to mouse off, neither moves
 *   nor taps reach the wallpaper.
 *
 * `FrameGate` and `PointerFeed` are plain logic (tested with a fake clock); `mountWallpaper` wires them
 * to a canvas, requestAnimationFrame and the page's observers.
 */

import { isHomeCovered, subscribeHomeCover } from "@/lib/home-cover";
import { NO_POINTER, hexRgb, type Painter, type PainterEnv, type PainterFactory, type WeatherKind } from "./painter";
import type { WallpaperCustomization } from "./background-config";

export const TOUCH_FPS = 30;
export const PREVIEW_FPS = 20;
export const MAX_PIXEL_RATIO = 1.5;
/** The time a still frame shows (far enough in for every wallpaper to have something on screen). */
export const STILL_FRAME_T = 8;

export interface GateOptions {
  preview: boolean;
  coarse: boolean;
}

export interface GateFlags {
  hidden: boolean;
  covered: boolean;
  offscreen: boolean;
  reduced: boolean;
}

/** Milliseconds between frames: 50 for a preview, 1000/30 on a touch screen, every frame otherwise. */
export const frameInterval = ({ preview, coarse }: GateOptions) =>
  preview ? 1000 / PREVIEW_FPS : coarse ? 1000 / TOUCH_FPS : 0;

export const pixelRatio = (devicePixelRatio: number, preview: boolean) =>
  Math.max(1, Math.min(devicePixelRatio || 1, preview ? 1 : MAX_PIXEL_RATIO));

/** Decides, frame by frame, whether to draw and with which time. */
export class FrameGate {
  readonly interval: number;
  private readonly preview: boolean;
  private flags: GateFlags = { hidden: false, covered: false, offscreen: false, reduced: false };
  private last: number | null = null;
  /** Seconds the wallpaper has been drawn: stands still while nothing is drawn. */
  private elapsed = 0;

  constructor(options: GateOptions) {
    this.interval = frameInterval(options);
    this.preview = options.preview;
  }

  set(flags: Partial<GateFlags>) {
    const wasRunning = this.running;
    this.flags = { ...this.flags, ...flags };
    if (!wasRunning) this.last = null; // a pause is not a long frame
  }

  /** Whether frames are drawn at all (else the governor asks for none). */
  get running(): boolean {
    const f = this.flags;
    return !f.hidden && !f.covered && !f.reduced && !(this.preview && f.offscreen);
  }

  /** Whether a still frame should be drawn (reduced motion, but the wallpaper can be seen). */
  get still(): boolean {
    const f = this.flags;
    return f.reduced && !f.hidden && !(this.preview && f.offscreen);
  }

  /** Called on each animation frame; returns the frame to draw, or null to skip this one. */
  tick(now: number): { t: number; dt: number } | null {
    if (!this.running) {
      this.last = null;
      return null;
    }
    if (this.last === null) {
      this.last = now;
      const dt = 1 / 60;
      this.elapsed += dt;
      return { t: this.elapsed, dt };
    }
    // a frame up to a millisecond early still counts, so 60 Hz screens keep an even 30 or 20
    if (now - this.last < this.interval - 1) return null;
    const dt = Math.min(0.1, Math.max(0, now - this.last) / 1000);
    this.last = now;
    this.elapsed += dt;
    return { t: this.elapsed, dt };
  }
}

/** The one pointer feed a wallpaper reads: where the pointer is, and which taps reach it. */
export class PointerFeed {
  readonly position = { x: NO_POINTER, y: NO_POINTER };
  private enabled: boolean;

  constructor(private readonly preview: boolean, enabled = true) {
    this.enabled = enabled && !preview;
  }

  get reacts() {
    return this.enabled;
  }

  setEnabled(on: boolean) {
    this.enabled = on && !this.preview;
    if (!this.enabled) this.leave();
  }

  move(x: number, y: number) {
    if (!this.enabled) return;
    this.position.x = x;
    this.position.y = y;
  }

  leave() {
    this.position.x = NO_POINTER;
    this.position.y = NO_POINTER;
  }

  /** Whether a tap at this place goes to the wallpaper. */
  tap(): boolean {
    return this.enabled;
  }
}

/** Everything a mounted wallpaper draws from; `update` takes a new one without starting over. */
export interface WallpaperSpec {
  painter: PainterFactory;
  colors: readonly string[];
  bg: string;
  customization: WallpaperCustomization;
  reactsToPointer: boolean;
  weather: WeatherKind;
  hour: number;
  sun: { rise: number; set: number };
  /** Draws one still frame instead of moving (reduced motion or Turn off animation). */
  still: boolean;
}

export interface MountOptions {
  preview: boolean;
}

export interface WallpaperController {
  update(spec: WallpaperSpec): void;
  destroy(): void;
}

const INTERACTIVE = "button,a,input,select,textarea,label,iframe,[role=button],[role=dialog],[role=menu],[data-no-wallpaper-tap]";

/** Whether a tap at this element lands on the bare home (not a widget, an icon or a control). */
function bareHome(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest(INTERACTIVE)) return false;
  if (target.closest(".react-grid-item,[data-widget-id],[data-phone-tile]")) return false;
  return true;
}

/** Mounts a painter into `container` (which must be positioned) and keeps it governed. */
export function mountWallpaper(container: HTMLElement, first: WallpaperSpec, options: MountOptions): WallpaperController {
  const preview = options.preview;
  const coarse = window.matchMedia("(pointer: coarse)").matches;
  const gate = new FrameGate({ preview, coarse });
  const feed = new PointerFeed(preview, first.reactsToPointer);
  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-hidden", "true");
  canvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;display:block";
  container.appendChild(canvas);
  const ctx = canvas.getContext("2d");
  let spec = first;
  let painter: Painter | null = null;
  let raf = 0;
  let destroyed = false;

  const env: PainterEnv = {
    ctx: ctx as CanvasRenderingContext2D,
    w: 1,
    h: 1,
    colors: [],
    rgb: [],
    bg: "#000000",
    c: first.customization,
    mouse: feed.position,
    preview,
    hour: first.hour,
    sun: first.sun,
    weather: first.weather,
    makeCanvas: (w, h) => {
      if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(w, h);
      const small = document.createElement("canvas");
      small.width = w;
      small.height = h;
      return small;
    },
  };

  const applySpec = () => {
    env.colors = [...spec.colors];
    env.rgb = spec.colors.map(hexRgb);
    env.bg = spec.bg;
    env.c = spec.customization;
    env.hour = spec.hour;
    env.sun = spec.sun;
    env.weather = spec.weather;
    feed.setEnabled(spec.reactsToPointer);
  };

  const size = () => {
    if (!ctx) return;
    const rect = container.getBoundingClientRect();
    const ratio = pixelRatio(window.devicePixelRatio, preview);
    env.w = Math.max(1, rect.width);
    env.h = Math.max(1, rect.height);
    canvas.width = Math.round(env.w * ratio);
    canvas.height = Math.round(env.h * ratio);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    painter?.resize?.();
  };

  const drawStill = () => {
    if (!painter) return;
    painter.frame(STILL_FRAME_T, 1 / 60);
  };

  const loop = (now: number) => {
    raf = 0;
    if (destroyed || !painter) return;
    const f = gate.tick(now);
    if (f) painter.frame(f.t, f.dt);
    if (gate.running) raf = requestAnimationFrame(loop);
  };

  const wake = () => {
    if (destroyed) return;
    if (gate.running && !raf) raf = requestAnimationFrame(loop);
    if (!gate.running && raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
  };

  const start = (factory: PainterFactory) => {
    if (!ctx) return;
    try {
      painter = factory(env);
      size();
      painter.resize?.();
      // the first frame at once, so a tile or a new pick shows something immediately
      painter.frame(spec.still ? STILL_FRAME_T : 1 / 60, 1 / 60);
    } catch (error) {
      painter = null;
      console.error("Wallpaper failed to start", error);
    }
  };

  applySpec();
  gate.set({ hidden: document.hidden, covered: isHomeCovered(), reduced: spec.still, offscreen: preview });
  start(spec.painter);
  wake();

  const ro = new ResizeObserver(() => {
    size();
    if (gate.still) drawStill();
  });
  ro.observe(container);

  let io: IntersectionObserver | null = null;
  if (preview) {
    io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) gate.set({ offscreen: !entry.isIntersecting });
        wake();
      },
      { threshold: 0.05 },
    );
    io.observe(container);
  }

  const onVisibility = () => {
    gate.set({ hidden: document.hidden });
    wake();
  };
  document.addEventListener("visibilitychange", onVisibility);

  const offCover = subscribeHomeCover((covered) => {
    gate.set({ covered });
    wake();
  });

  // The pointer: only the home's own wallpaper, never a gallery tile.
  const local = (e: PointerEvent) => {
    const rect = container.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };
  let down: { x: number; y: number; at: number; id: number } | null = null;
  const onMove = (e: PointerEvent) => {
    if (e.pointerType === "touch" && !down) return;
    const p = local(e);
    feed.move(p.x, p.y);
  };
  const onDown = (e: PointerEvent) => {
    const p = local(e);
    down = bareHome(e.target) ? { ...p, at: e.timeStamp, id: e.pointerId } : null;
    if (e.pointerType === "touch") feed.move(p.x, p.y);
  };
  const onUp = (e: PointerEvent) => {
    const p = local(e);
    const tap = down && down.id === e.pointerId && Math.hypot(p.x - down.x, p.y - down.y) < 12 && e.timeStamp - down.at < 500;
    down = null;
    if (tap && feed.tap() && painter?.click && gate.running) painter.click(p.x, p.y);
    if (e.pointerType === "touch") feed.leave();
  };
  const onLeave = () => feed.leave();
  if (!preview) {
    window.addEventListener("pointermove", onMove, { passive: true });
    window.addEventListener("pointerdown", onDown, { passive: true });
    window.addEventListener("pointerup", onUp, { passive: true });
    window.addEventListener("pointercancel", onLeave, { passive: true });
    document.documentElement.addEventListener("pointerleave", onLeave);
    window.addEventListener("blur", onLeave);
  }

  return {
    update(next) {
      const restart = next.painter !== spec.painter;
      const recolour = next.colors.join() !== spec.colors.join() || next.bg !== spec.bg;
      spec = next;
      applySpec();
      gate.set({ reduced: spec.still });
      if (restart) start(spec.painter);
      else if (recolour) painter?.resize?.();
      if (gate.still) drawStill();
      wake();
    },
    destroy() {
      destroyed = true;
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
      io?.disconnect();
      offCover();
      document.removeEventListener("visibilitychange", onVisibility);
      if (!preview) {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerdown", onDown);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onLeave);
        document.documentElement.removeEventListener("pointerleave", onLeave);
        window.removeEventListener("blur", onLeave);
      }
      canvas.remove();
    },
  };
}

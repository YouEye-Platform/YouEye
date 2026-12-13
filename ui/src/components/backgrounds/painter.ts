/**
 * The contract of a live wallpaper: a painter draws one frame on a 2D canvas it is given. The frame
 * governor (governor.ts) owns everything else: the canvas, its size, the frame rate, when nothing is
 * drawn, the pointer and taps. A painter never listens to events or schedules frames of its own.
 */

import type { BackgroundCustomization } from "./shared";

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

/** The world a painter draws in; the governor keeps it current. */
export interface PainterEnv {
  ctx: CanvasRenderingContext2D;
  /** Size in CSS pixels (the governor scales the canvas for the pixel ratio). */
  w: number;
  h: number;
  /** The six colours of the chosen preset (or of the time of day). */
  colors: string[];
  rgb: Rgb[];
  /** The ground colour. */
  bg: string;
  c: BackgroundCustomization;
  /** Where the pointer is, in CSS pixels; far outside the canvas when there is none to react to. */
  mouse: { x: number; y: number };
  /** A gallery tile: fewer elements, no pointer. */
  preview: boolean;
  /** The local hour (0–24, fractional) the colours stand for; Weather reads it for day and night. */
  hour: number;
  /** Sunrise and sunset (local hours) where the person is; 6.5 and 18.5 when unknown. */
  sun: { rise: number; set: number };
  /** What the Weather wallpaper shows. */
  weather: WeatherKind;
  /** Makes a small canvas (Liquid and Weather draw a tenth of the size and scale it up). */
  makeCanvas: (w: number, h: number) => HTMLCanvasElement | OffscreenCanvas;
}

export type WeatherKind = "clear" | "clouds" | "rain" | "snow" | "storm" | "fog";

export interface Painter {
  /** The size or the colours changed (also called once before the first frame). */
  resize?(): void;
  /** Draws a frame: `t` seconds since the wallpaper started, `dt` seconds since the last frame. */
  frame(t: number, dt: number): void;
  /** A tap on the home (only while the person lets the wallpaper react). */
  click?(x: number, y: number): void;
}

export type PainterFactory = (env: PainterEnv) => Painter;

/** Far outside any canvas: where the pointer is when there is nothing to react to. */
export const NO_POINTER = -100000;

export const TAU = Math.PI * 2;

export const rgba = (c: Rgb, a: number) =>
  `rgba(${c.r | 0},${c.g | 0},${c.b | 0},${Math.max(0, Math.min(1, a))})`;

export function hexRgb(hex: string): Rgb {
  const clean = hex.charAt(0) === "#" ? hex.substring(1) : hex;
  const n = Number.parseInt(clean.length === 3 ? clean.split("").map((d) => d + d).join("") : clean.substring(0, 6), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

/** Relative luminance (0 dark … 1 light) of a hex colour. */
export function luminance(hex: string): number {
  const c = hexRgb(hex);
  return (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b) / 255;
}

export const isDarkGround = (env: PainterEnv) => luminance(env.bg) < 0.45;

/** Paints the ground (with `a` below 1 it leaves trails). */
export function fillGround(env: PainterEnv, a = 1) {
  const { ctx } = env;
  ctx.globalAlpha = a;
  ctx.fillStyle = env.bg;
  ctx.fillRect(0, 0, env.w, env.h);
  ctx.globalAlpha = 1;
}

/** Whether `env.hour` falls in the night where the person is. */
export const isNight = (env: PainterEnv) => env.hour < env.sun.rise - 0.4 || env.hour > env.sun.set + 0.9;

/** Makes the small 2D canvas Liquid and Weather draw on (a tenth of the size), scaled up when drawn. */
export function smallCanvas(env: PainterEnv) {
  const canvas = env.makeCanvas(Math.max(8, Math.round(env.w / 10)), Math.max(8, Math.round(env.h / 10)));
  const ctx = canvas.getContext("2d") as CanvasRenderingContext2D | null;
  return ctx ? { canvas, ctx } : null;
}

/** Whether the pointer is somewhere on the canvas. */
export const pointerIn = (env: PainterEnv) =>
  !env.preview && env.mouse.x > NO_POINTER / 2 && env.mouse.y > NO_POINTER / 2;

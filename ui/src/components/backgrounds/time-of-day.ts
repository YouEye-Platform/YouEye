/**
 * Time of day: colours that follow the clock. Eight anchors (night, before sunrise, sunrise, morning,
 * midday, golden hour, sunset, dusk) sit around sunrise and sunset; between two anchors the colours
 * blend, so the wallpaper drifts through the day without a jump. Sunrise and sunset come from the
 * Weather app where it knows them; otherwise 06:30 and 18:30.
 */

import { hexRgb } from "./painter";

export const DEFAULT_SUNRISE = 6.5;
export const DEFAULT_SUNSET = 18.5;

interface Anchor { colors: readonly string[]; bg: string }

const NIGHT: Anchor = { colors: ["#6366f1", "#818cf8", "#22d3ee", "#a78bfa", "#4338ca", "#0e7490"], bg: "#070b1d" };
const BEFORE_SUNRISE: Anchor = { colors: ["#a78bfa", "#f0abfc", "#fb7185", "#fda4af", "#6366f1", "#c084fc"], bg: "#1b1533" };
const SUNRISE: Anchor = { colors: ["#fb923c", "#fdba74", "#f472b6", "#fecdd3", "#f59e0b", "#e879f9"], bg: "#fde8d8" };
const MORNING: Anchor = { colors: ["#0ea5e9", "#38bdf8", "#7dd3fc", "#34d399", "#0284c7", "#22d3ee"], bg: "#eaf6fd" };
const MIDDAY: Anchor = { colors: ["#0284c7", "#0ea5e9", "#38bdf8", "#2dd4bf", "#0369a1", "#60a5fa"], bg: "#e3f1fb" };
const GOLDEN_HOUR: Anchor = { colors: ["#f59e0b", "#fbbf24", "#f97316", "#fb7185", "#ea580c", "#fcd34d"], bg: "#fdf0dc" };
const SUNSET: Anchor = { colors: ["#f97316", "#ec4899", "#8b5cf6", "#f43f5e", "#fb923c", "#a855f7"], bg: "#2a1330" };
const DUSK: Anchor = { colors: ["#6366f1", "#8b5cf6", "#ec4899", "#22d3ee", "#4f46e5", "#a78bfa"], bg: "#120f2c" };

export const TIME_OF_DAY_ANCHORS = { NIGHT, BEFORE_SUNRISE, SUNRISE, MORNING, MIDDAY, GOLDEN_HOUR, SUNSET, DUSK };

const toHex = (v: number) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, "0");

export function mixHex(a: string, b: string, t: number): string {
  const x = hexRgb(a), y = hexRgb(b);
  return `#${toHex(x.r + (y.r - x.r) * t)}${toHex(x.g + (y.g - x.g) * t)}${toHex(x.b + (y.b - x.b) * t)}`;
}

/** Sunrise and sunset that make sense (sunrise before sunset, both within the day), else the defaults. */
export function sensibleSun(rise?: number | null, set?: number | null): { rise: number; set: number } {
  const ok = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  if (!ok(rise) || !ok(set) || rise < 1.5 || set > 22.5 || set - rise < 3) {
    return { rise: DEFAULT_SUNRISE, set: DEFAULT_SUNSET };
  }
  return { rise, set };
}

export interface TimeOfDayColours {
  colors: string[];
  bg: string;
}

/** The colours for `hour` (0–24, fractional) with the sun rising at `rise` and setting at `set`. */
export function timeOfDay(hour: number, rise = DEFAULT_SUNRISE, set = DEFAULT_SUNSET): TimeOfDayColours {
  const sun = sensibleSun(rise, set);
  const h = ((hour % 24) + 24) % 24;
  const at = [
    0,
    sun.rise - 1.2,
    sun.rise + 0.6,
    sun.rise + 2.5,
    (sun.rise + sun.set) / 2,
    sun.set - 1.8,
    sun.set - 0.3,
    sun.set + 1.3,
    24,
  ];
  const list = [NIGHT, BEFORE_SUNRISE, SUNRISE, MORNING, MIDDAY, GOLDEN_HOUR, SUNSET, DUSK, NIGHT];
  for (let i = 0; i < list.length - 1; i++) {
    if (h >= at[i] && h <= at[i + 1]) {
      const t = (h - at[i]) / Math.max(0.001, at[i + 1] - at[i]);
      const s = t * t * (3 - 2 * t);
      return {
        colors: list[i].colors.map((c, k) => mixHex(c, list[i + 1].colors[k], s)),
        bg: mixHex(list[i].bg, list[i + 1].bg, s),
      };
    }
  }
  return { colors: [...NIGHT.colors], bg: NIGHT.bg };
}

/** The local hour now, as a fraction (14.5 = half past two in the afternoon). */
export function hourOf(date: Date): number {
  return date.getHours() + date.getMinutes() / 60 + date.getSeconds() / 3600;
}

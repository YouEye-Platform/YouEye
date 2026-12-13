/**
 * The saved wallpaper (`user_settings.background`) and how every reader understands it. The format only
 * grows: what earlier releases saved reads the same, and anything a reader does not know (a type, a
 * live wallpaper or a colour preset from a later release) shows the default instead of failing.
 *
 *   { type: "solid",    settings: { solidColor } }                       a colour or a CSS gradient
 *   { type: "animated", settings: { animatedStyle, animatedPreset,        a live wallpaper; the preset
 *                                   customization, disableAnimations } }   "time" follows the time of day
 *   { type: "image",    settings: { imageUrl } }                          the person's own photo
 *
 * `customization.reactsToPointer` is the React to mouse switch; missing means on.
 * Server-safe: no React, no DOM.
 */

import { COLOR_PRESETS, DEFAULT_CUSTOMIZATION, type BackgroundCustomization, type ColorPreset } from "./shared";

/** The nine live wallpapers YouEye had before the gallery (saved configs name them). */
export const CLASSIC_STYLES = [
  "flowing-lines",
  "interactive-dots",
  "vertical-bars",
  "horizontal-bars",
  "sliding-ease",
  "dot-particles",
  "smooth-wavy",
  "flowing-ribbons",
  "flowing-dots",
] as const;

/** The ten added with the gallery, in the gallery's order. */
export const NEW_STYLES = [
  "aurora",
  "contours",
  "silk",
  "constellation",
  "liquid",
  "halftone",
  "horizon",
  "orbits",
  "ripples",
  "drift",
] as const;

export const WEATHER_STYLE = "weather" as const;

export const ANIMATED_STYLES = [...NEW_STYLES, ...CLASSIC_STYLES, WEATHER_STYLE] as const;
export type AnimatedStyle = (typeof ANIMATED_STYLES)[number];

/** The colours a gallery tile shows a live wallpaper in until a colour is chosen. */
export const WALLPAPER_DEFAULT_PRESETS: Record<AnimatedStyle, ColorPreset> = {
  aurora: "neon",
  contours: "ocean",
  silk: "sunset",
  constellation: "blue",
  liquid: "sunset",
  halftone: "purple",
  horizon: "neon",
  orbits: "ocean",
  ripples: "blue",
  drift: "purple",
  "flowing-lines": "purple",
  "interactive-dots": "blue",
  "vertical-bars": "ocean",
  "horizontal-bars": "pink",
  "sliding-ease": "orange",
  "dot-particles": "neon",
  "smooth-wavy": "sunset",
  "flowing-ribbons": "green",
  "flowing-dots": "forest",
  weather: "blue",
};

export const TIME_PRESET = "time" as const;
export type WallpaperPreset = ColorPreset | typeof TIME_PRESET;
export const COLOR_PRESET_IDS = Object.keys(COLOR_PRESETS) as ColorPreset[];

export const BACKGROUND_TYPES = ["solid", "animated", "image"] as const;
export type BackgroundType = (typeof BACKGROUND_TYPES)[number];

export interface WallpaperCustomization extends BackgroundCustomization {
  /** The React to mouse (React to touch) switch: false stops pointer moves and taps reaching it. */
  reactsToPointer?: boolean;
}

export interface BackgroundConfig {
  type: BackgroundType;
  settings: {
    solidColor?: string;
    animatedStyle?: AnimatedStyle;
    animatedPreset?: WallpaperPreset;
    customization?: WallpaperCustomization;
    imageUrl?: string;
    disableAnimations?: boolean;
  };
}

export const DEFAULT_STYLE: AnimatedStyle = "smooth-wavy";
export const DEFAULT_PRESET: ColorPreset = "sunset";

export const DEFAULT_BACKGROUND: BackgroundConfig = {
  type: "animated",
  settings: {
    animatedStyle: DEFAULT_STYLE,
    animatedPreset: DEFAULT_PRESET,
    customization: { ...DEFAULT_CUSTOMIZATION },
  },
};

export const isBackgroundType = (v: unknown): v is BackgroundType =>
  typeof v === "string" && (BACKGROUND_TYPES as readonly string[]).includes(v);
export const isAnimatedStyle = (v: unknown): v is AnimatedStyle =>
  typeof v === "string" && (ANIMATED_STYLES as readonly string[]).includes(v);
export const isWallpaperPreset = (v: unknown): v is WallpaperPreset =>
  v === TIME_PRESET || (typeof v === "string" && Object.prototype.hasOwnProperty.call(COLOR_PRESETS, v));

/** The ranges More settings offers; a saved value outside them is brought inside. */
export const CUSTOMIZATION_RANGES = {
  speed: [0.1, 3],
  scale: [0.5, 2],
  intensity: [0.1, 2],
  reactivity: [0, 2],
} as const;

function clampNumber(v: unknown, [lo, hi]: readonly [number, number], fallback: number) {
  return typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback;
}

export function normalizeCustomization(raw: unknown): WallpaperCustomization {
  const c = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const out: WallpaperCustomization = {
    speed: clampNumber(c.speed, CUSTOMIZATION_RANGES.speed, DEFAULT_CUSTOMIZATION.speed),
    scale: clampNumber(c.scale, CUSTOMIZATION_RANGES.scale, DEFAULT_CUSTOMIZATION.scale),
    intensity: clampNumber(c.intensity, CUSTOMIZATION_RANGES.intensity, DEFAULT_CUSTOMIZATION.intensity),
    reactivity: clampNumber(c.reactivity, CUSTOMIZATION_RANGES.reactivity, DEFAULT_CUSTOMIZATION.reactivity),
    gradientEnabled: c.gradientEnabled === true,
  };
  if (c.reactsToPointer === false) out.reactsToPointer = false;
  return out;
}

/** Whether the wallpaper takes the pointer and taps (the React to mouse switch; missing means on). */
export const reactsToPointer = (config: BackgroundConfig) =>
  config.settings.customization?.reactsToPointer !== false;

/**
 * Only the person's own uploads and plain web addresses can be a photo wallpaper, written without
 * anything that could end a CSS `url()`.
 */
export function safeImageUrl(v: unknown): string | null {
  if (typeof v !== "string" || v.length > 2048) return null;
  if (/["'()\\\s<>]/.test(v)) return null;
  if (/^\/user-assets\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(v)) return v;
  if (/^https?:\/\/[^/]/i.test(v)) return v;
  return null;
}

/** A plain colour or a CSS gradient, as the plain colours section and earlier releases saved them. */
export function safeSolidColor(v: unknown): string | null {
  if (typeof v !== "string" || v.length > 400) return null;
  if (/[;{}<>\\]|url\(/i.test(v)) return null;
  return v;
}

/** What a reader shows for a saved wallpaper: the saved one where it is understood, else the default. */
export function normalizeBackground(raw: unknown): BackgroundConfig {
  if (!raw || typeof raw !== "object") return structuredCloneConfig(DEFAULT_BACKGROUND);
  const r = raw as { type?: unknown; settings?: unknown };
  if (!isBackgroundType(r.type)) return structuredCloneConfig(DEFAULT_BACKGROUND);
  const s = r.settings && typeof r.settings === "object" ? (r.settings as Record<string, unknown>) : {};
  const disableAnimations = s.disableAnimations === true ? true : undefined;
  switch (r.type) {
    case "solid": {
      const solidColor = safeSolidColor(s.solidColor);
      return { type: "solid", settings: solidColor ? { solidColor } : {} };
    }
    case "image": {
      const imageUrl = safeImageUrl(s.imageUrl);
      if (!imageUrl) return structuredCloneConfig(DEFAULT_BACKGROUND);
      return { type: "image", settings: { imageUrl } };
    }
    case "animated": {
      // Earlier readers drew Flowing Lines in Purple when a saved wallpaper named neither.
      const animatedStyle = isAnimatedStyle(s.animatedStyle)
        ? s.animatedStyle
        : s.animatedStyle === undefined ? "flowing-lines" : DEFAULT_STYLE;
      // Time of day colours are saved as a colour set plus `timeOfDay` (see savedBackground).
      const animatedPreset = s.timeOfDay === true ? TIME_PRESET
        : isWallpaperPreset(s.animatedPreset)
          ? s.animatedPreset
          : s.animatedPreset === undefined ? "purple" : DEFAULT_PRESET;
      return {
        type: "animated",
        settings: {
          animatedStyle,
          animatedPreset,
          customization: normalizeCustomization(s.customization),
          ...(disableAnimations ? { disableAnimations } : {}),
        },
      };
    }
  }
}

function structuredCloneConfig(c: BackgroundConfig): BackgroundConfig {
  return JSON.parse(JSON.stringify(c)) as BackgroundConfig;
}

/**
 * The settings as they are stored. Time of day colours are stored as a real colour set (the wallpaper's
 * own) with `timeOfDay: true`, never as `animatedPreset: "time"`: a release from before them reads the
 * same row after a rollback, and it looks the colour set up by name (with animation off it would find
 * nothing and stop the home). Readers from this release turn `timeOfDay` back into Time of day.
 */
export function savedBackground(type: BackgroundType, settings: Record<string, unknown>): Record<string, unknown> {
  if (type !== "animated" || settings.animatedPreset !== TIME_PRESET) return settings;
  const style = isAnimatedStyle(settings.animatedStyle) ? settings.animatedStyle : DEFAULT_STYLE;
  return { ...settings, animatedPreset: WALLPAPER_DEFAULT_PRESETS[style], timeOfDay: true };
}

/** Why a wallpaper sent to PUT /api/v1/settings/background is refused, or null when it can be saved. */
export function backgroundSaveProblem(body: unknown): string | null {
  if (!body || typeof body !== "object") return "Send the wallpaper as a JSON object";
  const { type, settings } = body as { type?: unknown; settings?: unknown };
  if (!isBackgroundType(type)) return `Unknown wallpaper type; use ${BACKGROUND_TYPES.join(", ")}`;
  if (settings !== undefined && (settings === null || typeof settings !== "object" || Array.isArray(settings))) {
    return "Wallpaper settings must be an object";
  }
  if (JSON.stringify(settings ?? {}).length > 8192) return "Wallpaper settings are too large";
  return null;
}

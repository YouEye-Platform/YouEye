"use client";

/**
 * A live wallpaper in React: the home's own and every gallery tile. It works out the colours (a preset
 * in the light or dark theme, or the time of day, which also Weather uses) and the weather, and hands
 * them to the frame governor, which does the drawing.
 */

import { useEffect, useRef, useState } from "react";
import { ANIMATED_BACKGROUNDS } from "./index";
import { COLOR_PRESETS, DEFAULT_CUSTOMIZATION } from "./shared";
import { TIME_PRESET, WEATHER_STYLE, type AnimatedStyle, type WallpaperCustomization, type WallpaperPreset } from "./background-config";
import { mountWallpaper, type WallpaperController, type WallpaperSpec } from "./governor";
import { hourOf, sensibleSun, timeOfDay } from "./time-of-day";
import { useHomeWeather } from "./use-home-weather";
import { wallpaperWeather } from "./weather";

export interface LiveWallpaperProps {
  style: AnimatedStyle;
  preset: WallpaperPreset;
  customization?: WallpaperCustomization;
  isDark: boolean;
  /** One still frame (reduced motion, or the wallpaper's own Turn off animation). */
  still?: boolean;
  /** A gallery tile: 20 frames a second while on screen, no pointer. */
  preview?: boolean;
  className?: string;
}

/** The colours a wallpaper draws with at `now`. */
export function wallpaperColours(
  style: AnimatedStyle,
  preset: WallpaperPreset,
  isDark: boolean,
  now: number,
  sun: { rise: number; set: number },
): { colors: readonly string[]; bg: string } {
  if (preset === TIME_PRESET || style === WEATHER_STYLE) return timeOfDay(hourOf(new Date(now)), sun.rise, sun.set);
  const p = COLOR_PRESETS[preset] ?? COLOR_PRESETS.sunset;
  return { colors: p.colors, bg: isDark ? p.backgroundDark : p.background };
}

export function LiveWallpaper({ style, preset, customization, isDark, still = false, preview = false, className }: LiveWallpaperProps) {
  const ref = useRef<HTMLDivElement>(null);
  const controller = useRef<WallpaperController | null>(null);
  const followsClock = preset === TIME_PRESET || style === WEATHER_STYLE;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!followsClock) return;
    const id = setInterval(() => setNow(Date.now()), 60_000); // recolour once a minute
    return () => clearInterval(id);
  }, [followsClock]);

  const weatherState = useHomeWeather(followsClock);
  const weather = wallpaperWeather(weatherState, now);
  const sun = sensibleSun(weather.sun?.rise, weather.sun?.set);
  const { colors, bg } = wallpaperColours(style, preset, isDark, now, sun);
  const c: WallpaperCustomization = customization ?? DEFAULT_CUSTOMIZATION;
  const entry = ANIMATED_BACKGROUNDS[style] ?? ANIMATED_BACKGROUNDS["smooth-wavy"];

  const spec: WallpaperSpec = {
    painter: entry.painter,
    colors,
    bg,
    customization: { ...DEFAULT_CUSTOMIZATION, ...c },
    reactsToPointer: c.reactsToPointer !== false,
    weather: weather.kind,
    hour: hourOf(new Date(now)),
    sun,
    still,
  };
  // The governor takes a new spec only when something in it changed (colours and settings by value).
  const specRef = useRef(spec);
  useEffect(() => {
    specRef.current = spec;
  });
  const colorsKey = colors.join();
  const customKey = JSON.stringify(c);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    controller.current = mountWallpaper(el, specRef.current, { preview });
    return () => {
      controller.current?.destroy();
      controller.current = null;
    };
  }, [preview]);

  useEffect(() => {
    controller.current?.update(specRef.current);
  }, [entry.painter, colorsKey, bg, customKey, weather.kind, now, sun.rise, sun.set, still]);

  return (
    <div
      ref={ref}
      className={className ?? "absolute inset-0 overflow-hidden"}
      style={{ backgroundColor: bg }}
      aria-hidden="true"
      data-wallpaper={style}
    />
  );
}

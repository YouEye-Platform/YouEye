/**
 * The live wallpapers. Each is a painter (painter.ts) run by the frame governor (governor.ts); names
 * and descriptions are in the messages under `wallpapers.<id>`. To add one: write its painter, add its
 * id to background-config.ts, register it here, and give it a name and a description in every language.
 */

import { CLASSIC_PAINTERS } from "./painters-classic";
import { NEW_PAINTERS } from "./painters-new";
import { weatherPainter } from "./painter-weather";
import type { PainterFactory } from "./painter";
import { WALLPAPER_DEFAULT_PRESETS, type AnimatedStyle } from "./background-config";
import type { ColorPreset } from "./shared";

export * from "./shared";

export type WallpaperGroup = "new" | "classic" | "weather";

export interface LiveWallpaper {
  id: AnimatedStyle;
  painter: PainterFactory;
  group: WallpaperGroup;
  /** The colours a tile shows when the wallpaper is not the one in use. */
  defaultPreset: ColorPreset;
}

export const ANIMATED_BACKGROUNDS: Record<AnimatedStyle, LiveWallpaper> = {
  ...(Object.fromEntries(
    (Object.keys(NEW_PAINTERS) as (keyof typeof NEW_PAINTERS)[]).map((id) => [
      id,
      { id, painter: NEW_PAINTERS[id], group: "new", defaultPreset: WALLPAPER_DEFAULT_PRESETS[id] },
    ]),
  ) as Record<keyof typeof NEW_PAINTERS, LiveWallpaper>),
  ...(Object.fromEntries(
    (Object.keys(CLASSIC_PAINTERS) as (keyof typeof CLASSIC_PAINTERS)[]).map((id) => [
      id,
      { id, painter: CLASSIC_PAINTERS[id], group: "classic", defaultPreset: WALLPAPER_DEFAULT_PRESETS[id] },
    ]),
  ) as Record<keyof typeof CLASSIC_PAINTERS, LiveWallpaper>),
  weather: { id: "weather", painter: weatherPainter, group: "weather", defaultPreset: WALLPAPER_DEFAULT_PRESETS.weather },
};

export type AnimatedBackgroundStyle = AnimatedStyle;

"use client";

/**
 * The home's wallpaper as plain CSS, for small places that show how something looks on it (the widget gallery's
 * tiles): a colour, a gradient or a photo with the home's own CSS, a live wallpaper as one still picture copied from
 * the home's canvas, so nothing more is animated.
 */

import { useEffect, useState, type CSSProperties, type RefObject } from "react";
import { normalizeBackground, safeImageUrl, safeSolidColor, type BackgroundConfig } from "./background-config";

/** A plain or photo wallpaper's CSS (the home draws it with this too); null for a live one, or a photo that is gone. */
export function wallpaperStyle(config: BackgroundConfig, isDark: boolean): CSSProperties | null {
  if (config.type === "solid") {
    const color = safeSolidColor(config.settings.solidColor) ?? (isDark ? "#111827" : "#f9fafb");
    // Gradient CSS strings (e.g. "linear-gradient(...)") are saved as solid backgrounds too.
    return color.startsWith("linear-gradient") || color.startsWith("radial-gradient") ? { background: color } : { backgroundColor: color };
  }
  if (config.type === "image") {
    const url = safeImageUrl(config.settings.imageUrl);
    return url ? { backgroundImage: `url("${url}")`, backgroundSize: "cover", backgroundPosition: "center" } : null;
  }
  return null;
}

/** The copy's longer side at most (px): the tiles are small. */
const COPY_SIDE = 900;

/** The live wallpaper drawn in `home` now, as one picture on its own background colour; the colour alone if it can't be read. */
export function copyLiveWallpaper(home: HTMLElement | null): CSSProperties | null {
  // While one fades into another the last is the new one.
  const wallpaper = [...(home?.querySelectorAll<HTMLElement>("[data-wallpaper]") ?? [])].at(-1);
  if (!wallpaper) return null;
  const ground: CSSProperties = { backgroundColor: getComputedStyle(wallpaper).backgroundColor };
  try {
    const canvas = wallpaper.querySelector("canvas");
    if (!canvas || !canvas.width || !canvas.height) return ground;
    const scale = Math.min(1, COPY_SIDE / Math.max(canvas.width, canvas.height));
    const copy = document.createElement("canvas");
    copy.width = Math.max(1, Math.round(canvas.width * scale));
    copy.height = Math.max(1, Math.round(canvas.height * scale));
    const ctx = copy.getContext("2d");
    if (!ctx) return ground;
    ctx.fillStyle = String(ground.backgroundColor);
    ctx.fillRect(0, 0, copy.width, copy.height);
    ctx.drawImage(canvas, 0, 0, copy.width, copy.height);
    return { ...ground, backgroundImage: `url("${copy.toDataURL("image/jpeg", 0.85)}")`, backgroundSize: "cover", backgroundPosition: "center" };
  } catch {
    return ground;
  }
}

/** The wallpaper of the home in `homeRef` as CSS; a live one is copied when this mounts and when light or dark changes. */
export function useWallpaperGround(wallpaper: BackgroundConfig, isDark: boolean, homeRef?: RefObject<HTMLElement | null>): CSSProperties {
  const config = normalizeBackground(wallpaper);
  const live = config.type === "animated";
  const [copy, setCopy] = useState<CSSProperties | null>(null);
  useEffect(() => {
    if (!live) return;
    // The home repaints in its new colours on the next frame.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => setCopy(copyLiveWallpaper(homeRef?.current ?? null)));
    });
    return () => cancelAnimationFrame(frame);
  }, [live, isDark, homeRef]);
  return (live ? copy : wallpaperStyle(config, isDark)) ?? {};
}

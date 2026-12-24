import type { CSSProperties } from "react";
import "./title-ink.css";

/** The page's own background, light and dark (`--background` in both apps). */
const GROUND = { light: [255, 255, 255], dark: [17, 23, 27] } as const;
/** WCAG's least contrast for large text. */
const READABLE = 3;

type Rgb = readonly [number, number, number];
interface TitlePaint {
  color: string;
  /** The outline, painted over the letters ("2px #ffffff"); an outlined title has no other colour. */
  textStroke?: string;
  gradient?: { enabled: boolean; from: string; to: string; direction: string } | null;
}

/** #rgb, #rgba, #rrggbb, #rrggbbaa, rgb(), rgba() and transparent; null for anything else. */
function parse(colour: string): { rgb: Rgb; alpha: number } | null {
  const value = colour.trim();
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(value)?.[1];
  if (hex) {
    const long = hex.length < 6 ? [...hex].map((digit) => digit + digit).join("") : hex;
    const at = (index: number) => Number.parseInt(long.slice(index, index + 2), 16);
    return { rgb: [at(0), at(2), at(4)], alpha: long.length === 8 ? at(6) / 255 : 1 };
  }
  if (value === "transparent") return { rgb: [0, 0, 0], alpha: 0 };
  const parts = /^rgba?\(\s*(\d{1,3})\s*[, ]\s*(\d{1,3})\s*[, ]\s*(\d{1,3})\s*(?:[,/]\s*(\d*\.?\d+)(%?)\s*)?\)$/i.exec(value);
  if (!parts) return null;
  const alpha = parts[4] === undefined ? 1 : Number(parts[4]) / (parts[5] ? 100 : 1);
  return { rgb: [Number(parts[1]), Number(parts[2]), Number(parts[3])], alpha: Math.min(1, alpha) };
}

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((channel) => {
    const c = Math.min(255, channel) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Whether `colour` can be read on the page's background; a colour this can't read is left as it is. */
function readable(colour: string, ground: Rgb): boolean {
  const parsed = parse(colour);
  if (!parsed) return true;
  const { rgb, alpha } = parsed;
  const seen = rgb.map((channel, i) => channel * alpha + ground[i] * (1 - alpha)) as unknown as Rgb;
  const [high, low] = [luminance(seen), luminance(ground)].sort((a, b) => b - a);
  return (high + 0.05) / (low + 0.05) >= READABLE;
}

/**
 * How a title that sits straight on the page's background is painted, when its own colour can't be read there in light
 * or in dark: in the header's text colour on that side, in its own on the other. A gradient counts as readable when
 * one of its ends is. An outline takes the text colour with the letters. Null when it can be read on both, so it keeps its own style. The stylesheet follows the
 * appearance switch (`.dark`), so the server's first paint is right too. Studio titles bring their own two artworks.
 */
export function pageTitleInk(paint: TitlePaint): { className: string; style: CSSProperties } | null {
  const gradient = paint.gradient?.enabled ? paint.gradient : null;
  const [, width, outline] = /^(\S+)\s+(\S.*)$/.exec(paint.textStroke?.trim() ?? "") ?? [];
  const reads = (ground: Rgb) => (gradient ? [gradient.from, gradient.to] : [paint.color === "transparent" && outline ? outline : paint.color]).some((c) => readable(c, ground));
  const own = { ink: gradient ? "transparent" : paint.color,
    image: gradient ? `linear-gradient(${gradient.direction}, ${gradient.from}, ${gradient.to})` : "none" };
  const page = { ink: "var(--foreground)", image: "none" };
  const [light, dark] = [reads(GROUND.light), reads(GROUND.dark)];
  if (light && dark) return null;
  return {
    className: "ye-title-ink",
    style: {
      "--ye-title-light": (light ? own : page).ink, "--ye-title-light-image": (light ? own : page).image,
      "--ye-title-dark": (dark ? own : page).ink, "--ye-title-dark-image": (dark ? own : page).image,
      // The outline's colour follows the letters'; `--ye-title-outline` is the one for the appearance now.
      ...(outline ? {
        "--ye-title-light-outline": light ? outline : page.ink, "--ye-title-dark-outline": dark ? outline : page.ink,
        WebkitTextStroke: `${width} var(--ye-title-outline)`,
      } : {}),
    } as CSSProperties,
  };
}

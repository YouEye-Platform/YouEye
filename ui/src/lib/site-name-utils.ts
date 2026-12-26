/**
 * Shared site-name utilities — server-safe (no "use client").
 *
 * Both the client SiteName component and the server-side header config
 * API import from here so the logic is shared without crossing the
 * Next.js client/server boundary.
 */

import { FONT_CSS_MAP } from "@youeye/branding/title-fonts";
import type { SiteNameStyle } from "@/lib/db/queries/branding";

/** Font family → local CSS file mapping */
export { FONT_CSS_MAP };

/**
 * Convert a SiteNameStyle to a plain CSS properties object + font URL.
 * Used by the header config API to pre-compute CSS for native apps.
 */
export function siteNameStyleToCSS(s: SiteNameStyle): {
  css: Record<string, string | number | undefined>;
  fontUrl: string | null;
} {
  const css: Record<string, string | number | undefined> = {
    fontFamily: `"${s.fontFamily}", sans-serif`,
    fontSize: s.fontSize,
    fontWeight: s.fontWeight,
    letterSpacing: s.letterSpacing,
    textTransform: s.textTransform as string,
    textShadow: s.textShadow !== "none" ? s.textShadow : undefined,
    WebkitTextStroke: s.textStroke || undefined,
    transform: s.transform || undefined,
    display: s.transform ? "inline-block" : undefined,
  };

  if (s.gradient?.enabled) {
    css.color = "transparent";
    css.backgroundImage = `linear-gradient(${s.gradient.direction}, ${s.gradient.from}, ${s.gradient.to})`;
    css.WebkitBackgroundClip = "text";
    css.WebkitTextFillColor = "transparent";
    css.backgroundClip = "text";
  } else {
    css.color = s.color;
  }

  const fontUrl = FONT_CSS_MAP[s.fontFamily] ?? null;

  return { css, fontUrl };
}

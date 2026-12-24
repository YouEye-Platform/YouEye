"use client";

import { Brand } from "@youeye/branding/brand";
import { pageTitleInk } from "@youeye/branding/title-ink";
import { useEffect } from "react";
import { CHARACTER_SHAPE_PRESETS, type SiteNameStyle } from "@/lib/wordart-presets";

const FONT_CSS_MAP: Record<string, string> = {
  Montserrat: "/fonts/montserrat.css",
  "Playfair Display": "/fonts/playfair-display.css",
  Inter: "/fonts/inter.css",
  Poppins: "/fonts/poppins.css",
  "Space Grotesk": "/fonts/space-grotesk.css",
  "JetBrains Mono": "/fonts/jetbrains-mono.css",
  Raleway: "/fonts/raleway.css",
  Caveat: "/fonts/caveat.css",
  Outfit: "/fonts/outfit.css",
  "Plus Jakarta Sans": "/fonts/plus-jakarta-sans.css",
  Lobster: "/fonts/lobster.css",
  "Permanent Marker": "/fonts/permanent-marker.css",
  Orbitron: "/fonts/orbitron.css",
  "Abril Fatface": "/fonts/abril-fatface.css",
  Pacifico: "/fonts/pacifico.css",
  Bungee: "/fonts/bungee.css",
  "Russo One": "/fonts/russo-one.css",
  Fredoka: "/fonts/fredoka.css",
  Satisfy: "/fonts/satisfy.css",
  Righteous: "/fonts/righteous.css",
  Bangers: "/fonts/bangers.css",
  "Bebas Neue": "/fonts/bebas-neue.css",
  "Dancing Script": "/fonts/dancing-script.css",
  Comfortaa: "/fonts/comfortaa.css",
  Oswald: "/fonts/oswald.css",
  "Titan One": "/fonts/titan-one.css",
  "Black Ops One": "/fonts/black-ops-one.css",
  Creepster: "/fonts/creepster.css",
  Monoton: "/fonts/monoton.css",
  "Press Start 2P": "/fonts/press-start-2p.css",
  Audiowide: "/fonts/audiowide.css",
  Cinzel: "/fonts/cinzel.css",
  "Great Vibes": "/fonts/great-vibes.css",
  Quicksand: "/fonts/quicksand.css",
  "Archivo Black": "/fonts/archivo-black.css",
};

const DEFAULT_STYLE: SiteNameStyle = {
  fontFamily: "Inter",
  fontSize: "1.5rem",
  fontWeight: 700,
  letterSpacing: "0.02em",
  color: "#111827",
  gradient: null,
  textShadow: "none",
  textTransform: "none",
};

interface SiteNameProps {
  name: string;
  style: SiteNameStyle | null;
  className?: string;
  as?: "h1" | "span" | "div";
  /** The title sits straight on the page's background: a colour that can't be read there gives way to the text colour. */
  onPage?: boolean;
}

export function SiteName({ name, style, className, as: Tag = "span", onPage = false }: SiteNameProps) {
  const s = style ?? DEFAULT_STYLE;

  useEffect(() => {
    const cssPath = FONT_CSS_MAP[s.fontFamily];
    if (!cssPath) return;
    const id = `gf-${s.fontFamily.replace(/\s+/g, "-")}`;
    if (document.getElementById(id)) return;
    const link = document.createElement("link");
    link.id = id;
    link.rel = "stylesheet";
    link.href = cssPath;
    document.head.appendChild(link);
  }, [s.fontFamily]);

  const cssProps: React.CSSProperties = {
    fontFamily: `"${s.fontFamily}", sans-serif`,
    fontSize: s.fontSize,
    fontWeight: s.fontWeight,
    letterSpacing: s.letterSpacing,
    textTransform: s.textTransform as React.CSSProperties["textTransform"],
    textShadow: s.textShadow !== "none" ? s.textShadow : undefined,
    WebkitTextStroke: s.textStroke || "unset",
    transform: s.transform || undefined,
    display: s.transform ? "inline-block" : undefined,
    backfaceVisibility: "hidden",
  };

  const ink = onPage && !s.mytitle ? pageTitleInk(s) : null;
  const classes = [className, ink?.className].filter(Boolean).join(" ") || undefined;

  if (ink) {
    Object.assign(cssProps, ink.style);
  } else if (s.gradient?.enabled) {
    cssProps.color = "transparent";
    cssProps.backgroundImage = `linear-gradient(${s.gradient.direction}, ${s.gradient.from}, ${s.gradient.to})`;
    cssProps.WebkitBackgroundClip = "text";
    cssProps.WebkitTextFillColor = "transparent";
    cssProps.backgroundClip = "text";
  } else {
    cssProps.color = s.color;
    cssProps.backgroundImage = "none";
    cssProps.WebkitBackgroundClip = "initial";
    cssProps.WebkitTextFillColor = s.color;
    cssProps.backgroundClip = "initial";
  }

  const charShape = s.charShapeId
    ? CHARACTER_SHAPE_PRESETS.find((preset) => preset.id === s.charShapeId) ?? null
    : null;

  if (s.mytitle) return <Tag className={className}><Brand design={s.mytitle} name={name} /></Tag>;

  if (charShape) {
    const intensity = s.charShapeIntensity ?? 1;
    return (
      <Tag className={classes} style={{ ...cssProps, display: "inline-flex", alignItems: "baseline" }}>
        {name.split("").map((ch, i) => (
          <span
            key={`${ch}-${i}`}
            style={{ display: "inline-block", transform: charShape.charTransform(i, name.length, intensity) }}
          >
            {ch === " " ? "\u00A0" : ch}
          </span>
        ))}
      </Tag>
    );
  }

  return (
    <Tag className={classes} style={cssProps}>
      {name}
    </Tag>
  );
}

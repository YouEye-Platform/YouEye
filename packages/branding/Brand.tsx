"use client";

import { useMemo } from "react";
import { designSchema, type Theme } from "./lib/design";
import { drawnFor, type DrawnTitle } from "./lib/drawn-title";
import { Artwork } from "./components";
import "./brand.css";

/**
 * Validate persisted input before it can reach the SVG renderer. `drawn` are titles the server drew: the one that is of
 * this name and design is there from the first paint; without one the title is an empty space of its height until its
 * font has loaded, never plain text.
 */
export function Brand({ design, name, view = "title", className = "", drawn }: {
  design: unknown; name?: string; view?: "title" | "icon" | "logo"; className?: string;
  drawn?: readonly (DrawnTitle | null | undefined)[];
}) {
  const parsed = useMemo(() => designSchema.safeParse(design), [design]);
  const ready = view === "title" && parsed.success ? drawnFor(name || parsed.data.name, design, drawn) : null;
  if (!parsed.success) return name ? <span className={className}>{name}</span> : null;
  const d = name ? { ...parsed.data, name } : parsed.data;
  return (
    <span className={`mytitle-brand mytitle-brand-${view} ${className}`} role="img" aria-label={name || d.name}>
      {(["light", "dark"] as Theme[]).map((theme) => (
        <span key={theme} className={`mytitle-${theme}`} aria-hidden="true">
          <Artwork design={d} theme={theme} view={view} compact={view === "title"} drawn={ready?.[theme]} />
        </span>
      ))}
    </span>
  );
}

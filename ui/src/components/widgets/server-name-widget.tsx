/**
 * Server Name Widget: the household's title in the middle of the homepage.
 *
 * How large it is comes from title-size.ts: about the same footprint whatever the name's
 * length, times the size the person gave it (`titleScale`) on a computer; as large as its
 * tile takes on a phone's Medium tile. On the desktop grid the widget's box hugs the title,
 * so Edit home resizes it by its corners, in proportion.
 */

"use client";

import { useEffect, useLayoutEffect, useState, useRef, useCallback, type CSSProperties } from "react";
import { SiteName } from "@/components/layout/site-name";
import type { SiteNameStyle } from "@/lib/db/queries/branding";
import type { DrawnTitle } from "@youeye/branding/drawn-title";
import { useHomeTitle } from "./home-title";
import { subscribeAppearanceChanges } from "@youeye/branding/appearance-events";
import { fontReady } from "./font-ready";
import { addTitleFontSheet } from "@/lib/title-font-sheet";
import { ownSize } from "./own-size";
import { TITLE_ROOM, TITLE_WINDOW_MARGIN, phoneTitleSize, titleScale, titleSize, usualTitleSize } from "./title-size";
import type { WidgetComponentProps } from "./index";

const DEFAULT_WIDGET_STYLE: SiteNameStyle = {
  fontFamily: "Inter",
  fontSize: "48px",
  fontWeight: 700,
  letterSpacing: "0.02em",
  color: "#ffffff",
  gradient: null,
  textShadow: "none",
  textTransform: "none",
};

/** The font size, in pixels, a plain name is first measured at. */
const MEASURE_AT = 100;

export function ServerNameWidget({ settings, onAutoSize, homeSize }: WidgetComponentProps) {
  const scale = titleScale(settings);
  const homeHeight = homeSize?.height;
  const initial = useHomeTitle();
  const [siteName, setSiteName] = useState<string>(initial?.site_name ?? "");
  const [titleStyle, setTitleStyle] = useState<SiteNameStyle | null>(initial?.site_name_style ?? null);
  const [drawn, setDrawn] = useState<DrawnTitle | null>(null);
  const [loaded, setLoaded] = useState(!!initial);
  // Unseen until it has its size, so it never shows at another one first.
  const [fitted, setFitted] = useState(false);
  const [fitSize, setFitSize] = useState(48);
  const [artBox, setArtBox] = useState<{ w: number; h: number } | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const onAutoSizeRef = useRef(onAutoSize);
  onAutoSizeRef.current = onAutoSize;

  useEffect(() => {
    let active = true;
    let request = 0;
    async function refresh() {
      const current = ++request;
      try {
        const res = await fetch("/api/v1/header/config", { cache: "no-store" });
        if (!res.ok) return;
        const { branding } = await res.json();
        if (active && current === request) {
          setSiteName(branding.site_name);
          setTitleStyle(branding.site_name_style);
          setDrawn(branding.site_name_drawn ?? null);
          setLoaded(true);
        }
      } catch { /* A failed refresh must not replace a confirmed title. */ }
    }
    void refresh();
    const unsubscribe = subscribeAppearanceChanges(() => { void refresh(); });
    return () => { active = false; unsubscribe(); };
  }, []);

  const baseStyle = titleStyle ?? DEFAULT_WIDGET_STYLE;

  // Give the title its size and report the box it needs.
  const fitRef = useRef(() => {});
  const fitText = useCallback(() => {
    const container = containerRef.current;
    if (!container || !loaded || !siteName) return;
    /** The size of a title drawn `ratio` times wider than high; on the grid its box follows it, so the window caps it. */
    const sizeFor = (ratio: number, settled = true) => {
      const report = onAutoSizeRef.current;
      if (!report) {
        const tile = { width: container.clientWidth, height: container.clientHeight };
        return tile.width > 0 ? phoneTitleSize(ratio, tile, window.innerWidth) : null;
      }
      const available = window.innerWidth - TITLE_WINDOW_MARGIN;
      if (available <= 0) return null;
      const usual = usualTitleSize(ratio, available, window.innerWidth);
      const size = titleSize(usual, scale, available, homeHeight || window.innerHeight);
      if (settled) report({ width: Math.ceil(size.width) + TITLE_ROOM, height: Math.ceil(size.height) + TITLE_ROOM, usual });
      return size;
    };

    if (baseStyle.mytitle) {
      const svg = [...container.querySelectorAll("svg")].find((el) => el.getBoundingClientRect().width > 0) ?? container.querySelector("svg");
      const vb = svg?.viewBox?.baseVal;
      if (!vb || vb.width <= 0 || vb.height <= 0) {
        // A design this version can't read shows as the plain name (Brand), so nothing is left to wait for.
        if (!container.querySelector(".mytitle-brand")) setFitted(true);
        return;
      }
      const size = sizeFor(vb.width / vb.height);
      if (!size) return;
      const box = { w: size.width, h: size.height };
      setFitted(true);
      setArtBox((prev) => (prev && Math.abs(prev.w - box.w) < 0.5 && Math.abs(prev.h - box.h) < 0.5 ? prev : box));
      return;
    }

    const h1 = container.querySelector("h1");
    if (!h1) return;
    // Letters change their proportions a little with their size. So it is always measured from the same one, then once at
    // the size that gives: the same name gets the same size whatever size it had before.
    const shown = h1.style.fontSize;
    addTitleFontSheet(baseStyle.fontFamily);
    const ready = fontReady(h1, () => fitRef.current());
    let newSize = MEASURE_AT;
    for (const last of [false, true]) {
      h1.style.fontSize = `${newSize}px`;
      const own = ownSize(h1);
      const size = own.width > 0 && own.height > 0 ? sizeFor(own.width / own.height, last && ready) : null;
      if (!size) { h1.style.fontSize = shown; return; }
      newSize = Math.max(12, Math.min(newSize * (size.height / own.height), 500));
    }
    h1.style.fontSize = shown;
    setFitted(true);
    setFitSize(newSize);
  }, [loaded, siteName, baseStyle.mytitle, baseStyle.fontFamily, scale, homeHeight]);

  useLayoutEffect(() => { fitRef.current = fitText; }, [fitText]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container || !loaded || !siteName) return;

    const observer = new ResizeObserver(fitText);
    observer.observe(container);
    // A designed title is drawn once its font is there, and again when the design changes: with another shape, in the
    // size it already has, so only the drawing itself tells.
    const drawing = new MutationObserver(fitText);
    if (baseStyle.mytitle) drawing.observe(container, { subtree: true, childList: true, attributes: true, attributeFilter: ["viewBox"] });
    window.addEventListener("resize", fitText); // the footprint follows the window, not only the widget
    document.fonts.ready.then(fitText); // a web font changes the text's proportions once it loads
    fitText();

    return () => { observer.disconnect(); drawing.disconnect(); window.removeEventListener("resize", fitText); };
  }, [fitText, baseStyle.mytitle, loaded, siteName]);

  const displayStyle: SiteNameStyle = {
    ...baseStyle,
    fontSize: `${fitSize}px`,
  };

  if (!loaded || !siteName) return null;

  return (
    <div
      ref={containerRef}
      className={`flex h-full w-full items-center justify-center overflow-visible${fitted ? "" : " invisible"}`}
      style={artBox ? ({ "--home-title-w": `${artBox.w}px`, "--home-title-h": `${artBox.h}px` } as CSSProperties) : undefined}
    >
      <SiteName
        name={siteName}
        style={displayStyle}
        drawn={[drawn, initial?.site_name_drawn]}
        as="h1"
        className={baseStyle.mytitle ? "title-studio-widget leading-none" : "whitespace-nowrap leading-none"}
      />
    </div>
  );
}

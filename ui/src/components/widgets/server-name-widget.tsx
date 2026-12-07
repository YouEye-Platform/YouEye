/**
 * Server Name Widget: the household's title in the middle of the homepage.
 *
 * The title keeps about the same footprint whatever the name's length (roughly
 * 270 × 90 px on a desktop, in proportion on a phone): a short name grows to the
 * height limit, a long one gets wider and lower so its area stays alike. Only the
 * window (or the phone's column) can make it smaller. On the desktop grid the
 * widget's box hugs the title (fixedSize), so Edit home moves it but doesn't resize it.
 */

"use client";

import { useEffect, useState, useRef, useCallback, type CSSProperties } from "react";
import { SiteName } from "@/components/layout/site-name";
import type { SiteNameStyle } from "@/lib/db/queries/branding";
import { subscribeAppearanceChanges } from "@youeye/branding/appearance-events";

interface ServerNameWidgetProps {
  settings?: Record<string, unknown>;
  onAutoSize?: (size: { height: number; width?: number }) => void;
}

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

/** About the footprint of a big search-page logo (≈ 272 × 92 px): sqrt(area) and the height limit, in px. */
const TITLE_SIDE = 158;
const TITLE_MAX_HEIGHT = 92;

/**
 * The title's box for a name drawn `ratio` times wider than high: the same area for every name, at most
 * TITLE_MAX_HEIGHT high and never wider than its widget. Phones get the same shape a little smaller.
 */
function titleBox(ratio: number, containerWidth: number) {
  const scale = Math.min(1, Math.max(0.6, window.innerWidth / 900));
  let h = Math.min(TITLE_MAX_HEIGHT * scale, (TITLE_SIDE * scale) / Math.sqrt(ratio));
  if (h * ratio > containerWidth) h = containerWidth / ratio;
  return { w: h * ratio, h };
}

export function ServerNameWidget({ settings, onAutoSize }: ServerNameWidgetProps) {
  const [siteName, setSiteName] = useState<string>("");
  const [titleStyle, setTitleStyle] = useState<SiteNameStyle | null>(null);
  const [loaded, setLoaded] = useState(false);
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
          setLoaded(true);
        }
      } catch { /* A failed refresh must not replace a confirmed title. */ }
    }
    void refresh();
    const unsubscribe = subscribeAppearanceChanges(() => { void refresh(); });
    return () => { active = false; unsubscribe(); };
  }, []);

  const baseStyle = titleStyle ?? DEFAULT_WIDGET_STYLE;

  // Size the title to its footprint (titleBox) and report its height.
  const fitText = useCallback(() => {
    const container = containerRef.current;
    if (!container || !loaded || !siteName) return;
    // On the grid the box follows the title, so the window caps it; in the phone's column, the column does.
    const cw = onAutoSizeRef.current ? window.innerWidth - 32 : container.clientWidth;
    if (cw <= 0) return;
    const report = (box: { w: number; h: number }) => onAutoSizeRef.current?.({ width: Math.ceil(box.w) + 8, height: Math.ceil(box.h) + 8 });

    if (baseStyle.mytitle) {
      const svg = [...container.querySelectorAll("svg")].find((el) => el.getBoundingClientRect().width > 0) ?? container.querySelector("svg");
      const vb = svg?.viewBox?.baseVal;
      if (!vb || vb.width <= 0 || vb.height <= 0) return;
      const box = titleBox(vb.width / vb.height, cw);
      setArtBox((prev) => (prev && Math.abs(prev.w - box.w) < 0.5 && Math.abs(prev.h - box.h) < 0.5 ? prev : box));
      report(box);
      return;
    }

    const h1 = container.querySelector("h1");
    if (!h1) return;
    const currentSize = parseFloat(getComputedStyle(h1).fontSize);
    const rect = h1.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 || currentSize <= 0) return;
    const box = titleBox(rect.width / rect.height, cw);
    const newSize = Math.max(12, Math.min(currentSize * (box.h / rect.height), 500));
    setFitSize((prev) => (Math.abs(prev - newSize) < 0.5 ? prev : newSize));
    report(box);
  }, [loaded, siteName, baseStyle.mytitle]);

  // Observe container for resize (user drags width)
  useEffect(() => {
    const container = containerRef.current;
    if (!container || !loaded || !siteName) return;

    const observer = new ResizeObserver(fitText);
    observer.observe(container);
    window.addEventListener("resize", fitText); // the footprint follows the window, not only the widget
    document.fonts.ready.then(fitText); // a web font changes the text's proportions once it loads
    fitText();

    return () => { observer.disconnect(); window.removeEventListener("resize", fitText); };
  }, [fitText]);

  const displayStyle: SiteNameStyle = {
    ...baseStyle,
    fontSize: `${fitSize}px`,
  };

  if (!loaded || !siteName) return null;

  return (
    <div
      ref={containerRef}
      className="flex h-full w-full items-center justify-center overflow-visible"
      style={artBox ? ({ "--home-title-w": `${artBox.w}px`, "--home-title-h": `${artBox.h}px` } as CSSProperties) : undefined}
    >
      <SiteName
        name={siteName}
        style={displayStyle}
        as="h1"
        className={baseStyle.mytitle ? "title-studio-widget leading-none" : "whitespace-nowrap leading-none"}
      />
    </div>
  );
}

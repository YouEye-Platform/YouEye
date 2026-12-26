/**
 * Clock Widget
 *
 * Displays the current time and date with selectable visual themes.
 * Text is fit-to-width: it always fills the container, and height
 * auto-adjusts. Resize the widget wider -> text gets bigger.
 * Minimal padding for a tight, clean appearance.
 *
 * Supports animated themes (glitch, neon-pulse, shimmer, bounce, float).
 */

"use client";

import { useEffect, useLayoutEffect, useState, useRef, useCallback, type CSSProperties } from "react";
import { getClockPreset, type ClockTheme } from "@/lib/clock-presets";
import { useLocale } from "next-intl";
import { fontReady } from "./font-ready";
import { ownSize } from "./own-size";

interface ClockWidgetProps {
  settings?: {
    showSeconds?: boolean;
    format24h?: boolean;
    clockTheme?: string;
  };
  onAutoSize?: (size: { height: number }) => void;
}

/** CSS keyframes for animated clock themes — injected once into <head> */
const CLOCK_KEYFRAMES = `
@keyframes clock-glitch {
  0%, 100% { transform: translate(0); text-shadow: inherit; }
  20% { transform: translate(-2px, 1px); }
  40% { transform: translate(2px, -1px); filter: hue-rotate(90deg); }
  60% { transform: translate(-1px, -1px); }
  80% { transform: translate(1px, 2px); filter: hue-rotate(0deg); }
}
@keyframes clock-neon-pulse {
  0%, 100% { opacity: 1; filter: brightness(1); }
  50% { opacity: 0.85; filter: brightness(1.3); }
}
@keyframes clock-shimmer {
  0% { background-position: -200% center; }
  100% { background-position: 200% center; }
}
@keyframes clock-bounce {
  0%, 100% { transform: translateY(0); }
  50% { transform: translateY(-4px); }
}
@keyframes clock-float {
  0%, 100% { transform: translateY(0) rotate(0deg); }
  25% { transform: translateY(-3px) rotate(0.5deg); }
  75% { transform: translateY(3px) rotate(-0.5deg); }
}
`;

let keyframesInjected = false;
function ensureKeyframes() {
  if (keyframesInjected || typeof document === "undefined") return;
  const style = document.createElement("style");
  style.textContent = CLOCK_KEYFRAMES;
  document.head.appendChild(style);
  keyframesInjected = true;
}

/** Build inline styles from a clock theme preset */
function buildTimeStyle(theme: ClockTheme, fitSize: number): CSSProperties {
  const { time } = theme;
  const style: CSSProperties = {
    fontSize: `${fitSize}px`,
    fontFamily: time.fontFamily,
    fontWeight: time.fontWeight,
    letterSpacing: time.letterSpacing,
    color: time.color,
  };

  if (time.textShadow !== "none") {
    style.textShadow = time.textShadow;
  }

  if (time.gradient) {
    style.backgroundImage = `linear-gradient(${time.gradient.direction}, ${time.gradient.from}, ${time.gradient.to})`;
    style.WebkitBackgroundClip = "text";
    style.WebkitTextFillColor = "transparent";
    style.backgroundClip = "text";
  }

  // Shimmer needs an oversized background for the sliding effect
  if (theme.animation?.includes("clock-shimmer")) {
    style.backgroundSize = "200% auto";
  }

  if (theme.animation) {
    style.animation = theme.animation;
  }

  return style;
}

function buildDateStyle(theme: ClockTheme, dateSize: number): CSSProperties {
  const { date, time } = theme;
  const style: CSSProperties = {
    fontSize: `${dateSize}px`,
    fontFamily: date.fontFamily ?? time.fontFamily,
    fontWeight: date.fontWeight ?? 400,
    letterSpacing: date.letterSpacing ?? "0.05em",
    color: date.color,
    textTransform: (date.textTransform as CSSProperties["textTransform"]) ?? "none",
  };

  if (date.textShadow) {
    style.textShadow = date.textShadow;
  }

  return style;
}

const DEFAULT_THEME_ID = "gradient";

export function ClockWidget({ settings, onAutoSize }: ClockWidgetProps) {
  const locale = useLocale();
  const [now, setNow] = useState<Date>(new Date());
  const containerRef = useRef<HTMLDivElement>(null);
  const timeRef = useRef<HTMLSpanElement>(null);
  const [fitSize, setFitSize] = useState(32);
  const onAutoSizeRef = useRef(onAutoSize);
  onAutoSizeRef.current = onAutoSize;

  useEffect(() => {
    ensureKeyframes();
  }, []);

  useEffect(() => {
    const interval = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(interval);
  }, []);

  const showSeconds = settings?.showSeconds ?? true;
  const format24h = settings?.format24h ?? true;
  const themeId = settings?.clockTheme ?? DEFAULT_THEME_ID;
  const theme = getClockPreset(themeId) ?? getClockPreset(DEFAULT_THEME_ID)!;

  const timeStr = now.toLocaleTimeString(locale, {
    hour: "2-digit",
    minute: "2-digit",
    second: showSeconds ? "2-digit" : undefined,
    hour12: !format24h,
  });

  const dateStr = now.toLocaleDateString(locale, {
    weekday: "long",
    month: "long",
    day: "numeric",
  });

  const fitRef = useRef(() => {});
  /** The time has been fitted in its own font: before that it stands at a size of no meaning, which is never reported. */
  const fitted = useRef(false);

  /** The height the time and the date take, once they stand in their own fonts. */
  const report = useCallback(() => {
    const c = containerRef.current;
    if (!c || !fitted.current || ![...c.children].every((child) => fontReady(child, () => fitRef.current()))) return;
    let totalH = 0;
    for (const child of c.children) totalH += ownSize(child).height;
    // Not drawn yet (no size).
    if (totalH > 0) onAutoSizeRef.current?.({ height: Math.ceil(totalH) + 4 });
  }, []);

  const fitText = useCallback(() => {
    const container = containerRef.current;
    const timeEl = timeRef.current;
    if (!container || !timeEl) return;

    const cw = container.clientWidth;
    if (cw <= 0) return;

    const currentSize = parseFloat(getComputedStyle(timeEl).fontSize);
    const textW = ownSize(timeEl).width;

    if (textW <= 0 || currentSize <= 0) return;

    const newSize = Math.max(10, Math.min(currentSize * (cw / textW) * 0.95, 400));
    fitted.current = fontReady(timeEl, () => fitRef.current());
    // Another size reports once it is drawn (below).
    if (Math.abs(newSize - currentSize) < 0.05) report();
    else setFitSize(newSize);
  }, [report]);
  useLayoutEffect(() => { fitRef.current = fitText; }, [fitText]);

  useLayoutEffect(() => { report(); }, [fitSize, report]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const observer = new ResizeObserver(fitText);
    observer.observe(container);
    fitText();

    return () => observer.disconnect();
  }, [fitText]);

  const dateSize = Math.max(8, fitSize * 0.28);

  return (
    <div ref={containerRef} className="flex h-full w-full flex-col items-center justify-center overflow-hidden">
      <span
        ref={timeRef}
        className="tabular-nums leading-none whitespace-nowrap"
        style={buildTimeStyle(theme, fitSize)}
      >
        {timeStr}
      </span>
      <span
        className="leading-tight whitespace-nowrap"
        style={buildDateStyle(theme, dateSize)}
      >
        {dateStr}
      </span>
    </div>
  );
}

"use client";

/**
 * A widget's body: its background, padding and clipping, and the widget itself. The home, the phone's tiles, the
 * gallery's previews and the widget dragged out of the gallery all draw this one, so a widget looks the same
 * everywhere. It fills the box it is put in.
 */

import type { ReactNode } from "react";
import { WidgetCard } from "./widget-card";
import { widgetBackground } from "./widget-background";
import { getWidgetMeta, type WidgetComponentProps } from "@/components/widgets";
import { cn } from "@/lib/utils";

/** The padding (p-1) and border above and below a widget that fits its own height, in pixels. */
const CARD_ROOM = 10;

interface WidgetBodyProps extends WidgetComponentProps {
  widgetType: string;
  /** Picked up: its card casts a deeper shadow. */
  lifted?: boolean;
  /** Drawn in place of the widget itself (the gallery's app widgets that aren't live). */
  children?: ReactNode;
}

export function WidgetBody({ widgetType, settings, onAutoSize, homeSize, lifted = false, children }: WidgetBodyProps) {
  const meta = getWidgetMeta(widgetType);
  const background = widgetBackground(settings);
  // A widget reports the height of its content: its card's padding and border come on top, else they cut into it.
  // (The home's title brings its own room and is never cut.)
  const fit = onAutoSize && background.kind !== "none" && !meta?.allowOverflow
    ? (size: Parameters<typeof onAutoSize>[0]) => onAutoSize({ ...size, height: size.height + CARD_ROOM })
    : onAutoSize;
  return (
    <div
      data-widget-body
      className={cn(
        "h-full w-full",
        meta?.allowOverflow ? "overflow-visible" : "overflow-hidden",
        background.kind !== "none" && "rounded-xl border border-border/40 backdrop-blur-xl transition-shadow duration-200",
        background.kind !== "none" && (lifted ? "shadow-xl" : "shadow-lg"),
        background.kind === "card" && "bg-card/70",
        // Widgets that fit their own height keep close to their card's edge.
        background.kind !== "none" && (meta?.autoFit ? "p-1" : "p-4"),
      )}
      // container-type: size makes cqw/cqh units work inside widgets.
      style={{ containerType: "size", ...(background.kind === "color" && background.color ? { backgroundColor: background.color } : {}) }}
    >
      {children ?? <WidgetCard widgetType={widgetType} settings={settings} onAutoSize={fit} homeSize={homeSize} />}
    </div>
  );
}

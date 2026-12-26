/**
 * Widget Container — shadcn/ui styled
 *
 * Places a widget's body (widget-body.tsx: its background and the widget itself), and in edit mode adds a
 * drag surface, resize handles (edges + corners) and the widget's controls.
 * Moving and resizing are the desktop home's (desktop-home.tsx): a press on the
 * surface or a handle goes to `onEditPointerDown`, which snaps the widget with
 * smart guides.
 *
 * Auto-fit widgets (autoFit: true in WidgetMeta) have height managed by the
 * widget component itself — only width resize handles are shown in edit mode,
 * and the widget reports its ideal height via onAutoSize. The home's title
 * (resize: "scale") reports width too and is resized by its four corners, in proportion.
 */
"use client";

import { useRef, useCallback, useLayoutEffect } from "react";
import { X, Settings2 } from "lucide-react";
import { WidgetBody } from "./widget-body";
import { fitReported, shownBox, type ReportedSize } from "./widget-auto-size";
import { getWidgetMeta } from "@/components/widgets";
import { titleScale } from "@/components/widgets/title-size";
import { cn } from "@/lib/utils";
import { useTranslations } from "next-intl";
import type { ResizeSide } from "@/lib/hooks/widget-guides.mjs";

/** The handles of a widget whose height is its own (autoFit): only across, from its four corners. */
const ACROSS_HANDLES: Array<{ side: ResizeSide; className: string }> = [
  { side: "e", className: "-top-2 -right-2 cursor-e-resize" },
  { side: "e", className: "-bottom-2 -right-2 cursor-e-resize" },
  { side: "w", className: "-top-2 -left-2 cursor-w-resize" },
  { side: "w", className: "-bottom-2 -left-2 cursor-w-resize" },
];
const CORNER_HANDLES: Array<{ side: ResizeSide; className: string }> = [
  { side: "se", className: "-bottom-2 -right-2 cursor-se-resize" },
  { side: "sw", className: "-bottom-2 -left-2 cursor-sw-resize" },
  { side: "ne", className: "-top-2 -right-2 cursor-ne-resize" },
  { side: "nw", className: "-top-2 -left-2 cursor-nw-resize" },
];

export interface WidgetPosition {
  id: string;
  widgetType: string;
  positionX: number;
  positionY: number;
  width: number;
  height: number;
  order: number;
  settings: Record<string, unknown>;
}

interface WidgetContainerProps {
  widget: WidgetPosition;
  /** What the widget is called (its edit controls say it). */
  name?: string;
  isEditMode: boolean;
  containerSize: { width: number; height: number };
  onPositionChange: (id: string, x: number, y: number) => void;
  onSizeChange: (id: string, w: number, h: number) => void;
  onRemove: (id: string) => void;
  onSettingsOpen?: (id: string) => void;
  /** Desktop edit mode: a press on the widget (side null: to move it) or on one of its sides or corners. */
  onEditPointerDown?: (e: React.PointerEvent<HTMLElement>, id: string, side: ResizeSide | null) => void;
  /** Picked up (being moved or resized): drawn above the others. */
  active?: boolean;
  /** One of its handles is held: its size is the pointer's, whatever the widget reports. */
  resizing?: boolean;
  /** The title's usual size (px), each time the widget says it. */
  onUsualSize?: (id: string, usual: { width: number; height: number }) => void;
  /** While resizing: its size, shown under it (W × H, or that it is the usual one). */
  sizeTag?: string | null;
  /** Where its page starts in the pages' track (px), added to its own place. */
  offset?: { x: number; y: number };
  /** On a page out of view: not focusable and not reacting. */
  inert?: boolean;
  /**
   * Phone layout: the widget sits in a one-column flow at this height (px)
   * instead of its saved percentage box. Nothing is dragged, resized or saved
   * here, so the saved desktop layout stays as it is.
   */
  flowHeight?: number;
}

export function WidgetContainer({
  widget,
  name = widget.widgetType,
  isEditMode,
  containerSize,
  onPositionChange,
  onSizeChange,
  onRemove,
  onSettingsOpen,
  onEditPointerDown,
  active = false,
  resizing = false,
  onUsualSize,
  sizeTag = null,
  offset,
  inert = false,
  flowHeight,
}: WidgetContainerProps) {
  const flow = flowHeight !== undefined;
  const containerRef = useRef<HTMLDivElement>(null);
  const t = useTranslations('widgetGrid');

  const meta = getWidgetMeta(widget.widgetType);
  const isAutoFit = meta?.autoFit ?? false;
  const inProportion = meta?.resize === "scale";

  const shown = shownBox(widget, titleScale(widget.settings) !== 1);
  const pxX = (shown.positionX / 100) * containerSize.width;
  const pxY = (shown.positionY / 100) * containerSize.height;
  const pxW = (widget.width / 100) * containerSize.width;
  const pxH = (widget.height / 100) * containerSize.height;

  // Auto-fit: the widget reports the size its content needs. While the title's corner is held the pointer
  // sets its size, and the last report counts once it is let go; a widget with a side held goes on fitting its height.
  const lastReport = useRef<ReportedSize | null>(null);
  const applyReport = useCallback(
    (size: ReportedSize) => {
      if (!isAutoFit) return;
      const box = { positionX: widget.positionX, positionY: widget.positionY, width: widget.width, height: widget.height };
      const next = fitReported(box, size, containerSize, { hugs: inProportion, scaled: titleScale(widget.settings) !== 1 });
      if (!next) return;
      if (next.positionX !== box.positionX || next.positionY !== box.positionY) onPositionChange(widget.id, next.positionX, next.positionY);
      onSizeChange(widget.id, next.width, next.height);
    },
    [isAutoFit, inProportion, containerSize, widget.id, widget.width, widget.height, widget.positionX, widget.positionY, widget.settings, onSizeChange, onPositionChange]
  );
  const handleAutoSize = useCallback(
    (size: ReportedSize) => {
      if (size.usual) onUsualSize?.(widget.id, size.usual);
      lastReport.current = size;
      if (!(resizing && inProportion)) applyReport(size);
    },
    [applyReport, resizing, inProportion, onUsualSize, widget.id]
  );
  const wasResizing = useRef(false);
  useLayoutEffect(() => {
    if (wasResizing.current && !resizing && lastReport.current) applyReport(lastReport.current);
    wasResizing.current = resizing;
  }, [resizing, applyReport]);

  const inlineStyle: React.CSSProperties = flow ? {
    width: "100%",
    height: `${flowHeight}px`,
  } : {
    left: `${pxX + (offset?.x ?? 0)}px`,
    top: `${pxY + (offset?.y ?? 0)}px`,
    width: `${pxW}px`,
    height: `${pxH}px`,
  };
  const editable = isEditMode && !flow;
  const press = (side: ResizeSide | null) => (e: React.PointerEvent<HTMLElement>) => onEditPointerDown?.(e, widget.id, side);

  return (
    <div
      ref={containerRef}
      data-widget-id={flow ? undefined : widget.id}
      tabIndex={editable && !inert ? 0 : undefined}
      aria-label={editable ? t("widgetKeys", { name }) : undefined}
      inert={inert || undefined}
      className={cn(
        flow ? "relative group shrink-0" : "absolute group rounded-xl",
        editable && "outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
        active ? "z-50" : "z-10",
      )}
      style={inlineStyle}
    >
      {/* Edit-mode dashed outline — clear visual indicator that widget is editable */}
      {isEditMode && (
        <div
          className={cn(
            "absolute -inset-px rounded-xl border-2 border-dashed pointer-events-none z-20 transition-colors",
            active
              ? "border-primary"
              : "border-muted-foreground/30 group-hover:border-primary/60",
          )}
        />
      )}

      {/* Remove button — above overlay and resize handles */}
      {isEditMode && (
        <button
          aria-label={t('removeWidget')}
          className={flow
            ? "absolute -top-3 right-2 z-50 size-11 rounded-full grid place-items-center"
            : "absolute -top-2 right-2 z-50 w-6 h-6 rounded-full bg-destructive text-white flex items-center justify-center shadow-md opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"}
          onClick={() => onRemove(widget.id)}
          onPointerDown={(e) => e.stopPropagation()}
          title={t('removeWidget')}
        >
          {flow
            ? <span className="grid size-7 place-items-center rounded-full bg-destructive text-white shadow-md"><X className="size-4" /></span>
            : <X className="w-3.5 h-3.5" />}
        </button>
      )}

      {/* Settings button — above overlay and resize handles */}
      {isEditMode && onSettingsOpen && (
        <button
          aria-label={t('widgetSettings')}
          className={flow
            ? "absolute -top-3 left-2 z-50 size-11 rounded-full grid place-items-center"
            : "absolute -top-2 left-2 z-50 w-6 h-6 rounded-full bg-primary text-primary-foreground flex items-center justify-center shadow-md opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"}
          onClick={() => onSettingsOpen(widget.id)}
          onPointerDown={(e) => e.stopPropagation()}
          title={t('widgetSettings')}
        >
          {flow
            ? <span className="grid size-7 place-items-center rounded-full bg-primary text-primary-foreground shadow-md"><Settings2 className="size-4" /></span>
            : <Settings2 className="w-3.5 h-3.5" />}
        </button>
      )}

      <WidgetBody
        widgetType={widget.widgetType}
        settings={widget.settings}
        onAutoSize={isAutoFit && !flow ? handleAutoSize : undefined}
        homeSize={flow ? undefined : containerSize}
        lifted={active}
      />

      {/* Edit-mode overlay — blocks iframe mouse capture during drag/resize.
          Without this, iframes inside app widgets steal mousemove events,
          making it impossible to resize or drag when cursor is over the iframe.
          Also acts as the drag surface so the entire widget body is draggable. */}
      {isEditMode && flow && <div className="absolute inset-0 z-[25]" aria-hidden="true" />}

      {editable && (
        <div
          className="absolute inset-0 z-[25] cursor-grab touch-none active:cursor-grabbing"
          onPointerDown={press(null)}
        />
      )}

      {/* Resize handles: the sides and corners (only the corners for a title, which keeps its shape; only across for
          widgets whose height is their own). Bigger on touch screens. */}
      {editable && !inProportion && (
        <>
          <div
            className="absolute top-2 bottom-2 -right-1.5 z-30 w-4 cursor-e-resize touch-none pointer-coarse:-right-3 pointer-coarse:w-6"
            onPointerDown={press("e")}
          />
          <div
            className="absolute top-2 bottom-2 -left-1.5 z-30 w-4 cursor-w-resize touch-none pointer-coarse:-left-3 pointer-coarse:w-6"
            onPointerDown={press("w")}
          />
          <div className="pointer-events-none absolute top-1/2 -right-1 z-30 size-2 -translate-y-1/2 rounded-full bg-primary/50 transition-colors group-hover:bg-primary" />
          <div className="pointer-events-none absolute top-1/2 -left-1 z-30 size-2 -translate-y-1/2 rounded-full bg-primary/50 transition-colors group-hover:bg-primary" />

          {!isAutoFit && (
            <>
              <div
                className="absolute -bottom-1.5 left-2 right-2 z-30 h-4 cursor-s-resize touch-none pointer-coarse:-bottom-3 pointer-coarse:h-6"
                onPointerDown={press("s")}
              />
              <div
                className="absolute -top-1.5 left-2 right-2 z-30 h-4 cursor-n-resize touch-none pointer-coarse:-top-3 pointer-coarse:h-6"
                onPointerDown={press("n")}
              />
              <div className="pointer-events-none absolute -bottom-1 left-1/2 z-30 size-2 -translate-x-1/2 rounded-full bg-primary/50 transition-colors group-hover:bg-primary" />
              <div className="pointer-events-none absolute -top-1 left-1/2 z-30 size-2 -translate-x-1/2 rounded-full bg-primary/50 transition-colors group-hover:bg-primary" />
            </>
          )}
        </>
      )}
      {editable && (isAutoFit && !inProportion ? ACROSS_HANDLES : CORNER_HANDLES).map((handle, i) => (
        <div
          key={i}
          data-resize-handle={handle.side}
          className={cn("absolute z-40 flex size-5 touch-none items-center justify-center pointer-coarse:size-7", handle.className)}
          onPointerDown={press(handle.side)}
        >
          <div className="size-2.5 rounded-full bg-primary/50 transition-colors group-hover:bg-primary" />
        </div>
      ))}

      {/* While resizing: the size it has (px). */}
      {editable && sizeTag && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -bottom-8 left-1/2 z-50 -translate-x-1/2 whitespace-nowrap rounded-md bg-[#ec4899] px-2 py-0.5 font-mono text-[11px] font-semibold text-white"
        >
          {sizeTag}
        </span>
      )}
    </div>
  );
}

"use client";

/**
 * The widget gallery (Add widget in Edit home): a search box, the sources as tabs with counts (All
 * widgets, YouEye, then each app with widgets), and every widget drawn with sample content.
 *
 * - On a computer, in the panel down the left side: all widgets at one scale (widget-gallery-layout.ts),
 *   so their sizes compare as on the home. A click adds one at the first free place; dragging one out of
 *   the panel shows it at its real size and drops it where it is let go.
 * - On a phone, in the Add widget sheet: each widget at its real phone tile size, with its phone sizes as
 *   a segmented choice, and Add.
 * - App widgets show their embed only while on screen, at most six at a time; the rest show their name
 *   on a plain card.
 */

import { useEffect, useMemo, useRef, useState, type ComponentType, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslations } from "next-intl";
import { Package, Search } from "lucide-react";
import { WIDGET_CATALOG, type WidgetComponentProps, type WidgetMeta } from "@/components/widgets";
import { surfaceEmbedUrl } from "@/lib/surfaces/embed-url";
import type { PhoneTileSize } from "@/lib/phone-home";
import type { AppWidgetDef } from "./widget-types";
import { PHONE_GRID } from "./phone-home";
import {
  PHONE_SIZE_NAMES,
  galleryScale,
  phoneGallerySizes,
  phoneGalleryScreen,
  phoneHomeGrid,
  phoneTilePixels,
  type PercentSize,
} from "./widget-gallery-layout";

/** At most this many app widgets show their live embed at once. */
const MAX_LIVE_EMBEDS = 6;
/** Widgets drawn straight on the wallpaper (no card): a dark ground in the gallery so they can be read. */
const BARE_WIDGETS = new Set(["greeting", "server-name"]);

export interface GalleryWidget {
  id: string;
  name: string;
  description: string;
  /** "youeye" for built-ins, else the app's id. */
  source: string;
  sourceName: string;
  widgetType: string;
  size: PercentSize;
  /** Built-in widget component, drawn with sample content. */
  component?: ComponentType<WidgetComponentProps>;
  appWidgetDef?: AppWidgetDef;
}

export interface WidgetPick {
  widgetType: string;
  appWidgetDef?: AppWidgetDef;
  phoneSize?: PhoneTileSize;
}

/** Everything the gallery offers, built-ins first. */
export function galleryWidgets(builtIns: WidgetMeta[], appWidgets: AppWidgetDef[], youeyeName: string): GalleryWidget[] {
  return [
    ...builtIns.map((w) => ({
      id: w.id,
      name: w.name,
      description: w.description,
      source: "youeye",
      sourceName: youeyeName,
      widgetType: w.id,
      size: w.defaultSize,
      component: WIDGET_CATALOG.find((c) => c.id === w.id)?.component,
    })),
    ...appWidgets.map((aw) => ({
      id: `${aw.app_id}:${aw.id}`,
      name: aw.name,
      description: aw.description,
      source: aw.app_id,
      sourceName: aw.app_name,
      widgetType: "app-widget",
      size: aw.default_size,
      appWidgetDef: aw,
    })),
  ];
}

interface WidgetGalleryProps {
  builtInWidgets: WidgetMeta[];
  appWidgets: AppWidgetDef[];
  /** Sample settings per widget type (the greeting's name). */
  sampleSettings?: Record<string, Record<string, unknown>>;
  phone: boolean;
  /** The home's size in pixels (a computer): the scale and the dragged widget's real size. */
  homeSize: { width: number; height: number };
  /** The home's element: where a dragged widget lands. */
  homeRef?: React.RefObject<HTMLElement | null>;
  /** The panel's element: a widget let go over it is not added. */
  panelRef?: React.RefObject<HTMLElement | null>;
  onAdd: (pick: WidgetPick) => void;
  /** A widget dragged onto the home, `x` and `y` in percent of the home. */
  onDrop?: (pick: WidgetPick, x: number, y: number) => void;
}

export function WidgetGallery({ builtInWidgets, appWidgets, sampleSettings, phone, homeSize, homeRef, panelRef, onAdd, onDrop }: WidgetGalleryProps) {
  const t = useTranslations("widgetGallery");
  const [query, setQuery] = useState("");
  const [source, setSource] = useState("all");
  const all = useMemo(() => galleryWidgets(builtInWidgets, appWidgets, t("youeye")), [builtInWidgets, appWidgets, t]);
  const sources = useMemo(() => {
    const list = [{ id: "all", name: t("all"), count: all.length }];
    const seen = new Map<string, { id: string; name: string; count: number }>();
    for (const w of all) {
      const entry = seen.get(w.source) ?? { id: w.source, name: w.sourceName, count: 0 };
      entry.count += 1;
      seen.set(w.source, entry);
    }
    return [...list, ...seen.values()];
  }, [all, t]);
  const q = query.trim().toLowerCase();
  const shown = all.filter((w) => (source === "all" || w.source === source) && (!q || `${w.name} ${w.sourceName} ${w.description}`.toLowerCase().includes(q)));

  // One scale for the whole gallery, from the grid's width.
  const gridRef = useRef<HTMLDivElement>(null);
  const [gridWidth, setGridWidth] = useState(0);
  const [screenWidth, setScreenWidth] = useState(0);
  useEffect(() => {
    const el = gridRef.current;
    if (!el) return;
    // The phone home's grid spans the screen (its pages are fixed to it), so the screen's width sizes the tiles.
    const measure = () => {
      setGridWidth(el.clientWidth);
      setScreenWidth(document.documentElement.clientWidth);
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, []);
  const scale = galleryScale(all.map((w) => w.size), homeSize.width, gridWidth - 8);

  // App embeds: only on screen, at most six at a time (the first six in the list that are seen).
  const [visible, setVisible] = useState<Set<string>>(() => new Set());
  // The viewport as the root: a card the panel (or the sheet) has scrolled out of view counts as not seen.
  const observer = useRef<IntersectionObserver | null>(null);
  const observed = useRef(new Set<HTMLElement>());
  const watcher = () => {
    observer.current ??= new IntersectionObserver((entries) => {
      setVisible((prev) => {
        const next = new Set(prev);
        for (const e of entries) {
          const id = (e.target as HTMLElement).dataset.galleryWidget;
          if (!id) continue;
          if (e.isIntersecting) next.add(id); else next.delete(id);
        }
        return next;
      });
    }, { root: null, threshold: 0.1 });
    return observer.current;
  };
  useEffect(() => () => {
    observer.current?.disconnect();
    observer.current = null;
    observed.current.clear();
  }, []);
  const live = new Set(shown.filter((w) => w.appWidgetDef && visible.has(w.id)).slice(0, MAX_LIVE_EMBEDS).map((w) => w.id));
  const observe = (el: HTMLElement | null) => {
    if (!el || observed.current.has(el)) return;
    observed.current.add(el);
    watcher().observe(el);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <label className="mx-0.5 mt-1 flex h-10 items-center gap-2 rounded-lg border border-input px-2.5 text-muted-foreground focus-within:outline-2 focus-within:outline-ring">
        <Search className="size-4 shrink-0" aria-hidden="true" />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("search")}
          aria-label={t("search")}
          className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none"
        />
      </label>
      <div role="tablist" aria-label={t("sources")} className="-mx-1 mt-2 flex gap-1 overflow-x-auto border-b border-border px-1 pb-2">
        {sources.map((s) => (
          <button
            key={s.id}
            type="button"
            role="tab"
            aria-selected={source === s.id}
            onClick={() => setSource(s.id)}
            className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[13px] focus-visible:outline-2 focus-visible:outline-ring ${
              source === s.id ? "bg-primary/10 font-semibold text-primary" : "hover:bg-accent"
            }`}
          >
            {s.name}
            <span className="text-[11px] text-muted-foreground">{s.count}</span>
          </button>
        ))}
      </div>
      <div ref={gridRef} className={phone ? "flex flex-col gap-6 pt-3" : "flex flex-wrap content-start items-start gap-5 pt-4"}>
        {shown.length === 0 && <p className="text-sm text-muted-foreground">{q ? t("noMatch", { query }) : t("none")}</p>}
        {shown.map((w) =>
          phone ? (
            <PhoneCard key={w.id} widget={w} gridWidth={gridWidth} screenWidth={screenWidth} live={live.has(w.id)} observe={observe} sample={sampleSettings?.[w.widgetType]} onAdd={onAdd} />
          ) : (
            <DesktopCard
              key={w.id}
              widget={w}
              scale={scale}
              homeSize={homeSize}
              live={live.has(w.id)}
              observe={observe}
              sample={sampleSettings?.[w.widgetType]}
              homeRef={homeRef}
              panelRef={panelRef}
              onAdd={onAdd}
              onDrop={onDrop}
            />
          ),
        )}
      </div>
      {!phone && <p className="mt-4 border-t border-border pt-2.5 text-[13px] text-muted-foreground">{t("hint")}</p>}
    </div>
  );
}

/** A widget as the home draws it, at its real size in pixels (the caller scales it). */
function WidgetPicture({ widget, width, height, live, sample }: { widget: GalleryWidget; width: number; height: number; live: boolean; sample?: Record<string, unknown> }) {
  const bare = BARE_WIDGETS.has(widget.widgetType);
  const style: CSSProperties = { width, height, containerType: "size" };
  let content: ReactNode;
  if (widget.component) {
    const Component = widget.component;
    content = <Component settings={sample ?? {}} />;
  } else if (widget.appWidgetDef && live) {
    content = <AppWidgetPreview appId={widget.appWidgetDef.app_id} widgetId={widget.appWidgetDef.widget_id} appUrl={widget.appWidgetDef.app_url} embedPath={widget.appWidgetDef.embed_path} name={widget.name} />;
  } else {
    content = (
      <span className="flex h-full flex-col items-center justify-center gap-2 text-center text-muted-foreground">
        <Package className="size-8 opacity-50" aria-hidden="true" />
        <span className="text-sm font-medium text-foreground">{widget.name}</span>
      </span>
    );
  }
  return (
    <div
      className={`pointer-events-none select-none overflow-hidden rounded-xl ${bare ? "flex items-center px-4 text-white" : "border border-border/60 bg-card/85 p-4"}`}
      style={bare ? { ...style, background: "linear-gradient(160deg, #3b4a57, #1d252c)" } : style}
    >
      {content}
    </div>
  );
}

function DesktopCard({ widget, scale, homeSize, live, observe, sample, homeRef, panelRef, onAdd, onDrop }: {
  widget: GalleryWidget;
  scale: number;
  homeSize: { width: number; height: number };
  live: boolean;
  observe: (el: HTMLElement | null) => void;
  sample?: Record<string, unknown>;
  homeRef?: React.RefObject<HTMLElement | null>;
  panelRef?: React.RefObject<HTMLElement | null>;
  onAdd: (pick: WidgetPick) => void;
  onDrop?: (pick: WidgetPick, x: number, y: number) => void;
}) {
  const t = useTranslations("widgetGallery");
  const rw = (widget.size.width / 100) * homeSize.width;
  const rh = (widget.size.height / 100) * homeSize.height;
  const [ghost, setGhost] = useState<{ x: number; y: number } | null>(null);
  const dragged = useRef(false);
  /** Ends a drag still going on: the card going away (the gallery closed, a search) drops nothing. */
  const endDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => endDrag.current?.(), []);
  const pick: WidgetPick = { widgetType: widget.widgetType, appWidgetDef: widget.appWidgetDef };

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button > 0 || !onDrop) return;
    const start = { x: e.clientX, y: e.clientY };
    dragged.current = false;
    const move = (ev: PointerEvent) => {
      if (!dragged.current && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) > 6) dragged.current = true;
      if (dragged.current) setGhost({ x: ev.clientX, y: ev.clientY });
    };
    const up = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      endDrag.current = null;
      setGhost(null);
      if (!dragged.current) return;
      const panel = panelRef?.current?.getBoundingClientRect();
      const overPanel = panel && ev.clientX >= panel.left && ev.clientX <= panel.right && ev.clientY >= panel.top && ev.clientY <= panel.bottom;
      const home = homeRef?.current?.getBoundingClientRect();
      if (!overPanel && home && home.width > 0 && home.height > 0) {
        onDrop(pick, ((ev.clientX - home.left) / home.width) * 100, ((ev.clientY - home.top) / home.height) * 100);
      }
    };
    const cancel = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      endDrag.current = null;
      setGhost(null);
      dragged.current = false;
    };
    endDrag.current?.();
    endDrag.current = cancel;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
  };

  return (
    <>
      <button
        ref={observe}
        type="button"
        data-gallery-widget={widget.id}
        title={widget.description}
        aria-label={t("addNamed", { name: widget.name })}
        onPointerDown={onPointerDown}
        onClick={() => {
          if (dragged.current) { dragged.current = false; return; }
          onAdd(pick);
        }}
        className="group flex cursor-grab touch-none flex-col gap-2 text-left focus-visible:outline-none"
      >
        <span
          className="relative block rounded-xl group-hover:outline group-hover:outline-[3px] group-hover:outline-offset-[3px] group-hover:outline-primary group-focus-visible:outline group-focus-visible:outline-[3px] group-focus-visible:outline-offset-[3px] group-focus-visible:outline-primary"
          style={{ width: rw * scale, height: rh * scale }}
        >
          <span className="absolute left-0 top-0 block origin-top-left" style={{ transform: `scale(${scale})` }}>
            <WidgetPicture widget={widget} width={rw} height={rh} live={live} sample={sample} />
          </span>
        </span>
        <span className="flex max-w-[260px] flex-col text-[13px] leading-tight">
          <b className="font-semibold">{widget.name}</b>
          <span className="text-muted-foreground">{widget.sourceName}</span>
        </span>
      </button>
      {ghost && typeof document !== "undefined" && createPortal(
        <div
          aria-hidden="true"
          className="pointer-events-none fixed z-[120] opacity-95 [filter:drop-shadow(0_10px_24px_rgb(0_0_0/0.25))]"
          style={{ left: ghost.x - rw / 2, top: ghost.y - rh / 2 }}
        >
          <WidgetPicture widget={widget} width={rw} height={rh} live={false} sample={sample} />
        </div>,
        document.body,
      )}
    </>
  );
}

function PhoneCard({ widget, gridWidth, screenWidth, live, observe, sample, onAdd }: {
  widget: GalleryWidget;
  /** The gallery's own width (the sheet less its padding). */
  gridWidth: number;
  screenWidth: number;
  live: boolean;
  observe: (el: HTMLElement | null) => void;
  sample?: Record<string, unknown>;
  onAdd: (pick: WidgetPick) => void;
}) {
  const t = useTranslations("widgetGallery");
  const sizes = phoneGallerySizes(widget.widgetType);
  const [size, setSize] = useState(sizes[0]);
  // Drawn at the size the home draws it; the home's grid is a little wider than the sheet, so the picture
  // starts where the home's grid starts (into the sheet's padding, which is wider than the difference).
  const grid = phoneHomeGrid(phoneGalleryScreen(screenWidth, gridWidth, PHONE_GRID.side), PHONE_GRID);
  const px = phoneTilePixels(size, grid);
  const outdent = Math.min(PHONE_GRID.side, Math.max(0, (grid.width - gridWidth) / 2));
  return (
    <div ref={observe} data-gallery-widget={widget.id} className="flex flex-col gap-2">
      <div style={{ marginLeft: -outdent }}>
        <WidgetPicture widget={widget} width={px.width} height={px.height} live={live} sample={sample} />
      </div>
      <div className="flex flex-col text-[13px] leading-snug">
        <b className="font-semibold">{widget.name}</b>
        <span className="text-muted-foreground">{widget.sourceName}{widget.description ? `. ${widget.description}` : ""}</span>
      </div>
      <div className="flex items-center justify-between gap-2.5">
        {sizes.length > 1 ? (
          <div role="radiogroup" aria-label={t("size")} className="inline-flex rounded-lg border border-border p-0.5">
            {sizes.map((s) => (
              <button
                key={s}
                type="button"
                role="radio"
                aria-checked={s === size}
                onClick={() => setSize(s)}
                className={`h-9 rounded-md px-3 text-[13px] focus-visible:outline-2 focus-visible:outline-ring ${s === size ? "bg-primary/10 font-semibold text-primary" : ""}`}
              >
                {t(`sizes.${PHONE_SIZE_NAMES[s]}`)}
              </button>
            ))}
          </div>
        ) : (
          <span className="text-[13px] text-muted-foreground">{t(`sizes.${PHONE_SIZE_NAMES[size]}`)}</span>
        )}
        <button
          type="button"
          onClick={() => onAdd({ widgetType: widget.widgetType, appWidgetDef: widget.appWidgetDef, phoneSize: size })}
          className="h-9 rounded-lg bg-primary px-3.5 text-[13px] font-semibold text-primary-foreground hover:bg-primary/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          aria-label={t("addNamed", { name: widget.name })}
        >
          {t("add")}
        </button>
      </div>
    </div>
  );
}

/** An app widget's own embed, framed only from the app's own https address. */
function AppWidgetPreview({
  appId,
  widgetId,
  appUrl,
  embedPath,
  name,
}: {
  appId: string;
  widgetId: string;
  appUrl: string | null;
  embedPath: string;
  name: string;
}) {
  // Only an https address on the app's own origin is framed.
  const embedSrc = surfaceEmbedUrl(appUrl, embedPath);
  if (!embedSrc) {
    return (
      <span className="flex h-full flex-col items-center justify-center gap-2 text-center text-muted-foreground">
        <Package className="size-8 opacity-50" aria-hidden="true" />
        <span className="text-sm font-medium text-foreground">{name}</span>
      </span>
    );
  }
  return (
    <iframe
      src={embedSrc}
      className="block h-full w-full border-0"
      style={{ background: "transparent", colorScheme: "normal" }}
      loading="lazy"
      tabIndex={-1}
      title={name}
      data-app={appId}
      data-widget={widgetId}
    />
  );
}

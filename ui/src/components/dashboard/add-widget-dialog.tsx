"use client";

/**
 * The widget gallery (Add widget in Edit home): a search box and the row of apps with widgets stay at the top; under
 * them the widgets, one section per app under its icon and name (YouEye first, then Drive, then the apps by name).
 *
 * Every widget is drawn by the home's own widget body, at the size it has there, on the person's wallpaper:
 * - On a computer, in the panel down the left side: made smaller only where it must be (widget-gallery-layout.ts).
 *   A click adds a widget at the first free place; dragging one out of the panel shows it at its real size and drops
 *   it where it is let go.
 * - On a phone, in the Add widget sheet: at its real phone tile size, with its phone sizes as a segmented choice,
 *   and Add.
 * - App widgets show their embed only while on screen, at most six at a time; the rest show the app's icon and the
 *   widget's name on a plain card.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useLocale, useTranslations } from "next-intl";
import { Search } from "lucide-react";
import { AppIcon } from "@youeye/branding/app-icon";
import { YOUEYE_ICON_ID } from "@youeye/branding/app-icon-face";
import { getWidgetMeta, type WidgetMeta } from "@/components/widgets";
import { titleScale } from "@/components/widgets/title-size";
import { useWidgetText, type WidgetText } from "@/components/widgets/widget-text";
import type { BackgroundConfig } from "@/components/backgrounds/background-config";
import { useWallpaperGround } from "@/components/backgrounds/wallpaper-ground";
import { UnifiedEmbed } from "@/components/embeds/unified-embed";
import { appIconProps, type IconedApp } from "@/lib/apps/app-icon-props";
import { DRIVE_APP_ICON, DRIVE_APP_ID } from "@/lib/apps/drive-app";
import { surfaceEmbedUrl } from "@/lib/surfaces/embed-url";
import type { PhoneTileSize } from "@/lib/phone-home";
import type { AppWidgetDef } from "./widget-types";
import { WidgetBody } from "./widget-body";
import { fitReported, type ReportedSize } from "./widget-auto-size";
import { PHONE_GRID } from "./phone-home";
import {
  PHONE_SIZE_NAMES,
  PREVIEW_GAP,
  PREVIEW_MARGIN,
  phoneGallerySizes,
  phoneGalleryScreen,
  phoneHomeGrid,
  phoneTilePixels,
  previewPlace,
  type PercentSize,
} from "./widget-gallery-layout";

/** At most this many app widgets show their live embed at once. */
const MAX_LIVE_EMBEDS = 6;

/** Whose widgets a section holds. */
export interface GallerySource {
  /** "youeye" for the dashboard's own, else the app's id. */
  id: string;
  /** The person's own name for the app, when they gave it one. */
  name: string;
  icon: IconedApp;
}

export interface GalleryWidget {
  id: string;
  name: string;
  description: string;
  source: GallerySource;
  widgetType: string;
  size: PercentSize;
  appWidgetDef?: AppWidgetDef;
}

export interface GallerySection {
  source: GallerySource;
  widgets: GalleryWidget[];
}

export interface WidgetPick {
  widgetType: string;
  appWidgetDef?: AppWidgetDef;
  phoneSize?: PhoneTileSize;
  /** The size it had in the gallery, for a widget that fits itself to its content (percent of the home). */
  size?: PercentSize;
}

/** Everything the gallery offers, by app: YouEye's own first, then Drive's, then the apps by name. */
export function gallerySections(builtIns: WidgetMeta[], appWidgets: AppWidgetDef[], text: Pick<WidgetText, "name" | "description">, youeyeName: string, locale?: string): GallerySection[] {
  const youeye: GallerySource = { id: "youeye", name: youeyeName, icon: { id: YOUEYE_ICON_ID, icon: null } };
  const drive: GallerySource = { id: DRIVE_APP_ID, name: text.name("drive"), icon: { id: DRIVE_APP_ID, icon: DRIVE_APP_ICON } };
  const own = builtIns.map((w): GalleryWidget => ({
    id: w.id,
    name: text.name(w.id),
    description: text.description(w.id),
    source: w.id === "drive" ? drive : youeye,
    widgetType: w.id,
    size: w.defaultSize,
  }));
  const apps = new Map<string, GallerySection>();
  for (const aw of appWidgets) {
    const section = apps.get(aw.app_id) ?? {
      source: { id: aw.app_id, name: aw.custom_name || aw.app_name, icon: { id: aw.app_id, icon: aw.icon, icon_dark: aw.icon_dark, custom_icon_url: aw.custom_icon_url, category: aw.category } },
      widgets: [],
    };
    section.widgets.push({ id: `${aw.app_id}:${aw.widget_id}`, name: aw.name, description: aw.description, source: section.source, widgetType: "app-widget", size: aw.default_size, appWidgetDef: aw });
    apps.set(aw.app_id, section);
  }
  return [
    { source: youeye, widgets: own.filter((w) => w.source === youeye) },
    { source: drive, widgets: own.filter((w) => w.source === drive) },
    ...[...apps.values()].sort((a, b) => a.source.name.localeCompare(b.source.name, locale) || a.source.id.localeCompare(b.source.id)),
  ].filter((section) => section.widgets.length > 0);
}

/** The sections with what `query` finds (a widget's or its app's name, a description), of one app or of all. */
export function foundSections(sections: readonly GallerySection[], source: string, query: string): GallerySection[] {
  const q = query.trim().toLowerCase();
  return sections
    .filter((section) => source === "all" || section.source.id === source)
    .map((section) => ({ ...section, widgets: section.widgets.filter((w) => !q || `${w.name} ${section.source.name} ${w.description}`.toLowerCase().includes(q)) }))
    .filter((section) => section.widgets.length > 0);
}

interface WidgetGalleryProps {
  builtInWidgets: WidgetMeta[];
  appWidgets: AppWidgetDef[];
  /** Sample settings per widget type (the greeting's name). */
  sampleSettings?: Record<string, Record<string, unknown>>;
  phone: boolean;
  /** The home's size in pixels (a computer): the widgets' real sizes. */
  homeSize: { width: number; height: number };
  /** The home's element: where a dragged widget lands, and whose live wallpaper is copied. */
  homeRef?: RefObject<HTMLElement | null>;
  /** The panel's element: a widget let go over it is not added. */
  panelRef?: RefObject<HTMLElement | null>;
  /** The home's wallpaper: every widget is shown on it. */
  wallpaper: BackgroundConfig;
  isDark: boolean;
  onAdd: (pick: WidgetPick) => void;
  /** A widget dragged onto the home, `x` and `y` in percent of the home. */
  onDrop?: (pick: WidgetPick, x: number, y: number) => void;
}

export function WidgetGallery({ builtInWidgets, appWidgets, sampleSettings, phone, homeSize, homeRef, panelRef, wallpaper, isDark, onAdd, onDrop }: WidgetGalleryProps) {
  const t = useTranslations("widgetGallery");
  const text = useWidgetText();
  const locale = useLocale();
  const [query, setQuery] = useState("");
  const [source, setSource] = useState("all");
  const sections = useMemo(() => gallerySections(builtInWidgets, appWidgets, text, t("youeye"), locale), [builtInWidgets, appWidgets, text, t, locale]);
  const total = sections.reduce((sum, section) => sum + section.widgets.length, 0);
  // An app gone since it was picked (removed meanwhile): all of them again.
  const picked = sections.some((section) => section.source.id === source) ? source : "all";
  const found = foundSections(sections, picked, query);
  const ground = useWallpaperGround(wallpaper, isDark, homeRef);

  const listRef = useRef<HTMLDivElement>(null);
  const [listWidth, setListWidth] = useState(0);
  const [screenWidth, setScreenWidth] = useState(0);
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    // The phone home's grid spans the screen (its pages are fixed to it), so the screen's width sizes the tiles.
    const measure = () => {
      setListWidth(el.clientWidth);
      setScreenWidth(document.documentElement.clientWidth);
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, []);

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
  const live = new Set(found.flatMap((section) => section.widgets).filter((w) => w.appWidgetDef && visible.has(w.id)).slice(0, MAX_LIVE_EMBEDS).map((w) => w.id));
  const observe = (el: HTMLElement | null) => {
    if (!el || observed.current.has(el)) return;
    observed.current.add(el);
    watcher().observe(el);
  };

  /** A new list starts at its top: the search and the row of apps stay where they are. */
  const rootRef = useRef<HTMLDivElement>(null);
  const toTop = () => {
    const scroller = rootRef.current?.parentElement;
    if (scroller) scroller.scrollTop = 0;
  };
  // The panel's (or the sheet's) side padding, which the header and the phone's strips of wallpaper reach over.
  const bleed = phone ? "-mx-4 px-4" : "-mx-5 px-5";
  const choices = [{ id: "all", name: t("all"), icon: null, count: total }, ...sections.map((section) => ({ ...section.source, count: section.widgets.length }))];

  return (
    <div ref={rootRef}>
      <div data-gallery-header="" className={`sticky top-0 z-20 border-b border-border bg-background pb-2 pt-2 ${bleed}`}>
        <label className="flex h-10 items-center gap-2 rounded-lg border border-input px-2.5 text-muted-foreground focus-within:outline-2 focus-within:outline-ring">
          <Search className="size-4 shrink-0" aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(e) => { setQuery(e.target.value); toTop(); }}
            placeholder={t("search")}
            aria-label={t("search")}
            className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none"
          />
        </label>
        <SideScroller label={t("sources")}>
          {choices.map((choice) => (
            <button
              key={choice.id}
              type="button"
              aria-pressed={picked === choice.id}
              onClick={() => { setSource(choice.id); toTop(); }}
              className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[13px] focus-visible:outline-2 focus-visible:outline-ring ${
                picked === choice.id ? "bg-primary/10 font-semibold text-primary" : "hover:bg-accent"
              }`}
            >
              {choice.icon && <AppIcon {...appIconProps(choice.icon)} size={18} />}
              {choice.name}
              <span className="text-xs font-normal tabular-nums text-muted-foreground">{choice.count}</span>
            </button>
          ))}
        </SideScroller>
      </div>
      <div ref={listRef}>
        {found.length === 0 && <p className="pt-4 text-sm text-muted-foreground">{query.trim() ? t("noMatch", { query }) : t("none")}</p>}
        {found.map((section, i) => (
          <section key={section.source.id} data-gallery-section={section.source.id} aria-labelledby={`gallery-${section.source.id}`} className={`py-4 ${i > 0 ? "border-t border-border" : ""}`}>
            <h3 id={`gallery-${section.source.id}`} className="mb-3 flex items-center gap-2 text-[15px] font-semibold">
              <AppIcon {...appIconProps(section.source.icon)} size={24} />
              <span className="min-w-0 truncate">{section.source.name}</span>
            </h3>
            <div className={phone ? "flex flex-col gap-6" : "grid grid-cols-2 gap-y-4"} style={phone ? undefined : { columnGap: PREVIEW_GAP }}>
              {section.widgets.map((w) => phone ? (
                <PhoneCard key={w.id} widget={w} ground={ground} listWidth={listWidth} screenWidth={screenWidth} live={live.has(w.id)} observe={observe} sample={sampleSettings?.[w.widgetType]} onAdd={onAdd} />
              ) : (
                <DesktopCard
                  key={w.id}
                  widget={w}
                  ground={ground}
                  listWidth={listWidth}
                  homeSize={homeSize}
                  live={live.has(w.id)}
                  observe={observe}
                  sample={sampleSettings?.[w.widgetType]}
                  homeRef={homeRef}
                  panelRef={panelRef}
                  onAdd={onAdd}
                  onDrop={onDrop}
                />
              ))}
            </div>
          </section>
        ))}
      </div>
      {!phone && <p className="border-t border-border pt-2.5 text-[13px] text-muted-foreground">{t("hint")}</p>}
    </div>
  );
}

/** A row that scrolls sideways, by the mouse wheel too; it fades out on the sides where there is more. */
function SideScroller({ label, children }: { label: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState({ before: false, after: false });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const before = el.scrollLeft > 1;
      const after = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
      setMore((prev) => prev.before === before && prev.after === after ? prev : { before, after });
    };
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || Math.abs(e.deltaY) <= Math.abs(e.deltaX) || el.scrollWidth <= el.clientWidth) return;
      e.preventDefault();
      el.scrollLeft += e.deltaY;
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    for (const child of el.children) ro.observe(child);
    measure();
    el.addEventListener("scroll", measure, { passive: true });
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      ro.disconnect();
      el.removeEventListener("scroll", measure);
      el.removeEventListener("wheel", onWheel);
    };
  }, [children]);
  const fade = `linear-gradient(to right, ${more.before ? "transparent" : "#000"}, #000 28px, #000 calc(100% - 28px), ${more.after ? "transparent" : "#000"})`;
  return (
    <div ref={ref} role="group" aria-label={label} className="-mx-1 -mb-1 mt-1 flex gap-1 overflow-x-auto p-1 [scrollbar-width:none]" style={more.before || more.after ? { maskImage: fade } : undefined}>
      {children}
    </div>
  );
}

/** A widget as the home draws it, filling the box it is in; an app's one live, or as its icon and name. */
function WidgetPreview({ widget, live, sample, homeSize, onAutoSize }: {
  widget: GalleryWidget;
  live: boolean;
  sample?: Record<string, unknown>;
  homeSize?: { width: number; height: number };
  onAutoSize?: (size: ReportedSize) => void;
}) {
  const def = widget.appWidgetDef;
  // Only an https address on the app's own origin is framed.
  const url = def ? surfaceEmbedUrl(def.app_url, def.embed_path) : null;
  let content: ReactNode;
  if (def) {
    const plain = (
      <span className="flex h-full flex-col items-center justify-center gap-2 rounded-xl border border-border/40 bg-card/70 p-3 text-center">
        <AppIcon {...appIconProps(widget.source.icon)} size={32} />
        <span className="text-sm font-medium text-foreground">{widget.name}</span>
      </span>
    );
    content = live && url ? <UnifiedEmbed url={url} kind="widget" fill title={widget.name} fallback={plain} className="h-full w-full" /> : plain;
  }
  return (
    <WidgetBody widgetType={widget.widgetType} settings={sample ?? {}} homeSize={homeSize} onAutoSize={onAutoSize}>
      {content}
    </WidgetBody>
  );
}

function DesktopCard({ widget, ground, listWidth, homeSize, live, observe, sample, homeRef, panelRef, onAdd, onDrop }: {
  widget: GalleryWidget;
  ground: CSSProperties;
  listWidth: number;
  homeSize: { width: number; height: number };
  live: boolean;
  observe: (el: HTMLElement | null) => void;
  sample?: Record<string, unknown>;
  homeRef?: RefObject<HTMLElement | null>;
  panelRef?: RefObject<HTMLElement | null>;
  onAdd: (pick: WidgetPick) => void;
  onDrop?: (pick: WidgetPick, x: number, y: number) => void;
}) {
  const t = useTranslations("widgetGallery");
  const meta = getWidgetMeta(widget.widgetType);
  // The widget's own size: its default, then what it reports, as on the home.
  const [size, setSize] = useState<PercentSize>(widget.size);
  const onAutoSize = meta?.autoFit
    ? (reported: ReportedSize) => setSize((now) => fitReported({ positionX: 0, positionY: 0, ...now }, reported, homeSize, { hugs: meta.resize === "scale", scaled: titleScale(sample) !== 1, slack: 0.01 }) ?? now)
    : undefined;
  const real = { width: (size.width / 100) * homeSize.width, height: (size.height / 100) * homeSize.height };
  const { half, scale } = previewPlace(real, listWidth);
  const [ghost, setGhost] = useState<{ x: number; y: number } | null>(null);
  const dragged = useRef(false);
  /** Ends a drag still going on: the card going away (the gallery closed, a search) drops nothing. */
  const endDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => endDrag.current?.(), []);
  const pick: WidgetPick = { widgetType: widget.widgetType, appWidgetDef: widget.appWidgetDef, ...(meta?.autoFit ? { size } : {}) };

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
    <div ref={observe} data-gallery-widget={widget.id} title={widget.description || undefined} className={`relative flex min-w-0 flex-col gap-2 ${half ? "" : "col-span-2"}`}>
      <div
        data-gallery-ground=""
        aria-hidden="true"
        inert
        className="flex flex-1 items-center justify-center overflow-hidden rounded-xl"
        style={{ ...ground, padding: PREVIEW_MARGIN }}
      >
        <div className="relative shrink-0" style={{ width: real.width * scale, height: real.height * scale }}>
          <div className="absolute left-0 top-0 origin-top-left select-none" style={{ width: real.width, height: real.height, transform: scale === 1 ? undefined : `scale(${scale})` }}>
            {/* Not before its scale is known: a widget can't measure itself at none. */}
            {scale > 0 && <WidgetPreview widget={widget} live={live} sample={sample} homeSize={homeSize} onAutoSize={onAutoSize} />}
          </div>
        </div>
      </div>
      <span aria-hidden="true" className="truncate text-[13px] font-medium leading-tight">{widget.name}</span>
      {/* The whole card is the button; what it shows takes no clicks of its own. A finger scrolls the list up and down
          over it and pulls a widget out sideways. */}
      <button
        type="button"
        aria-label={t("addNamed", { name: widget.name })}
        onPointerDown={onPointerDown}
        onClick={(e) => {
          // The click a drag ends with adds nothing. A drag let go over the home ends with none: the next click may be
          // the keyboard's (detail 0), which always counts.
          const dragEnd = dragged.current && e.detail > 0;
          dragged.current = false;
          if (dragEnd) return;
          onAdd(pick);
        }}
        className="absolute inset-0 z-10 scroll-mb-4 scroll-mt-[120px] cursor-grab touch-pan-y rounded-xl outline-primary hover:outline-2 hover:outline-offset-[3px] focus-visible:outline-2 focus-visible:outline-offset-[3px]"
      />
      {ghost && typeof document !== "undefined" && createPortal(
        <div
          aria-hidden="true"
          inert
          className="pointer-events-none fixed z-[120] opacity-95 [filter:drop-shadow(0_10px_24px_rgb(0_0_0/0.25))]"
          style={{ left: ghost.x - real.width / 2, top: ghost.y - real.height / 2, width: real.width, height: real.height }}
        >
          <WidgetPreview widget={widget} live={false} sample={sample} homeSize={homeSize} onAutoSize={meta?.autoFit ? () => {} : undefined} />
        </div>,
        document.body,
      )}
    </div>
  );
}

function PhoneCard({ widget, ground, listWidth, screenWidth, live, observe, sample, onAdd }: {
  widget: GalleryWidget;
  ground: CSSProperties;
  /** The gallery's own width (the sheet less its padding). */
  listWidth: number;
  screenWidth: number;
  live: boolean;
  observe: (el: HTMLElement | null) => void;
  sample?: Record<string, unknown>;
  onAdd: (pick: WidgetPick) => void;
}) {
  const t = useTranslations("widgetGallery");
  const sizes = phoneGallerySizes(widget.widgetType);
  const [size, setSize] = useState(sizes[0]);
  // Drawn at the size the home draws it. The home's grid is a little wider than the sheet's text, so the wallpaper
  // under it reaches over the sheet's padding to both its sides.
  const px = phoneTilePixels(size, phoneHomeGrid(phoneGalleryScreen(screenWidth, listWidth, PHONE_GRID.side), PHONE_GRID));
  return (
    <div ref={observe} data-gallery-widget={widget.id} className="flex flex-col gap-2">
      <div data-gallery-ground="" aria-hidden="true" inert className="-mx-4 flex justify-center overflow-hidden" style={{ ...ground, paddingBlock: PREVIEW_MARGIN }}>
        <div className="shrink-0 select-none" style={{ width: px.width, height: px.height }}>
          <WidgetPreview widget={widget} live={live} sample={sample} />
        </div>
      </div>
      <div className="flex flex-col text-[13px] leading-snug">
        <b className="font-semibold">{widget.name}</b>
        {widget.description && <span className="text-muted-foreground">{widget.description}</span>}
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

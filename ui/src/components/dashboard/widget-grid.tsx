/**
 * Widget Grid
 *
 * Main dashboard layout: on a computer or a tablet the pages of freely placed widgets
 * (desktop-home.tsx), on a phone the phone's own home (phone-home.tsx).
 * Edit home (the brush at the top left on a computer; a hold on the phone) moves, resizes and removes
 * widgets, and opens the two galleries: Add widget and Wallpaper, down the left side on a computer
 * (one at a time, Esc or the pressed button closes it) and from the bottom on a phone. A wallpaper
 * picked in the gallery shows on the home at once; Done saves it, Cancel or Esc puts the saved one back.
 * Layout changes save themselves.
 *
 * Widget positions are stored as percentages (0-100) of their page and converted
 * to pixels at render time, making layouts resolution-independent; each widget
 * also carries the desktop page it is on.
 */

"use client";

import { useState, useRef, useEffect, useCallback, useLayoutEffect, type ReactNode, type RefObject } from "react";
import { Paintbrush, Plus, RotateCcw, Check, Image as ImageIcon } from "lucide-react";
import { useTheme } from "next-themes";
import { useTranslations } from "next-intl";
import { animate, finished } from "@youeye/motion";
import { DesktopHome } from "./desktop-home";
import { pageOf } from "@/lib/hooks/home-pages.mjs";
import {
  HomepageBackground,
  DEFAULT_BACKGROUND,
  type BackgroundConfig,
} from "@/components/backgrounds/homepage-background";
import { normalizeBackground } from "@/components/backgrounds/background-config";
import {
  WallpaperGalleryActions,
  WallpaperGalleryFooter,
  WallpaperGallerySections,
} from "@/components/backgrounds/wallpaper-gallery";
import { openGallery, rebaseGallery, showsFooter, wallpaperToSave, type GalleryState } from "@/components/backgrounds/wallpaper-gallery-state";
import { WIDGET_CATALOG, getWidgetMeta } from "@/components/widgets";
import { WidgetSettingsDialog } from "./widget-settings-dialog";
import { WidgetGallery, type WidgetPick } from "./add-widget-dialog";
import { EDIT_HOME_IDLE, editHomeReducer, type EditHomeAction, type EditHomeState, type HomeGallery, WallpaperSaveTurn } from "./edit-toolbar-state";
import { dropPlace, firstFreePlace, type PlacedBox } from "./widget-gallery-layout";
import { InstallQueueRow } from "./install-queue-row";
import { PhoneHome } from "./phone-home";
import { BottomSheet } from "@/components/layout/bottom-sheet";
import { EDIT_HOME_EVENT, HOME_EDITING_EVENT } from "@/components/layout/mobile-tab-bar";
import type { PhoneHomeLayout } from "@/lib/phone-home";
import type { AppWidgetDef } from "./widget-types";
import { withTitleScale } from "@/components/widgets/title-size";
import { useWidgetText } from "@/components/widgets/widget-text";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";

export interface WidgetData {
  id: string;
  widgetType: string;
  positionX: number;
  positionY: number;
  width: number;
  height: number;
  order: number;
  settings: Record<string, unknown>;
  /** The desktop home's page (0 is the first). */
  page: number;
}

interface WidgetGridProps {
  widgets: WidgetData[];
  username: string;
  initialBackground?: BackgroundConfig;
  /** The phone's own home layout (null until the phone is arranged). */
  initialPhoneHome?: PhoneHomeLayout | null;
  /** The person's uploaded wallpaper photo, for the gallery's Your own section. */
  initialWallpaperPhoto?: string | null;
  /** An admin's home shows the apps being installed ("Your apps", docs/home.md). */
  isAdmin?: boolean;
}

/** A key that names a widget on the phone's home and survives the widgets being saved again (their ids
 *  do not: saving replaces every row). */
const newHomeKey = () => Math.random().toString(36).slice(2, 12);

/** Default layout for the reset button */
const DEFAULT_WIDGETS: Omit<WidgetData, "id">[] = [
  { widgetType: "server-name", positionX: 40, positionY: 18, width: 15, height: 4, settings: {}, order: 0, page: 0 },
  { widgetType: "greeting", positionX: 30, positionY: 32, width: 35, height: 8, settings: {}, order: 1, page: 0 },
  { widgetType: "clock", positionX: 82, positionY: 5, width: 14, height: 6, settings: {}, order: 2, page: 0 },
  { widgetType: "bookmarks", positionX: 25, positionY: 80, width: 45, height: 14, settings: {}, order: 3, page: 0 },
];

type Size = { width: number; height: number };

function asSize(value: unknown): Size | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const width = Number(record.width);
  const height = Number(record.height);
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0
    ? { width, height }
    : undefined;
}

const asText = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

/**
 * Clamp a widget to its app-declared min/max (viewport-percentage units).
 * Built-in widgets read min/max from the catalog meta; app widgets carry their
 * declared bounds in settings (`_minSize`/`_maxSize`, stored on add).
 */
function clampWidgetSize(w: WidgetData, width: number, height: number): Size {
  const meta = getWidgetMeta(w.widgetType);
  const min = (w.settings?._minSize as Size | undefined) ?? meta?.minSize;
  const max = (w.settings?._maxSize as Size | undefined) ?? meta?.maxSize;
  let cw = width;
  let ch = height;
  if (min) { cw = Math.max(min.width, cw); ch = Math.max(min.height, ch); }
  if (max) { cw = Math.min(max.width, cw); ch = Math.min(max.height, ch); }
  return { width: cw, height: ch };
}

/** A widget's declared min and max size (percentages), for the desktop home's resizing. */
function widgetSizeLimits(w: WidgetData): { min?: Size; max?: Size } {
  const meta = getWidgetMeta(w.widgetType);
  return {
    min: (w.settings?._minSize as Size | undefined) ?? meta?.minSize,
    max: (w.settings?._maxSize as Size | undefined) ?? meta?.maxSize,
  };
}

/** How far the side panel (a gallery) reaches into the home on a computer: its left margin, its width and
 *  a gap; the left arrow and the carry edge move past it while it is open. */
const SIDE_PANEL_REACH = (homeWidth: number) => 16 + Math.min(440, homeWidth - 32) + 16;

function usePhoneLayout() {
  const [phone, setPhone] = useState(false);
  useEffect(() => {
    const query = window.matchMedia("(max-width: 640px)");
    const update = () => setPhone(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return phone;
}


/** The side panel a gallery opens in on a computer: under the toolbar, down the left side; it slides
 *  in and out with the sheet spring. */
function SidePanel({ gallery, panelRef, children }: { gallery: HomeGallery | null; panelRef: RefObject<HTMLDivElement | null>; children: (gallery: HomeGallery) => ReactNode }) {
  const [shown, setShown] = useState<HomeGallery | null>(gallery);
  if (gallery && gallery !== shown) setShown(gallery);
  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    if (gallery) {
      animate(el, [{ opacity: 0, transform: "translateX(-24px)" }, { opacity: 1, transform: "none" }], "sheet");
      return;
    }
    const out = animate(el, [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateX(-24px)" }], "sheet", { fill: "forwards" });
    let stopped = false;
    finished(out, () => { if (!stopped) setShown(null); });
    return () => { stopped = true; };
  }, [gallery, panelRef]);
  if (!shown) return null;
  return (
    <div
      ref={panelRef}
      data-no-wallpaper-tap
      className="absolute bottom-4 left-4 top-[68px] z-50 flex w-[min(440px,calc(100%-32px))] flex-col overflow-hidden rounded-2xl border border-border bg-background text-foreground shadow-xl"
      aria-hidden={gallery ? undefined : true}
    >
      {children(shown)}
    </div>
  );
}

export function WidgetGrid({ widgets, username, initialBackground, initialPhoneHome = null, initialWallpaperPhoto = null, isAdmin = false }: WidgetGridProps) {
  const phone = usePhoneLayout();
  const shell = useTranslations("shell");
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === "dark";
  const containerRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [containerSize, setContainerSize] = useState({ width: 0, height: 0 });
  const [edit, setEdit] = useState<EditHomeState>(EDIT_HOME_IDLE);
  /** The desktop page in view (new widgets go there); a reset starts the pages again. */
  const [currentPage, setCurrentPage] = useState(0);
  const [resets, setResets] = useState(0);
  const isEditMode = edit.editing;
  /** The phone's home is being edited (it keeps that state itself and says so). */
  const [phoneEditing, setPhoneEditing] = useState(false);
  const [phoneWallpaperOpen, setPhoneWallpaperOpen] = useState(false);
  const [bgConfig, setBgConfig] = useState<BackgroundConfig>(() => normalizeBackground(initialBackground ?? DEFAULT_BACKGROUND));
  /** The open wallpaper gallery (its draft is on the home), or null. */
  const [gallery, setGallery] = useState<GalleryState | null>(null);
  const [savingWallpaper, setSavingWallpaper] = useState(false);
  const [ownPhoto, setOwnPhoto] = useState<string | null>(initialWallpaperPhoto);
  const [notice, setNotice] = useState<string | null>(null);
  const [settingsWidget, setSettingsWidget] = useState<string | null>(null);
  const saveTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const [appWidgets, setAppWidgets] = useState<AppWidgetDef[]>([]);
  const t = useTranslations('widgetGrid');
  const wallpaperT = useTranslations("wallpaperGallery");
  const widgetT = useTranslations("widgetGallery");
  const text = useWidgetText();
  /** What a widget is called: an app's one by the name its app gives it, once the apps' widgets are known. */
  const nameOf = useCallback((w: Pick<WidgetData, "widgetType" | "settings">) => {
    const app = w.widgetType === "app-widget"
      ? appWidgets.find((aw) => aw.app_id === w.settings?.appId && aw.widget_id === w.settings?.widgetId)
      : undefined;
    return app?.name ?? text.name(w.widgetType);
  }, [appWidgets, text]);

  /** Edit home's toolbar: one gallery at a time; the wallpaper gallery starts from the saved wallpaper
   *  and, closed without Done, puts it back. */
  // Read through refs, so an action run after an await (the wallpaper's save) sees the state as it is then.
  const editRef = useRef(edit);
  const bgRef = useRef(bgConfig);
  const galleryRef = useRef(gallery);
  useLayoutEffect(() => {
    editRef.current = edit;
    bgRef.current = bgConfig;
    galleryRef.current = gallery;
  });
  // Each wallpaper gallery that opens or closes ends the last one's turn: a save still under way stores the
  // wallpaper but neither closes nor locks the gallery after it (WallpaperSaveTurn).
  const [saveTurn] = useState(() => new WallpaperSaveTurn());
  /** The last save sent: the next one waits for it, so saves land in the order they were made. */
  const lastSave = useRef<Promise<void> | null>(null);
  /** The wallpaper the last save sent is storing, until it lands: a gallery opened meanwhile starts from it. */
  const storing = useRef<BackgroundConfig | null>(null);
  const savedWallpaper = useCallback(() => storing.current ?? bgRef.current, []);
  const nextGalleryTurn = useCallback(() => {
    saveTurn.next();
    setSavingWallpaper(false);
  }, [saveTurn]);
  const act = useCallback((action: EditHomeAction) => {
    const now = editRef.current;
    const next = editHomeReducer(now, action);
    if (next.gallery === "wallpaper" && now.gallery !== "wallpaper") {
      nextGalleryTurn();
      setGallery(openGallery(savedWallpaper()));
    }
    if (next.gallery !== "wallpaper" && now.gallery === "wallpaper") {
      nextGalleryTurn();
      setGallery(null);
    }
    editRef.current = next;
    setEdit(next);
  }, [nextGalleryTurn, savedWallpaper]);

  // The phone says when its home is being edited; Edit home from YouEye's sheet starts it on a computer.
  useEffect(() => {
    const onState = (e: Event) => setPhoneEditing(Boolean((e as CustomEvent<{ editing?: boolean }>).detail?.editing));
    window.addEventListener(HOME_EDITING_EVENT, onState);
    return () => window.removeEventListener(HOME_EDITING_EVENT, onState);
  }, []);
  useEffect(() => {
    if (phone) return;
    const onEdit = () => act({ type: "start" });
    window.addEventListener(EDIT_HOME_EVENT, onEdit);
    return () => window.removeEventListener(EDIT_HOME_EVENT, onEdit);
  }, [phone, act]);

  // The home switched between the phone and computer layouts (a phone turned, a window resized): the
  // wallpaper gallery's sheet or side panel belonged to the old layout, so cancel it (the home shows the
  // saved wallpaper again) and leave editing, rather than keep an unsaved pick with no Done or Cancel.
  // A save already under way still stores the wallpaper (its turn has ended). Before the layout is painted,
  // so the old pick never shows on the new layout; the first measurement (a phone starts out as a computer
  // until the screen is measured) finds nothing open and only takes note.
  const layoutRef = useRef(phone);
  useLayoutEffect(() => {
    if (layoutRef.current === phone) return;
    layoutRef.current = phone;
    if (!editRef.current.editing && galleryRef.current === null) return;
    nextGalleryTurn();
    setPhoneWallpaperOpen(false);
    setGallery(null);
    act({ type: "layout" });
  }, [phone, act, nextGalleryTurn]);

  // Esc closes the open gallery, then leaves editing (a computer; the phone's sheets close themselves).
  useEffect(() => {
    if (phone || !isEditMode || settingsWidget) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      act({ type: "escape" });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [phone, isEditMode, settingsWidget, act]);

  // A short notice ("Clock added"), gone after a moment.
  useEffect(() => {
    if (!notice) return;
    const id = setTimeout(() => setNotice(null), 2600);
    return () => clearTimeout(id);
  }, [notice]);

  // Fetch app-provided widgets from the single surfaces source when editing starts (on a computer or
  // on the phone).
  const wantsAppWidgets = isEditMode || phoneEditing;
  useEffect(() => {
    if (!wantsAppWidgets) return;
    fetch("/api/v1/apps/surfaces")
      .then((r) => r.json())
      .then((data) => {
        const widgetsFromSurfaces: AppWidgetDef[] = (Array.isArray(data.surfaces) ? data.surfaces : [])
          .filter((surface: Record<string, unknown>) =>
            surface.kind === "widget" &&
            surface.placement === "dashboard" &&
            typeof surface.surface_id === "string" &&
            typeof surface.embed_path === "string"
          )
          .map((surface: Record<string, unknown>) => ({
            id: String(surface.id ?? `${surface.app_id}:${surface.surface_id}`),
            widget_id: String(surface.surface_id),
            name: String(surface.name ?? surface.surface_id),
            description: typeof surface.description === "string" ? surface.description : "",
            app_url: typeof surface.app_url === "string" ? surface.app_url : null,
            embed_path: String(surface.embed_path),
            default_size: asSize(surface.default_size) ?? { width: 25, height: 12 },
            min_size: asSize(surface.min_size),
            max_size: asSize(surface.max_size),
            app_id: String(surface.app_id),
            app_name: String(surface.app_name ?? surface.app_id),
            icon: asText(surface.icon),
            icon_dark: asText(surface.icon_dark),
            category: asText(surface.category),
            custom_name: asText(surface.custom_name),
            custom_icon_url: asText(surface.custom_icon_url),
          }));
        setAppWidgets(widgetsFromSurfaces);
      })
      .catch(() => setAppWidgets([]));
  }, [wantsAppWidgets]);

  // Local widget state (editable). Every widget gets a home key once (see newHomeKey).
  const missingHomeKey = useRef(widgets.some((w) => typeof w.settings?.homeKey !== "string"));
  const [localWidgets, setLocalWidgets] = useState<WidgetData[]>(() =>
    widgets.map((w) => {
      const settings = typeof w.settings?.homeKey === "string" ? w.settings : { ...w.settings, homeKey: w.id };
      const page = pageOf(w);
      if (w.widgetType === "greeting") {
        return { ...w, page, settings: { ...settings, name: username } };
      }
      return { ...w, page, settings };
    })
  );

  // Track container size for percent<->pixel conversion
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) {
        setContainerSize({
          width: entry.contentRect.width,
          height: entry.contentRect.height,
        });
      }
    });

    observer.observe(el);
    return () => observer.disconnect();
  }, [phone]);

  // Auto-save widgets after changes (debounced)
  const saveWidgets = useCallback((widgetData: WidgetData[]) => {
    if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
    saveTimeoutRef.current = setTimeout(async () => {
      try {
        await fetch("/api/v1/widgets", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            widgets: widgetData.map((w) => ({
              widgetType: w.widgetType,
              positionX: w.positionX,
              positionY: w.positionY,
              width: w.width,
              height: w.height,
              settings: w.widgetType === "greeting"
                ? Object.fromEntries(Object.entries(w.settings).filter(([key]) => key !== "name"))
                : w.settings,
              order: w.order,
              page: w.page,
            })),
          }),
        });
      } catch (err) {
        console.error("Failed to save widgets:", err);
      }
    }, 800);
  }, []);

  useEffect(() => {
    if (missingHomeKey.current && localWidgets.length) {
      missingHomeKey.current = false;
      saveWidgets(localWidgets);
    }
  }, [localWidgets, saveWidgets]);

  // The wallpaper gallery on the phone: a sheet over the lower part of the home.
  const openPhoneWallpaper = useCallback(() => {
    nextGalleryTurn();
    setGallery(openGallery(savedWallpaper()));
    setPhoneWallpaperOpen(true);
  }, [nextGalleryTurn, savedWallpaper]);
  const closeWallpaperGallery = useCallback(() => {
    if (phone) {
      nextGalleryTurn();
      setPhoneWallpaperOpen(false);
      setGallery(null);
    } else {
      act({ type: "close" });
    }
  }, [phone, act, nextGalleryTurn]);

  /** Done in the wallpaper gallery: one PUT when the wallpaper changed, then close. */
  // While Done saves, the gallery takes no new picks: what is saved is what the person sees.
  const changeGallery = useCallback((update: (s: GalleryState) => GalleryState) => {
    if (saveTurn.busy) return;
    setGallery((s) => (s ? update(s) : s));
  }, [saveTurn]);

  const saveWallpaper = useCallback(async () => {
    if (!gallery || saveTurn.busy) return;
    const next = wallpaperToSave(gallery);
    if (!next) { closeWallpaperGallery(); return; }
    const turn = saveTurn.begin();
    if (turn === null) return;
    setSavingWallpaper(true);
    const before = lastSave.current;
    const put = (async () => {
      if (before) await before;
      const response = await fetch("/api/v1/settings/background", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(next),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    })();
    lastSave.current = put.catch(() => undefined);
    storing.current = next;
    try {
      await put;
      bgRef.current = normalizeBackground(next);
      setBgConfig(bgRef.current);
      if (saveTurn.owns(turn)) closeWallpaperGallery();
    } catch (err) {
      console.error("Failed to save the wallpaper:", err);
      setNotice(wallpaperT("saveFailed"));
      // A gallery opened since started from this wallpaper, which was not stored: from the stored one now
      // (unless a later save is storing another, which that gallery started from).
      if (!saveTurn.owns(turn) && storing.current === next) setGallery((s) => (s ? rebaseGallery(s, bgRef.current) : s));
    } finally {
      if (storing.current === next) storing.current = null;
      if (saveTurn.finish(turn)) setSavingWallpaper(false);
    }
  }, [gallery, saveTurn, closeWallpaperGallery, wallpaperT]);

  // Widget manipulation callbacks
  const handlePositionChange = useCallback(
    (id: string, x: number, y: number) => {
      setLocalWidgets((prev) => {
        const next = prev.map((w) =>
          w.id === id ? { ...w, positionX: x, positionY: y } : w
        );
        saveWidgets(next);
        return next;
      });
    },
    [saveWidgets]
  );

  const handleSizeChange = useCallback(
    (id: string, width: number, height: number) => {
      setLocalWidgets((prev) => {
        const next = prev.map((w) => {
          if (w.id !== id) return w;
          // Honor the widget's declared min/max bounds on every resize.
          const clamped = clampWidgetSize(w, width, height);
          return { ...w, width: clamped.width, height: clamped.height };
        });
        saveWidgets(next);
        return next;
      });
    },
    [saveWidgets]
  );

  /** Moved, resized or carried to another page on the desktop home; the size held to its declared bounds, a title's
   *  size (`titleScale`) kept with the box it needs. */
  const handleBoxChange = useCallback(
    (id: string, { titleScale, ...box }: Partial<Pick<WidgetData, "positionX" | "positionY" | "width" | "height" | "page">> & { titleScale?: number }) => {
      setLocalWidgets((prev) => {
        const next = prev.map((w) => {
          if (w.id !== id) return w;
          const moved = { ...w, ...box, ...(titleScale !== undefined ? { settings: withTitleScale(w.settings, titleScale) } : {}) };
          if (box.width === undefined && box.height === undefined) return moved;
          const clamped = clampWidgetSize(w, moved.width, moved.height);
          return { ...moved, width: clamped.width, height: clamped.height };
        });
        saveWidgets(next);
        return next;
      });
    },
    [saveWidgets]
  );

  /** Every widget at once, from the latest ones (the desktop's empty pages closed up). */
  const handleWidgetsReplace = useCallback(
    (update: (latest: WidgetData[]) => WidgetData[]) => {
      setLocalWidgets((prev) => {
        const next = update(prev);
        saveWidgets(next);
        return next;
      });
    },
    [saveWidgets]
  );

  const handleRemove = useCallback(
    (id: string) => {
      setLocalWidgets((prev) => {
        const next = prev.filter((w) => w.id !== id);
        saveWidgets(next);
        return next;
      });
    },
    [saveWidgets]
  );

  /** The open gallery and the toolbar above it, in percent of the home: a widget added by a click lands beside them. */
  const coveredHome = useCallback((): PlacedBox[] => {
    const home = containerRef.current?.getBoundingClientRect();
    const panel = panelRef.current?.getBoundingClientRect();
    if (!home || !panel || home.width <= 0 || panel.width <= 0) return [];
    const right = ((panel.right - home.left) / home.width) * 100;
    return right > 0 ? [{ positionX: 0, positionY: 0, width: Math.min(100, right), height: 100 }] : [];
  }, []);

  /** Adds a widget from the gallery: where it was dropped, else at the first free place on the page shown
   *  (a computer), at the size picked (a phone). */
  const handleAddWidget = useCallback(
    (pick: WidgetPick, drop?: { x: number; y: number }) => {
      const { widgetType, appWidgetDef } = pick;
      const meta = getWidgetMeta(widgetType);
      // App manifests declare default_size directly in viewport percentages (0-100).
      // Built-in widgets use WIDGET_CATALOG defaultSize (also in percentages).
      // A widget that fits itself to its content comes with the size it had in the gallery.
      const defaultW = pick.size?.width ?? appWidgetDef?.default_size?.width
        ?? (meta?.defaultSize.width ?? 25);
      const defaultH = pick.size?.height ?? appWidgetDef?.default_size?.height
        ?? (meta?.defaultSize.height ?? 12);
      const settings: Record<string, unknown> = widgetType === "greeting"
        ? { name: username, homeKey: newHomeKey() }
        : widgetType === "app-widget" && appWidgetDef
          ? {
              homeKey: newHomeKey(),
              appId: appWidgetDef.app_id,
              widgetId: appWidgetDef.widget_id,
              // Persist the app's declared bounds so resize can clamp later.
              ...(appWidgetDef.min_size ? { _minSize: appWidgetDef.min_size } : {}),
              ...(appWidgetDef.max_size ? { _maxSize: appWidgetDef.max_size } : {}),
            }
          : { homeKey: newHomeKey() };
      if (pick.phoneSize) settings.phoneSize = pick.phoneSize;
      const newWidget: WidgetData = {
        id: `temp-${Date.now()}`,
        widgetType,
        positionX: 0,
        positionY: 0,
        width: defaultW,
        height: defaultH,
        order: 0,
        settings,
        // On the page in view (the phone shows every widget on its own home).
        page: phone ? 0 : currentPage,
      };
      // Arrive at the declared default, but never outside the declared bounds.
      const clampedDefault = clampWidgetSize(newWidget, defaultW, defaultH);
      newWidget.width = clampedDefault.width;
      newWidget.height = clampedDefault.height;
      const covered = drop ? [] : coveredHome();
      setLocalWidgets((prev) => {
        const place = drop ? dropPlace(drop.x, drop.y, newWidget) : firstFreePlace(prev.filter((w) => pageOf(w) === newWidget.page), newWidget, covered);
        const next = [...prev, { ...newWidget, ...place, order: prev.length }];
        saveWidgets(next);
        return next;
      });
      setNotice(widgetT("added", { name: appWidgetDef?.name ?? text.name(widgetType) }));
    },
    [username, saveWidgets, widgetT, text, coveredHome, phone, currentPage]
  );

  const handleReset = useCallback(() => {
    const resetWidgets: WidgetData[] = DEFAULT_WIDGETS.map((w, i) => ({
      ...w,
      id: `reset-${Date.now()}-${i}`,
      settings: w.widgetType === "greeting" ? { ...w.settings, name: username, homeKey: newHomeKey() } : { ...w.settings, homeKey: newHomeKey() },
    }));
    setLocalWidgets(resetWidgets);
    saveWidgets(resetWidgets);
    // Everything back on one page.
    setResets((n) => n + 1);
    setCurrentPage(0);
  }, [username, saveWidgets]);

  const handleSettingsChange = useCallback(
    (newSettings: Record<string, unknown>) => {
      if (!settingsWidget) return;
      setLocalWidgets((prev) => {
        const next = prev.map((w) =>
          w.id === settingsWidget
            ? { ...w, settings: { ...w.settings, ...newSettings } }
            : w
        );
        saveWidgets(next);
        return next;
      });
    },
    [settingsWidget, saveWidgets]
  );

  const settingsWidgetData = settingsWidget
    ? localWidgets.find((w) => w.id === settingsWidget)
    : null;

  // What the home shows: the wallpaper picked in the open gallery, else the saved one.
  const shownBackground = gallery ? gallery.draft : bgConfig;
  const builtInWidgets = WIDGET_CATALOG.filter((w) => w.category === "built-in");
  const sampleSettings = { greeting: { name: username } };

  const wallpaperSections = gallery && (
    <WallpaperGallerySections state={gallery} onChange={changeGallery} isDark={isDark} ownImageUrl={ownPhoto} onOwnImage={setOwnPhoto} isAdmin={isAdmin} />
  );
  const wallpaperFooter = gallery && showsFooter(gallery) && (
    <WallpaperGalleryFooter state={gallery} onChange={changeGallery} />
  );
  const wallpaperActions = (
    <WallpaperGalleryActions onCancel={closeWallpaperGallery} onDone={() => void saveWallpaper()} saving={savingWallpaper} />
  );

  const editButton = (
    <Button
      variant="outline"
      size="icon"
      aria-label={shell('editHome')}
      title={shell('editHome')}
      className="size-11 rounded-lg border-border bg-card/90 shadow-sm backdrop-blur-xl hover:bg-card sm:size-9"
      onClick={() => act({ type: "start" })}
    >
      <Paintbrush className="h-4 w-4" />
    </Button>
  );

  const noticeLayer = notice && (
    <div role="status" className="pointer-events-none fixed left-1/2 top-[72px] z-[130] -translate-x-1/2 rounded-xl bg-foreground px-4 py-2.5 text-sm text-background shadow-lg max-[640px]:bottom-[calc(92px+env(safe-area-inset-bottom))] max-[640px]:top-auto">
      {notice}
    </div>
  );

  const settingsDialog = settingsWidgetData && (
    <WidgetSettingsDialog
      open={!!settingsWidget}
      onOpenChange={(open) => { if (!open) setSettingsWidget(null); }}
      widgetType={settingsWidgetData.widgetType}
      widgetName={nameOf(settingsWidgetData)}
      profileName={username}
      currentSettings={settingsWidgetData.settings}
      onSave={handleSettingsChange}
    />
  );

  if (phone) {
    return (
      <div className="relative min-h-full w-full" ref={containerRef}>
        <div className="fixed inset-0 -z-0" aria-hidden="true"><HomepageBackground config={shownBackground} /></div>
        <PhoneHome
          widgets={localWidgets}
          initialLayout={initialPhoneHome}
          renderWidgetGallery={(close) => (
            <WidgetGallery
              builtInWidgets={builtInWidgets}
              appWidgets={appWidgets}
              sampleSettings={sampleSettings}
              phone
              homeSize={containerSize}
              homeRef={containerRef}
              wallpaper={shownBackground}
              isDark={isDark}
              onAdd={(pick) => { handleAddWidget(pick); close(); }}
            />
          )}
          onOpenWallpaper={openPhoneWallpaper}
          wallpaperOpen={phoneWallpaperOpen}
          onOpenSettings={setSettingsWidget}
          nameOf={nameOf}
          isAdmin={isAdmin}
        />
        <BottomSheet
          open={phoneWallpaperOpen && !!gallery}
          onClose={closeWallpaperGallery}
          title={wallpaperT("title")}
          closeLabel={wallpaperT("cancel")}
          height="58dvh"
          dim={false}
          headerAction={wallpaperActions}
          footer={wallpaperFooter || undefined}
        >
          {wallpaperSections}
        </BottomSheet>
        {settingsDialog}
        {noticeLayer}
      </div>
    );
  }

  return (
    <div className="relative w-full h-full" ref={containerRef}>
      {/* Background layer */}
      <HomepageBackground config={shownBackground} />

      {/* Pages of widgets, the side arrows and what moves between them */}
      <DesktopHome
        key={resets}
        widgets={localWidgets}
        editing={isEditMode}
        onEditingChange={(editing) => act({ type: editing ? "start" : "done" })}
        onBoxChange={handleBoxChange}
        onWidgetsReplace={handleWidgetsReplace}
        onPositionChange={handlePositionChange}
        onSizeChange={handleSizeChange}
        onRemove={handleRemove}
        onSettingsOpen={setSettingsWidget}
        onAddWidget={() => act({ type: "open", gallery: "widgets" })}
        onPageChange={setCurrentPage}
        sizeLimits={widgetSizeLimits}
        nameOf={nameOf}
        account={username}
        leftReach={edit.gallery ? SIDE_PANEL_REACH(containerSize.width) : 0}
      />

      {/* The apps being installed, in a corner over the widgets; gone while editing. */}
      <InstallQueueRow isAdmin={isAdmin} variant="desktop" hidden={isEditMode} />

      {/* Edit mode controls — top-left under navbar */}
      <div className="absolute top-4 left-4 z-50">
        {isEditMode ? (
          <div role="toolbar" data-home-editing="" data-no-wallpaper-tap aria-label={shell("editHome")} className="flex items-center gap-0.5 rounded-xl border border-border bg-card/95 p-1 shadow-lg backdrop-blur-xl">
            <Button
              variant="ghost"
              size="sm"
              aria-pressed={edit.gallery === "widgets"}
              onClick={() => act({ type: "toggle", gallery: "widgets" })}
              className="gap-1.5 aria-pressed:bg-primary/10 aria-pressed:font-semibold aria-pressed:text-primary"
            >
              <Plus className="h-4 w-4" />
              {t('addWidget')}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              aria-pressed={edit.gallery === "wallpaper"}
              onClick={() => act({ type: "toggle", gallery: "wallpaper" })}
              className="gap-1.5 aria-pressed:bg-primary/10 aria-pressed:font-semibold aria-pressed:text-primary"
            >
              <ImageIcon className="h-4 w-4" />
              {t('wallpaper')}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={handleReset}
              className="gap-1.5 text-destructive hover:text-destructive"
            >
              <RotateCcw className="h-4 w-4" />
              {t('reset')}
            </Button>

            <Separator orientation="vertical" className="mx-1 h-5" />

            <Button
              size="sm"
              onClick={() => act({ type: "done" })}
              className="gap-1.5"
            >
              <Check className="h-4 w-4" />
              {t('done')}
            </Button>
          </div>
        ) : (
          editButton
        )}
      </div>

      {/* The open gallery, down the left side under the toolbar; the home stays in view to the right. */}
      <SidePanel gallery={edit.gallery} panelRef={panelRef}>
        {(open) => open === "wallpaper" ? (
          <>
            <div className="flex shrink-0 items-center gap-2 border-b border-border py-2.5 pl-5 pr-3">
              <h2 className="flex-1 text-[17px] font-semibold">{wallpaperT("title")}</h2>
              {wallpaperActions}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pb-5">{wallpaperSections}</div>
            {wallpaperFooter && <div className="shrink-0 border-t border-border px-5 py-3">{wallpaperFooter}</div>}
          </>
        ) : (
          <>
            <div className="flex shrink-0 items-center gap-2 border-b border-border py-2.5 pl-5 pr-3">
              <h2 className="flex-1 text-[17px] font-semibold">{widgetT("title")}</h2>
              <Button size="sm" onClick={() => act({ type: "close" })}>{t("done")}</Button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pb-4">
              <WidgetGallery
                builtInWidgets={builtInWidgets}
                appWidgets={appWidgets}
                sampleSettings={sampleSettings}
                phone={false}
                homeSize={containerSize}
                homeRef={containerRef}
                panelRef={panelRef}
                wallpaper={shownBackground}
                isDark={isDark}
                onAdd={(pick) => handleAddWidget(pick)}
                onDrop={(pick, x, y) => handleAddWidget(pick, { x, y })}
              />
            </div>
          </>
        )}
      </SidePanel>

      {settingsDialog}
      {noticeLayer}
    </div>
  );
}

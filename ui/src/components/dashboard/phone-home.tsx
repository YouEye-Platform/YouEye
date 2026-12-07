"use client";

/**
 * PhoneHome — the home screen on a phone: pages of apps and widgets you swipe between, on one 4-column
 * grid, with Home's own bar.
 *
 * - Apps are the person's apps (the app list's order); widgets are the same widgets as the desktop home,
 *   each at a phone size: small (2×2), medium (4×2) or large (4×4), a few also as a strip (4×1).
 * - Every tile has its own place on its page, so there can be room anywhere. A flick always changes
 *   page. Hold anything (or Edit home in YouEye's sheet) to edit and pick it up; while editing, a
 *   shorter hold picks something up. Drag it where it should go: when it rests over a place, the tiles
 *   in the way move along (animated) to the next free places; hold it at the screen's edge to carry it
 *   to the next page. × takes it off home (a widget stays on the desktop home; both can be put back).
 *   A widget's corner handle resizes it: drag it and the widget snaps to the nearest size it comes in
 *   while the others make room (a tap on the handle, or Enter, steps to the next size). Add puts
 *   widgets on. Done, or a tap on an empty spot, leaves.
 * - The layout is the phone's own (user settings `phoneHome`, /api/v1/home/phone), so the desktop
 *   layout is never moved by it; it is saved once a tile is dropped. A tile that no longer fits a
 *   smaller screen moves to the next free place, or the next page.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { useTranslations } from "next-intl";
import { Check, Image as ImageIcon, MoveDiagonal2, Plus, RotateCcw, Settings2, Undo2, X } from "lucide-react";
import { AppIcon } from "@/components/layout/app-drawer";
import { appState } from "@/components/layout/app-state";
import { BottomSheet } from "@/components/layout/bottom-sheet";
import { EDIT_HOME_EVENT, HOME_EDITING_EVENT } from "@/components/layout/mobile-tab-bar";
import { FLOATING_BAR_CLASS } from "@/components/layout/tab-parts";
import { WidgetContainer } from "./widget-container";
import { getWidgetMeta } from "@/components/widgets";
import {
  PHONE_COLS as COLS,
  addTile,
  dropEmptyPages,
  moveTile,
  nearestSize,
  homePages,
  loadHomeApps,
  removeTile,
  resizeTile,
  spanOf,
  type PhoneHomeLayout,
  type PhoneHomePages,
  type PhoneHomeSpot,
  type PhoneHomeTarget,
  type PhoneTileSize,
  type SpanOf,
} from "@/lib/phone-home";
import type { WidgetData } from "./widget-grid";

interface HomeApp {
  id: string;
  name: string;
  icon: string | null;
  custom_icon_url: string | null;
  url: string | null;
  status: string | null;
  order: number;
  pinned?: boolean;
  launcher_visible?: boolean;
}

type Item =
  | { key: string; kind: "app"; size: PhoneTileSize; app: HomeApp | null }
  | { key: string; kind: "widget"; size: PhoneTileSize; widget: WidgetData };

/** A tile picked up: where the finger is, where on the tile it holds it, the pages as they were when
 *  it was picked up, and the place it would go (once it has rested over one). */
interface Drag {
  key: string;
  x: number;
  y: number;
  dx: number;
  dy: number;
  w: number;
  h: number;
  base: PhoneHomePages;
  target: PhoneHomeTarget | null;
}

const ROW = 86;
const ROW_GAP = 14;
const COL_GAP = 10;
/** The pages' side padding (px-4) and the room above the grid. */
const SIDE = 16;
const TOP = 20;
/** Holding this long while browsing starts editing and picks the tile up. */
const LONG_PRESS_MS = 450;
/** While editing, a shorter hold picks a tile up; a flick before it still changes page. */
const EDIT_HOLD_MS = 180;
/** A finger that moves further than this is flicking or scrolling, not holding. */
const MOVE_SLOP = 8;
/** How long a dragged tile rests over a place before the others make room, so they do not flap. */
const DWELL_MS = 150;
/** Held this close to the screen's side for this long, a dragged tile goes to the page beyond. */
const EDGE_PX = 40;
const EDGE_HOLD_MS = 400;

/** The sizes a widget may take on the phone (small 2×2, medium 4×2, large 4×4; a strip 4×1 for the
 *  ones that read as a line); the first is where it starts. */
function widgetSizes(type: string): PhoneTileSize[] {
  switch (type) {
    case "server-name": return ["4x1"];
    case "greeting": return ["4x1", "4x2"];
    case "clock": return ["2x2", "4x1", "4x2"];
    case "bookmarks": return ["4x2", "4x4", "2x2"];
    default: return ["4x2", "2x2", "4x4"];
  }
}

export const widgetKey = (w: WidgetData) => `w:${typeof w.settings?.homeKey === "string" ? w.settings.homeKey : w.id}`;

/** A widget being resized by its corner handle: where the finger started, the sizes it comes in, the
 *  pages as they were, and the size it would take now. */
interface Sizing {
  key: string;
  x: number;
  y: number;
  from: PhoneTileSize;
  allowed: PhoneTileSize[];
  base: PhoneHomePages;
  size: PhoneTileSize;
  moved: boolean;
}

const sameTarget = (a: PhoneHomeTarget | null, b: PhoneHomeTarget | null) =>
  !!a && !!b && a.page === b.page && a.row === b.row && a.col === b.col;

export function PhoneHome({
  widgets,
  initialLayout,
  onOpenAddWidget,
  onOpenBackground,
  onOpenSettings,
}: {
  widgets: WidgetData[];
  initialLayout: PhoneHomeLayout | null;
  onOpenAddWidget: () => void;
  onOpenBackground: () => void;
  onOpenSettings: (widgetId: string) => void;
}) {
  const t = useTranslations("phoneHome");
  const shell = useTranslations("shell");
  const [apps, setApps] = useState<HomeApp[] | null>(null);
  const [layout, setLayout] = useState<PhoneHomeLayout | null>(initialLayout);
  const [editing, setEditing] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [rows, setRows] = useState(6);
  const [gridW, setGridW] = useState(0);
  const [page, setPage] = useState(0);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [sizing, setSizing] = useState<Sizing | null>(null);
  /** A dropped tile, drawn this far from its place for a frame, then left to glide in. */
  const [landing, setLanding] = useState<{ key: string; dx: number; dy: number } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const pagesRef = useRef<HTMLDivElement>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** A finger (or button) held down that has not yet become a drag. */
  const press = useRef<{ timer: ReturnType<typeof setTimeout>; x: number; y: number } | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const sizingRef = useRef<Sizing | null>(null);
  /** The handle was dragged, so the click that follows is not a tap on it. */
  const sizedByDrag = useRef(false);
  const aimed = useRef<{ target: PhoneHomeTarget; timer: ReturnType<typeof setTimeout> } | null>(null);
  const edge = useRef<{ side: -1 | 1; timer: ReturnType<typeof setTimeout> } | null>(null);
  const finger = useRef<{ x: number; y: number } | null>(null);
  const scrollTo = useRef<number | null>(null);
  const suppressClick = useRef(false);

  // The person's apps, in the app list's order. A failed request leaves them unknown (saved app tiles
  // stay where they are) and is tried again a little later.
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const delays = [2000, 6000, 15000, 30000];
    const load = async (attempt: number) => {
      const loaded = await loadHomeApps<HomeApp>(() => fetch("/api/v1/apps/drawer"));
      if (stopped) return;
      if (loaded) setApps(loaded);
      else if (attempt < delays.length) timer = setTimeout(() => void load(attempt + 1), delays[attempt]);
    };
    void load(0);
    return () => { stopped = true; if (timer) clearTimeout(timer); };
  }, []);

  // How many rows of the grid fit on a page: the pages' own height (the screen less the dots and the
  // bar's room, safe area included), less the space above the grid; and how wide the grid is.
  useEffect(() => {
    const el = pagesRef.current;
    if (!el) return;
    const measure = () => {
      const fit = Math.floor((el.clientHeight - TOP + ROW_GAP) / (ROW + ROW_GAP));
      setRows(Math.max(3, fit));
      setGridW(Math.max(0, el.clientWidth - 2 * SIDE));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Edit home from YouEye's sheet; the bar steps aside while editing.
  useEffect(() => {
    const onEdit = () => setEditing(true);
    window.addEventListener(EDIT_HOME_EVENT, onEdit);
    return () => window.removeEventListener(EDIT_HOME_EVENT, onEdit);
  }, []);
  useEffect(() => {
    window.dispatchEvent(new CustomEvent(HOME_EDITING_EVENT, { detail: { editing } }));
    if (!editing) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !addOpen) setEditing(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editing, addOpen]);
  useEffect(() => () => { window.dispatchEvent(new CustomEvent(HOME_EDITING_EVENT, { detail: { editing: false } })); }, []);

  const widgetByKey = useMemo(() => new Map(widgets.map((w) => [widgetKey(w), w])), [widgets]);
  const appByKey = useMemo(() => new Map((apps ?? []).map((a) => [`a:${a.id}`, a])), [apps]);

  const sizeOf = useCallback((key: string): PhoneTileSize => {
    const widget = widgetByKey.get(key);
    if (!widget) return "1x1";
    const allowed = widgetSizes(widget.widgetType);
    const saved = layout?.sizes[key];
    if (!saved) return allowed[0];
    // A size this widget does not come in (saved before, or by another version): the nearest it does.
    return allowed.includes(saved) ? saved : nearestSize(allowed, spanOf(saved).w, spanOf(saved).h);
  }, [widgetByKey, layout]);
  const spanFn: SpanOf = useCallback((key) => spanOf(sizeOf(key)), [sizeOf]);

  /** The saved pages as this screen shows them, plus what is new since (a widget added: the first free
   *  room on the first page; an app installed: the first free place on the last page), less what no
   *  longer exists. Without a saved layout: the widgets in the desktop's reading order, then every app,
   *  from the top. */
  const settled: PhoneHomePages = useMemo(() => {
    const reading = [...widgets].sort((a, b) => a.positionY - b.positionY || a.positionX - b.positionX).map(widgetKey);
    const appKeys = apps === null ? null : [...apps]
      .sort((a, b) => Number(b.pinned ?? false) - Number(a.pinned ?? false) || a.order - b.order)
      .map((a) => `a:${a.id}`);
    return homePages(layout, reading, appKeys, spanFn, rows);
  }, [layout, widgets, apps, spanFn, rows]);

  /** What the screen shows: while dragging, the pages with the tile where it would go (and room for a
   *  new page past the last); while resizing, the widget at the size it would take. */
  const shown: PhoneHomePages = useMemo(() => {
    if (sizing) {
      const span: SpanOf = (k) => (k === sizing.key ? spanOf(sizing.size) : spanFn(k));
      return resizeTile(sizing.base, sizing.key, span, rows);
    }
    if (!drag) return settled;
    const pages = drag.target ? moveTile(drag.base, drag.key, drag.target, spanFn, rows) : drag.base.map((p) => [...p]);
    if (pages[pages.length - 1].length) pages.push([]);
    return pages;
  }, [drag, sizing, settled, spanFn, rows]);

  const toItem = useCallback((key: string): Item | null => {
    if (key.startsWith("a:")) return { key, kind: "app", size: "1x1", app: appByKey.get(key) ?? null };
    const widget = widgetByKey.get(key);
    return widget ? { key, kind: "widget", size: sizing?.key === key ? sizing.size : sizeOf(key), widget } : null;
  }, [appByKey, widgetByKey, sizeOf, sizing]);

  const persist = useCallback((next: PhoneHomeLayout) => {
    setLayout(next);
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      fetch("/api/v1/home/phone", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(next) }).catch(() => {});
    }, 600);
  }, []);

  /** Save these pages, every widget's size with them (so its place reads back the same). */
  const save = useCallback((pages: PhoneHomePages, extra?: { sizes?: Record<string, PhoneTileSize>; hidden?: string[] }) => {
    const sizes: Record<string, PhoneTileSize> = { ...(layout?.sizes ?? {}) };
    for (const p of pages) for (const s of p) if (widgetByKey.has(s.key)) sizes[s.key] = sizeOf(s.key);
    persist({ version: 2, pages: dropEmptyPages(pages), sizes: { ...sizes, ...(extra?.sizes ?? {}) }, hidden: extra?.hidden ?? layout?.hidden ?? [] });
  }, [layout, widgetByKey, sizeOf, persist]);

  const pageCount = shown.length;
  const goTo = useCallback((index: number, behavior: ScrollBehavior = "smooth") => {
    const el = pagesRef.current;
    if (!el) return;
    el.scrollTo({ left: index * el.clientWidth, behavior });
  }, []);

  // What the pointer listeners (set once) need from the latest render.
  const live = useRef({ settled, spanFn, rows, gridW, pageCount, save, goTo });
  useEffect(() => { live.current = { settled, spanFn, rows, gridW, pageCount, save, goTo }; });

  // ── Picking up and dragging ─────────────────────────────────────────────────────────────────────
  const cancelPress = () => { if (press.current) { clearTimeout(press.current.timer); press.current = null; } };

  const startDrag = (key: string, target: HTMLElement) => {
    const r = target.getBoundingClientRect();
    const { x, y } = finger.current ?? { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    suppressClick.current = true;
    window.getSelection()?.removeAllRanges();
    const d: Drag = { key, x, y, dx: x - r.left, dy: y - r.top, w: r.width, h: r.height, base: live.current.settled, target: null };
    dragRef.current = d;
    setDrag(d);
    setEditing(true);
    navigator.vibrate?.(10);
  };

  /** A hold picks a tile up (and, while browsing, starts editing); moving first is a flick, left to
   *  the pages. */
  const onTilePointerDown = (key: string) => (e: ReactPointerEvent<HTMLElement>) => {
    if (e.button > 0 || dragRef.current || (e.target as HTMLElement).closest("[data-cell-action]")) return;
    e.stopPropagation();
    cancelPress();
    const target = e.currentTarget;
    finger.current = { x: e.clientX, y: e.clientY };
    press.current = { x: e.clientX, y: e.clientY, timer: setTimeout(() => { press.current = null; startDrag(key, target); }, editing ? EDIT_HOLD_MS : LONG_PRESS_MS) };
  };

  /** Holding an empty spot starts editing too; tapping one while editing leaves. */
  const onEmptyPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.button > 0 || editing || dragRef.current) return;
    cancelPress();
    press.current = { x: e.clientX, y: e.clientY, timer: setTimeout(() => { press.current = null; suppressClick.current = true; setEditing(true); navigator.vibrate?.(10); }, LONG_PRESS_MS) };
  };

  // Each press starts afresh: a click after a drag or a hold is not a tap.
  const onRootPointerDownCapture = () => { if (!dragRef.current && !sizingRef.current) { suppressClick.current = false; sizedByDrag.current = false; } };

  /** The corner handle: dragging it resizes the widget (see the pointer listeners below). */
  const onHandlePointerDown = (item: Item) => (e: ReactPointerEvent<HTMLElement>) => {
    if (item.kind !== "widget" || e.button > 0 || dragRef.current || sizingRef.current) return;
    e.stopPropagation();
    cancelPress();
    window.getSelection()?.removeAllRanges();
    const s: Sizing = { key: item.key, x: e.clientX, y: e.clientY, from: item.size, allowed: widgetSizes(item.widget.widgetType), base: settled, size: item.size, moved: false };
    sizingRef.current = s;
    setSizing(s);
  };

  // The pages' own scrolling stays with a flick; once something is picked up, the finger moves it
  // instead (one listener, not passive, so it can say no to the scroll). A pending hold or a drag never
  // selects text or opens the press menu, anywhere on the page.
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const onTouchMove = (e: TouchEvent) => { if ((dragRef.current || sizingRef.current) && e.cancelable) e.preventDefault(); };
    const onSelectStart = (e: Event) => { if (press.current || dragRef.current || sizingRef.current) e.preventDefault(); };
    root.addEventListener("touchmove", onTouchMove, { passive: false });
    document.addEventListener("selectstart", onSelectStart);
    return () => {
      root.removeEventListener("touchmove", onTouchMove);
      document.removeEventListener("selectstart", onSelectStart);
    };
  }, []);

  useEffect(() => {
    const patch = (change: Partial<Drag>) => {
      const d = dragRef.current;
      if (!d) return;
      const next = { ...d, ...change };
      dragRef.current = next;
      setDrag(next);
    };
    const clearAim = () => { if (aimed.current) { clearTimeout(aimed.current.timer); aimed.current = null; } };
    const clearEdge = () => { if (edge.current) { clearTimeout(edge.current.timer); edge.current = null; } };

    /** The page in view and where its grid is on the screen. */
    const gridInView = () => {
      const el = pagesRef.current;
      if (!el) return null;
      const index = Math.round(el.scrollLeft / Math.max(1, el.clientWidth));
      const grid = el.querySelectorAll<HTMLElement>("[data-home-grid]")[index];
      return grid ? { index, rect: grid.getBoundingClientRect() } : null;
    };

    /** The place nearest the dragged tile's top-left; once it has rested there, the others make room. */
    const aim = () => {
      const d = dragRef.current;
      const at = gridInView();
      if (!d || !at) return;
      const { rows: n, spanFn: span } = live.current;
      const size = span(d.key);
      const colW = (at.rect.width - (COLS - 1) * COL_GAP) / COLS;
      const target: PhoneHomeTarget = {
        page: at.index,
        row: Math.max(0, Math.min(n - Math.min(size.h, n), Math.round((d.y - d.dy - at.rect.top) / (ROW + ROW_GAP)))),
        col: Math.max(0, Math.min(COLS - size.w, Math.round((d.x - d.dx - at.rect.left) / (colW + COL_GAP)))),
      };
      if (sameTarget(target, d.target)) { clearAim(); return; }
      if (sameTarget(target, aimed.current?.target ?? null)) return;
      clearAim();
      aimed.current = { target, timer: setTimeout(() => { aimed.current = null; patch({ target }); }, DWELL_MS) };
    };

    /** Held at the screen's side: the page beyond (a new one past the last), again while held. */
    const watchEdge = (x: number) => {
      const side = x < EDGE_PX ? -1 : x > window.innerWidth - EDGE_PX ? 1 : 0;
      if (!side) { clearEdge(); return; }
      if (edge.current?.side === side) return;
      clearEdge();
      const turn = () => {
        const el = pagesRef.current;
        if (!el || !dragRef.current) return;
        const index = Math.round(el.scrollLeft / Math.max(1, el.clientWidth));
        const dest = index + side;
        if (dest >= 0 && dest < live.current.pageCount) live.current.goTo(dest);
        edge.current = { side, timer: setTimeout(turn, EDGE_HOLD_MS + 250) };
      };
      edge.current = { side, timer: setTimeout(turn, EDGE_HOLD_MS) };
    };

    /** Resizing: the finger's travel in cells, snapped to the nearest size the widget comes in. */
    const size = (e: PointerEvent) => {
      const s = sizingRef.current;
      if (!s) return;
      const { gridW: width, rows: n } = live.current;
      const colW = (width - (COLS - 1) * COL_GAP) / COLS;
      const start = spanOf(s.from);
      const moved = s.moved || Math.hypot(e.clientX - s.x, e.clientY - s.y) > MOVE_SLOP;
      const next = nearestSize(s.allowed, start.w + (e.clientX - s.x) / (colW + COL_GAP), start.h + (e.clientY - s.y) / (ROW + ROW_GAP), n);
      if (next === s.size && moved === s.moved) return;
      const updated = { ...s, size: next, moved };
      sizingRef.current = updated;
      setSizing(updated);
    };

    const onMove = (e: PointerEvent) => {
      finger.current = { x: e.clientX, y: e.clientY };
      if (press.current && Math.hypot(e.clientX - press.current.x, e.clientY - press.current.y) > MOVE_SLOP) cancelPress();
      if (sizingRef.current) { size(e); return; }
      if (!dragRef.current) return;
      patch({ x: e.clientX, y: e.clientY });
      aim();
      watchEdge(e.clientX);
    };

    /** Let go: the tile goes where it was aiming (or back where it was) and the home is saved once. */
    const onUp = () => {
      cancelPress();
      const s = sizingRef.current;
      if (s) {
        // Let go of the handle: the widget keeps the size it shows; a tap is left to the button.
        sizingRef.current = null;
        setSizing(null);
        if (s.moved) {
          sizedByDrag.current = true;
          if (s.size !== s.from) {
            const { spanFn: span, rows: n, save: saveNow } = live.current;
            const sized: SpanOf = (k) => (k === s.key ? spanOf(s.size) : span(k));
            saveNow(resizeTile(s.base, s.key, sized, n), { sizes: { [s.key]: s.size } });
          }
        }
        return;
      }
      const d = dragRef.current;
      if (!d) return;
      clearAim();
      clearEdge();
      dragRef.current = null;
      const { spanFn: span, rows: n, save: saveNow } = live.current;
      const pages = d.target ? moveTile(d.base, d.key, d.target, span, n) : d.base;
      const pageOf = pages.findIndex((p) => p.some((s) => s.key === d.key));
      const spot = pages[pageOf]?.find((s) => s.key === d.key);
      const grid = pagesRef.current?.querySelectorAll<HTMLElement>("[data-home-grid]")[pageOf];
      if (spot && grid) {
        const r = grid.getBoundingClientRect();
        const colW = (r.width - (COLS - 1) * COL_GAP) / COLS;
        setLanding({ key: d.key, dx: d.x - d.dx - (r.left + spot.col * (colW + COL_GAP)), dy: d.y - d.dy - (r.top + spot.row * (ROW + ROW_GAP)) });
      }
      if (d.target) {
        // Pages left empty go; keep the dropped tile's page in view.
        const kept = dropEmptyPages(pages);
        const after = kept.findIndex((p) => p.some((s) => s.key === d.key));
        if (after !== pageOf) scrollTo.current = after;
        saveNow(kept);
      }
      setDrag(null);
    };

    // While a tile is carried to another page, aim again once the page has moved under it.
    const el = pagesRef.current;
    const onScroll = () => { if (dragRef.current) aim(); };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    el?.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      el?.removeEventListener("scroll", onScroll);
      clearAim();
      clearEdge();
    };
  }, []);

  // A dropped tile starts where it was let go and glides into its place; an emptied page that went
  // takes the view with it.
  useLayoutEffect(() => {
    if (scrollTo.current !== null) { goTo(scrollTo.current, "instant"); scrollTo.current = null; }
    if (!landing) return;
    let second = 0;
    const first = requestAnimationFrame(() => { second = requestAnimationFrame(() => setLanding(null)); });
    return () => { cancelAnimationFrame(first); cancelAnimationFrame(second); };
  }, [landing, goTo]);

  const remove = (key: string) => save(removeTile(settled, key), { hidden: [...(layout?.hidden ?? []).filter((k) => k !== key), key] });
  const putBack = (key: string) => {
    const hidden = (layout?.hidden ?? []).filter((k) => k !== key);
    save(addTile(settled, key, spanFn, rows, page), { hidden });
    setAddOpen(false);
  };
  const resize = (item: Item) => {
    if (item.kind !== "widget" || sizedByDrag.current) { sizedByDrag.current = false; return; }
    const allowed = widgetSizes(item.widget.widgetType);
    const next = allowed[(allowed.indexOf(item.size) + 1) % allowed.length];
    const span: SpanOf = (k) => (k === item.key ? spanOf(next) : spanFn(k));
    save(resizeTile(settled, item.key, span, rows), { sizes: { [item.key]: next } });
  };
  const startOver = () => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    setLayout(null);
    fetch("/api/v1/home/phone", { method: "DELETE" }).catch(() => {});
    setAddOpen(false);
    setPage(0);
    goTo(0);
  };

  const offHome = useMemo(() => {
    const hidden = new Set(layout?.hidden ?? []);
    const onHome = new Set(settled.flat().map((s) => s.key));
    return [...hidden].filter((k) => !onHome.has(k) && (widgetByKey.has(k) || appByKey.has(k)));
  }, [layout, settled, widgetByKey, appByKey]);

  const label = (key: string) => {
    const w = widgetByKey.get(key);
    if (w) return getWidgetMeta(w.widgetType)?.name ?? w.widgetType;
    return appByKey.get(key)?.name ?? "";
  };

  // ── Drawing ─────────────────────────────────────────────────────────────────────────────────────
  const colW = (gridW - (COLS - 1) * COL_GAP) / COLS;
  const cellHeight = (size: PhoneTileSize) => spanOf(size).h * ROW + (spanOf(size).h - 1) * ROW_GAP;
  /** A tile's box on its page: placed by a transform, so every move glides (not with reduced motion). */
  const tileStyle = (spot: PhoneHomeSpot, size: PhoneTileSize): CSSProperties => {
    const { w, h } = spanOf(size);
    const land = landing?.key === spot.key ? landing : null;
    const x = spot.col * (colW + COL_GAP) + (land?.dx ?? 0);
    const y = spot.row * (ROW + ROW_GAP) + (land?.dy ?? 0);
    return {
      width: w * colW + (w - 1) * COL_GAP,
      height: h * ROW + (h - 1) * ROW_GAP,
      transform: `translate3d(${x}px, ${y}px, 0)`,
      transition: land ? "none" : undefined,
      touchAction: "pan-x",
    };
  };

  const renderTile = (item: Item) => {
    if (item.kind === "app") {
      const app = item.app;
      if (!app) return <span className="mx-auto mt-0.5 block size-[58px] rounded-[17px] bg-muted/60" aria-hidden="true" />;
      const state = appState(app.status);
      const body = (
        <>
          <span className="grid size-[58px] place-items-center overflow-hidden rounded-[17px] border border-border/60 bg-card shadow-sm [&>img]:size-full [&>img]:rounded-none">
            <AppIcon icon={app.icon} customIconUrl={app.custom_icon_url} name={app.name} size={58} />
          </span>
          <span className="w-full truncate px-0.5 text-center text-[12.5px] font-medium leading-tight text-foreground [text-shadow:0_1px_3px_var(--background)]">{app.name}</span>
          {state.kind !== "ready" && <span className="text-[11px] leading-none text-muted-foreground [text-shadow:0_1px_3px_var(--background)]">{shell(`state.${state.kind}`)}</span>}
        </>
      );
      // The same element while browsing and editing (only its link comes and goes), so a hold that
      // starts editing never swaps the element under the finger.
      const opens = state.openable && !!app.url && !editing;
      return (
        <a
          href={opens ? app.url ?? undefined : undefined}
          draggable={false}
          aria-disabled={!state.openable || undefined}
          className={`flex h-full w-full flex-col items-center gap-1.5 rounded-2xl pt-0.5 outline-none focus-visible:ring-2 focus-visible:ring-ring ${!state.openable ? "opacity-60" : ""}`}
          onClick={(e) => { if (!opens || suppressClick.current) e.preventDefault(); }}
        >
          {body}
        </a>
      );
    }
    const w = item.widget;
    return (
      <div className="relative h-full w-full">
        <WidgetContainer
          widget={w}
          isEditMode={false}
          containerSize={{ width: 0, height: 0 }}
          onPositionChange={() => {}}
          onSizeChange={() => {}}
          onRemove={() => {}}
          flowHeight={cellHeight(item.size)}
        />
        {/* While editing, the widget itself does not react; the tile moves. */}
        {editing && <div className="absolute inset-0 z-20 rounded-xl" />}
      </div>
    );
  };

  const dragged = drag ? toItem(drag.key) : null;

  return (
    <div
      ref={rootRef}
      onPointerDownCapture={onRootPointerDownCapture}
      onContextMenu={(e) => e.preventDefault()}
      className="fixed inset-0 z-10 flex select-none flex-col [-webkit-touch-callout:none] [-webkit-user-select:none]"
    >
      <div
        ref={pagesRef}
        onScroll={(e) => { const el = e.currentTarget; setPage(Math.round(el.scrollLeft / Math.max(1, el.clientWidth))); }}
        onPointerDown={onEmptyPointerDown}
        onClick={(e) => {
          if (editing && !suppressClick.current && !(e.target as HTMLElement).closest("[data-home-key], button")) setEditing(false);
        }}
        className="relative flex min-h-0 flex-1 snap-x snap-mandatory overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        aria-label={t("pages")}
      >
        {shown.map((spots, p) => (
          <section
            key={p}
            aria-label={t("page", { n: p + 1, total: pageCount })}
            className="relative w-full shrink-0 snap-start"
            style={{ paddingTop: TOP, paddingLeft: SIDE, paddingRight: SIDE }}
          >
            <div data-home-grid className="relative" style={{ height: rows * ROW + (rows - 1) * ROW_GAP }}>
              {gridW > 0 && spots.map((spot, i) => {
                const item = toItem(spot.key);
                if (!item) return null;
                const held = drag?.key === item.key;
                const resizing = sizing?.key === item.key;
                return (
                  <div
                    key={item.key}
                    data-home-key={item.key}
                    style={tileStyle(spot, item.size)}
                    onPointerDown={onTilePointerDown(item.key)}
                    className={`absolute left-0 top-0 min-w-0 transition-[transform,width,height] duration-[250ms] ease-[cubic-bezier(0.2,0.8,0.2,1)] motion-reduce:transition-none ${held ? "rounded-3xl bg-primary/10 outline-2 outline-dashed outline-primary/50 [&>*]:invisible" : ""} ${resizing ? "z-10 rounded-[22px] outline-2 outline-offset-2 outline-primary" : ""}`}
                  >
                    <div className={`h-full w-full ${editing && !held && !resizing ? "ye-jiggle" : ""}`} style={editing ? { animationDelay: `${-((i * 97) % 300)}ms` } : undefined}>
                      {renderTile(item)}
                    </div>
                    {editing && !held && (
                      <>
                        <button
                          type="button"
                          data-cell-action
                          onClick={() => remove(item.key)}
                          aria-label={t("remove", { name: label(item.key) })}
                          className="absolute -left-2 -top-2.5 z-30 grid size-11 place-items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <span className="grid size-[26px] place-items-center rounded-full border border-border bg-background text-foreground shadow-md"><X className="size-3.5" /></span>
                        </button>
                        {item.kind === "widget" && widgetSizes(item.widget.widgetType).length > 1 && (
                          <button
                            type="button"
                            data-cell-action
                            onPointerDown={onHandlePointerDown(item)}
                            onClick={() => resize(item)}
                            aria-label={t("resize", { name: label(item.key) })}
                            style={{ touchAction: "none" }}
                            className="absolute -bottom-2.5 -right-2 z-30 grid size-11 cursor-nwse-resize place-items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <span className="grid size-[26px] place-items-center rounded-full border border-border bg-background text-foreground shadow-md"><MoveDiagonal2 className="size-3.5" /></span>
                          </button>
                        )}
                        {item.kind === "widget" && getWidgetMeta(item.widget.widgetType)?.settingsSchema && (
                          <button
                            type="button"
                            data-cell-action
                            onClick={() => onOpenSettings(item.widget.id)}
                            aria-label={t("settingsOf", { name: label(item.key) })}
                            className="absolute -right-2 -top-2.5 z-30 grid size-11 place-items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <span className="grid size-[26px] place-items-center rounded-full border border-border bg-background text-foreground shadow-md"><Settings2 className="size-3.5" /></span>
                          </button>
                        )}
                      </>
                    )}
                  </div>
                );
              })}
              {spots.length === 0 && !drag && (
                <div className="ye-shell absolute inset-x-0 top-10 mx-auto max-w-xs rounded-2xl border border-border bg-background/90 px-5 py-6 text-center backdrop-blur-xl">
                  <p className="text-[15px] font-semibold">{t("emptyTitle")}</p>
                  <p className="mt-1 text-[13.5px] text-muted-foreground">{t("emptyHint")}</p>
                </div>
              )}
            </div>
          </section>
        ))}
      </div>

      {/* Under the pages: the page dots, then the room the floating bar takes. Editing never moves the
          grid. */}
      <div className="pointer-events-none relative z-20 flex h-[34px] items-center justify-center px-6 pb-[calc(14px+62px+12px+env(safe-area-inset-bottom))] box-content">
        {pageCount > 1 || editing ? (
          <div className="flex gap-2" aria-hidden="true">
            {shown.map((_, i) => (
              <span key={i} className={`size-[7px] rounded-full bg-foreground [box-shadow:0_0_0_1px_var(--background)] ${i === page ? "opacity-90" : "opacity-35"}`} />
            ))}
          </div>
        ) : null}
      </div>

      {/* While editing, the floating bar's place holds Add, Background and Done. */}
      {editing && (
        <div role="toolbar" aria-label={shell("editHome")} className={`${FLOATING_BAR_CLASS} gap-1.5 px-2`}>
          <button type="button" onClick={() => setAddOpen(true)} className="inline-flex h-12 flex-1 items-center justify-center gap-1.5 rounded-full text-[15px] font-semibold hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring">
            <Plus className="size-[18px]" />{t("add")}
          </button>
          <button type="button" onClick={onOpenBackground} className="inline-flex h-12 flex-1 items-center justify-center gap-1.5 rounded-full text-[15px] font-medium hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring">
            <ImageIcon className="size-[18px]" />{t("background")}
          </button>
          <button type="button" onClick={() => setEditing(false)} className="inline-flex h-12 flex-1 items-center justify-center gap-1.5 rounded-full bg-primary text-[15px] font-semibold text-primary-foreground hover:bg-primary/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
            <Check className="size-[18px]" />{t("done")}
          </button>
        </div>
      )}

      {drag && dragged && typeof document !== "undefined" && createPortal(
        <div
          aria-hidden="true"
          className="pointer-events-none fixed z-[90] scale-[1.06] [filter:drop-shadow(0_12px_22px_rgb(0_0_0/0.25))]"
          style={{ left: drag.x - drag.dx, top: drag.y - drag.dy, width: drag.w, height: drag.h }}
        >
          {renderTile(dragged)}
        </div>,
        document.body,
      )}

      <BottomSheet open={addOpen} onClose={() => setAddOpen(false)} title={t("addTitle")} closeLabel={shell("close")}>
        <button
          type="button"
          onClick={() => { setAddOpen(false); onOpenAddWidget(); }}
          className="flex min-h-14 w-full items-center gap-3 rounded-2xl bg-muted/70 px-4 text-left text-[15px] font-medium hover:bg-accent"
        >
          <Plus className="size-5 text-muted-foreground" />
          <span className="flex-1">{t("newWidget")}<span className="block text-[13px] font-normal text-muted-foreground">{t("newWidgetHint")}</span></span>
        </button>
        {offHome.length > 0 && (
          <>
            <h3 className="mb-1.5 mt-4 px-1 text-[13px] font-semibold text-muted-foreground">{t("putBack")}</h3>
            <div className="overflow-hidden rounded-2xl bg-muted/70">
              {offHome.map((key, i) => (
                <button key={key} type="button" onClick={() => putBack(key)} className={`flex min-h-12 w-full items-center gap-3 px-4 text-left text-[15px] hover:bg-accent ${i ? "border-t border-border" : ""}`}>
                  <Undo2 className="size-[18px] text-muted-foreground" />
                  <span className="flex-1 truncate">{label(key)}</span>
                  <span className="text-[13px] text-muted-foreground">{key.startsWith("a:") ? t("kindApp") : t("kindWidget")}</span>
                </button>
              ))}
            </div>
          </>
        )}
        <button type="button" onClick={startOver} className="mt-4 flex min-h-12 w-full items-center justify-center gap-2 rounded-2xl border border-border text-[15px] font-medium hover:bg-accent">
          <RotateCcw className="size-[18px]" />{t("startOver")}
        </button>
      </BottomSheet>
    </div>
  );
}

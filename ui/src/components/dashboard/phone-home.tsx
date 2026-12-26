"use client";

/**
 * PhoneHome — the home screen on a phone: pages of apps and widgets you swipe between, on one 4-column
 * grid, with Home's own bar.
 *
 * - Apps are the person's apps (the app list's order); widgets are the same widgets as the desktop home,
 *   each at a phone size: small (2×2), medium (4×2) or large (4×4), a few also as a strip (4×1).
 * - Swiping sideways from anywhere (an empty spot, an app, a widget) changes page: the pages follow the
 *   finger themselves (pointer events), so the swipe never depends on the browser's own sideways pan,
 *   which an iPhone did not hand to them. Past a third of the width or a flick goes on, else back.
 *   Nothing around the pages scrolls. Wheel, trackpad and keys keep the pages' own scroll. An app's own
 *   widget is that app's page in a frame and keeps its touches; so does a widget's own sideways list.
 * - Every tile has its own place on its page, so there can be room anywhere. Hold anything (or Edit home in YouEye's sheet) to edit and pick it up; while editing, a
 *   shorter hold picks something up. Drag it where it should go: when it rests over a place, the tiles
 *   in the way move along (animated) to the next free places; hold it at the screen's edge to carry it
 *   to the next page. × takes it off home (a widget stays on the desktop home; both can be put back).
 *   A widget's sides (left, right, bottom) and its corner handle resize it: drag one and the widget
 *   snaps to the nearest size it comes in while the others make room (the left side keeps the right
 *   edge where it is; a tap on a handle, or Enter on the corner, steps to the next size). While
 *   editing the page shows its grid cells. Add widget opens the widget gallery and Wallpaper the
 *   wallpaper gallery, each a sheet from the bottom. Done, or a tap on an empty spot, leaves.
 * - The layout is the phone's own (user settings `phoneHome`, /api/v1/home/phone), so the desktop
 *   layout is never moved by it; it is saved once a tile is dropped. A tile that no longer fits a
 *   smaller screen moves to the next free place, or the next page.
 * - The row of apps being installed (an admin's, docs/home.md) sits above the pages. The grid never changes for it:
 *   the pages show less of it then, and scroll down to the last rows. Its room is kept while a tile is held, so
 *   nothing moves under the finger.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { animate, measure, play, prefersReducedMotion, spring, type FlipRects, type SpringHandle } from "@youeye/motion";
import { createPortal } from "react-dom";
import { useTranslations } from "next-intl";
import { Check, Image as ImageIcon, MoveDiagonal2, Plus, RotateCcw, Settings2, Undo2, X } from "lucide-react";
import { AppIcon } from "@youeye/branding/app-icon";
import { appIconProps } from "@/lib/apps/app-icon-props";
import { appState } from "@/components/layout/app-state";
import { recordAppOpen } from "@/lib/apps/record-open";
import { launchFromIcon, watchReturn } from "@/lib/app-launch";
import { BottomSheet } from "@/components/layout/bottom-sheet";
import { EDIT_HOME_EVENT, HOME_EDITING_EVENT } from "@/components/layout/mobile-tab-bar";
import { FLOATING_BAR_CLASS } from "@/components/layout/tab-parts";
import { WidgetContainer } from "./widget-container";
import { HOME_APPS_CHANGED_EVENT, InstallQueueRow } from "./install-queue-row";
import { getWidgetMeta } from "@/components/widgets";
import {
  PHONE_COLS as COLS,
  addTile,
  dotOffset,
  dropEmptyPages,
  HOLD_CLICK_GUARD_MS,
  moveTile,
  nearestSize,
  homePages,
  pageAfterSwipe,
  phoneWidgetSizes,
  PRESS_OUT_MS,
  PRESS_RELEASE_PX,
  PRESS_SCALE,
  swipePosition,
  swipeStarts,
  swipeVelocity,
  loadHomeApps,
  removeTile,
  resizeTile,
  sizeFromTravel,
  spanOf,
  SWIPE_SLOP,
  type PhoneHomeLayout,
  type PhoneHomePages,
  type PhoneHomeSpot,
  type PhoneHomeTarget,
  type PhoneResizeSide,
  type PhoneTileSize,
  type SpanOf,
} from "@/lib/phone-home";
import type { WidgetData } from "./widget-grid";

interface HomeApp {
  id: string;
  name: string;
  icon: string | null;
  icon_dark?: string | null;
  custom_icon_url: string | null;
  category?: string | null;
  url: string | null;
  status: string | null;
  order: number;
  pinned?: boolean;
  launcher_visible?: boolean;
}

type Item =
  | { key: string; kind: "app"; size: PhoneTileSize; app: HomeApp | null }
  | { key: string; kind: "widget"; size: PhoneTileSize; widget: WidgetData };

/** A tile picked up: where the finger is (and was when it picked it up), where on the tile it holds
 *  it, the tile's box then, how far it lifts, the pages as they were when it was picked up, the `room` the
 *  row of installs took above them then, and the place it would go (once it has rested over one). */
interface Drag {
  key: string;
  x: number;
  y: number;
  x0: number;
  y0: number;
  dx: number;
  dy: number;
  left: number;
  top: number;
  w: number;
  h: number;
  lift: number;
  base: PhoneHomePages;
  room: number;
  target: PhoneHomeTarget | null;
}

/** The Market is an admin's: no place is kept for it while a member's apps load. */
const MARKET_TILE = "a:platform-market";
/** How far a picked-up tile lifts: apps more than widgets. */
const LIFT = { app: 1.12, widget: 1.04 } as const;
/** Every tile on the pages, by its key (for FLIP). */
const TILE_SELECTOR = "[data-home-key]";
const tileKey = (el: Element) => el.getAttribute("data-home-key");

const ROW = 86;
const ROW_GAP = 14;
const COL_GAP = 10;
/** The pages' side padding (px-4) and the room above the grid. */
const SIDE = 16;
/** The grid's measures, for the widget gallery's true-size tiles. */
export const PHONE_GRID = { rowHeight: ROW, rowGap: ROW_GAP, columnGap: COL_GAP, side: SIDE, columns: COLS } as const;
const TOP = 20;
/** Holding this long while browsing starts editing and picks the tile up. */
const LONG_PRESS_MS = 450;
/** While editing, a shorter hold picks a tile up; a flick before it still changes page. */
const EDIT_HOLD_MS = 180;
/** A finger that moves further than this is swiping or scrolling, not holding. */
const MOVE_SLOP = SWIPE_SLOP;
/** How long a dragged tile rests over a place before the others make room, so they do not flap. */
const DWELL_MS = 150;
/** Held this close to the screen's side for this long, a dragged tile goes to the page beyond. */
const EDGE_PX = 40;
const EDGE_HOLD_MS = 400;

/** The sides that can change a widget's size: left and right when it comes in more than one width, the
 *  bottom when it comes in more than one height. */
type SideHandle = Exclude<PhoneResizeSide, "corner">;
function resizeSides(type: string): SideHandle[] {
  const sizes = phoneWidgetSizes(type).map(spanOf);
  const across = new Set(sizes.map((s) => s.w)).size > 1;
  const down = new Set(sizes.map((s) => s.h)).size > 1;
  return [...(across ? (["left", "right"] as const) : []), ...(down ? (["bottom"] as const) : [])];
}

/** Where each side's handle sits (a 30 px strip half outside the widget, clear of the corner buttons)
 *  and where its grip shows. */
const SIDE_HANDLE: Record<SideHandle, { box: string; grip: string }> = {
  left: { box: "-left-[9px] top-9 bottom-5 w-[30px] cursor-ew-resize", grip: "left-[9px] top-1/2 h-8 max-h-full w-[5px] -translate-y-1/2" },
  right: { box: "-right-[9px] top-9 bottom-9 w-[30px] cursor-ew-resize", grip: "right-[9px] top-1/2 h-8 max-h-full w-[5px] -translate-y-1/2" },
  bottom: { box: "-bottom-[9px] left-5 right-9 h-[30px] cursor-ns-resize", grip: "bottom-[9px] left-1/2 h-[5px] w-8 max-w-full -translate-x-1/2" },
};

export const widgetKey = (w: WidgetData) => `w:${typeof w.settings?.homeKey === "string" ? w.settings.homeKey : w.id}`;

/** A widget being resized by a side or its corner handle: which, where the finger started, the sizes
 *  it comes in, the pages as they were, and the size it would take now. */
interface Sizing {
  key: string;
  side: PhoneResizeSide;
  x: number;
  y: number;
  from: PhoneTileSize;
  allowed: PhoneTileSize[];
  base: PhoneHomePages;
  size: PhoneTileSize;
  moved: boolean;
}

/** A swipe of the pages: the pointer, where it went down, where the pages stood then (px) and on which
 *  page, whether it has become a swipe yet, and its last moves (for the flick's speed). */
interface Swipe {
  id: number;
  x: number;
  y: number;
  from: number;
  start: number;
  active: boolean;
  samples: { t: number; x: number }[];
}

const sameTarget = (a: PhoneHomeTarget | null, b: PhoneHomeTarget | null) =>
  !!a && !!b && a.page === b.page && a.row === b.row && a.col === b.col;

export function PhoneHome({
  widgets,
  initialLayout,
  renderWidgetGallery,
  onOpenWallpaper,
  wallpaperOpen = false,
  onOpenSettings,
  nameOf,
  isAdmin = false,
}: {
  widgets: WidgetData[];
  initialLayout: PhoneHomeLayout | null;
  /** The widget gallery, in the Add widget sheet; `close` closes the sheet (after an add). */
  renderWidgetGallery: (close: () => void) => ReactNode;
  onOpenWallpaper: () => void;
  /** The wallpaper gallery is open over the home (Esc is its own then). */
  wallpaperOpen?: boolean;
  onOpenSettings: (widgetId: string) => void;
  /** What a widget is called. */
  nameOf: (widget: WidgetData) => string;
  /** An admin's home shows the apps being installed ("Your apps", docs/home.md). */
  isAdmin?: boolean;
}) {
  const t = useTranslations("phoneHome");
  const shell = useTranslations("shell");
  const [apps, setApps] = useState<HomeApp[] | null>(null);
  const [layout, setLayout] = useState<PhoneHomeLayout | null>(initialLayout);
  const [editing, setEditing] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [rows, setRows] = useState(6);
  const [gridW, setGridW] = useState(0);
  /** The pages are lower than the grid (the row of installs is above them): they scroll down. */
  const [short, setShort] = useState(false);
  const [page, setPage] = useState(0);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [sizing, setSizing] = useState<Sizing | null>(null);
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
  /** A finger (or button) down on the pages that may become a swipe, and the swipe once it is one. */
  const swipe = useRef<Swipe | null>(null);
  /** After a swipe, the pages gliding to their page; snapping comes back once they are there.
   *  `finish(true)` puts them on it at once. */
  const settling = useRef<{ finish: (place: boolean) => void } | null>(null);
  /** Glides the pages to a page with the push spring (set by the pointer listeners below). */
  const settleTo = useRef<(page: number, velocity?: number) => void>(() => {});
  /** The marker over the page dots: moved by the scroll itself, without a render. */
  const markerRef = useRef<HTMLSpanElement>(null);
  /** The picked-up tile, drawn under the finger, and its lift. */
  const ghostRef = useRef<HTMLDivElement>(null);
  const lift = useRef<{ scale: number; spring: SpringHandle | null }>({ scale: 1, spring: null });
  /** Where every tile was drawn right before a change of layout (FLIP), with when that was. */
  const flipBefore = useRef<{ rects: FlipRects; at: number } | null>(null);
  /** The app or tile pressed (shrunk) right now. */
  const pressed = useRef<{ el: HTMLElement; x: number; y: number } | null>(null);
  /** A hold fired during this touch: the finger never scrolls the pages and its lift is not a tap. */
  const holdFired = useRef(false);
  /** Where the grid was when the finger went down: the row of installs may come or go above it under the finger. */
  const gridAtPress = useRef(0);
  /** Until when a click is the end of a hold, not a tap (performance.now()). */
  const clickGuard = useRef(0);

  // The person's apps, in the app list's order. A failed request leaves them unknown (saved app tiles
  // stay where they are) and is tried again a little later.
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const delays = [2000, 6000, 15000, 30000];
    let newest = 0;
    let answered = 0;
    const load = async (attempt: number) => {
      const turn = (newest += 1);
      const loaded = await loadHomeApps<HomeApp>(() => fetch("/api/v1/apps/drawer"));
      // A later read has answered: this one may lack the app that one was asked for.
      if (stopped || turn < answered) return;
      if (loaded) { answered = turn; setApps(loaded); }
      else if (turn === newest && attempt < delays.length) timer = setTimeout(() => void load(attempt + 1), delays[attempt]);
    };
    void load(0);
    // An install from the row above ended: the new app is a tile at once.
    const reload = () => { if (timer) { clearTimeout(timer); timer = null; } void load(0); };
    window.addEventListener(HOME_APPS_CHANGED_EVENT, reload);
    return () => { stopped = true; if (timer) clearTimeout(timer); window.removeEventListener(HOME_APPS_CHANGED_EVENT, reload); };
  }, []);

  // Back from an app (or from the back/forward cache): the screen is covered at once, before the apps are known,
  // and the cover shrinks into the app's icon when it is on the page in view once they are, else it fades.
  const appsKnown = useRef(false);
  useLayoutEffect(() => {
    appsKnown.current = apps !== null;
  }, [apps]);
  useLayoutEffect(() => watchReturn((id) => {
    const el = pagesRef.current;
    if (!el) return null;
    if (!appsKnown.current) return undefined;
    const section = el.querySelectorAll("section")[Math.round(el.scrollLeft / Math.max(1, el.clientWidth))];
    return section?.querySelector(`[data-home-key="a:${CSS.escape(id)}"] [data-launch-icon]`) ?? null;
  }), []);

  // How many rows of the grid fit on a page: the pages' own height (the screen less the dots and the
  // bar's room, safe area included), less the space above the grid; and how wide the grid is. The row of
  // installs above the pages does not count: the grid stays as it is, and the pages scroll down while it shows.
  useEffect(() => {
    const el = pagesRef.current;
    const root = rootRef.current;
    if (!el || !root) return;
    const measure = () => {
      const height = Math.round(el.getBoundingClientRect().bottom - root.getBoundingClientRect().top);
      const fit = Math.max(3, Math.floor((height - TOP + ROW_GAP) / (ROW + ROW_GAP)));
      const lower = el.clientHeight < TOP + fit * ROW + (fit - 1) * ROW_GAP;
      setRows(fit);
      setGridW(Math.max(0, el.clientWidth - 2 * SIDE));
      setShort(lower);
      if (!lower) el.scrollTop = 0;
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    observer.observe(root);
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
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.defaultPrevented && !addOpen && !wallpaperOpen) setEditing(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editing, addOpen, wallpaperOpen]);
  // The edit bar takes the floating bar's place with the push spring.
  const editBar = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (editing) animate(editBar.current, [{ opacity: 0, transform: "translateY(24px)" }, { opacity: 1, transform: "none" }], "push");
  }, [editing]);
  useEffect(() => () => { window.dispatchEvent(new CustomEvent(HOME_EDITING_EVENT, { detail: { editing: false } })); }, []);

  const widgetByKey = useMemo(() => new Map(widgets.map((w) => [widgetKey(w), w])), [widgets]);
  const appByKey = useMemo(() => new Map((apps ?? []).map((a) => [`a:${a.id}`, a])), [apps]);

  const sizeOf = useCallback((key: string): PhoneTileSize => {
    const widget = widgetByKey.get(key);
    if (!widget) return "1x1";
    const allowed = phoneWidgetSizes(widget.widgetType);
    const saved = layout?.sizes[key];
    // A widget added from the phone's gallery starts at the size picked there.
    const picked = widget.settings?.phoneSize;
    if (!saved) return allowed.find((size) => size === picked) ?? allowed[0];
    // A size this widget does not come in (saved before, or by another version): the nearest it does.
    return allowed.includes(saved) ? saved : nearestSize(allowed, spanOf(saved).w, spanOf(saved).h);
  }, [widgetByKey, layout]);
  const spanFn: SpanOf = useCallback((key) => spanOf(sizeOf(key)), [sizeOf]);

  /** The saved pages as this screen shows them, plus what is new since (a widget added: the first free
   *  room on the first page; an app installed: the first free place on the last page), less what no
   *  longer exists. Without a saved layout: the widgets in the desktop's reading order, then every app,
   *  from the top. */
  const settled: PhoneHomePages = useMemo(() => {
    const reading = [...widgets].sort((a, b) => (a.page ?? 0) - (b.page ?? 0) || a.positionY - b.positionY || a.positionX - b.positionX).map(widgetKey);
    const appKeys = apps === null ? null : [...apps]
      .sort((a, b) => Number(b.pinned ?? false) - Number(a.pinned ?? false) || a.order - b.order)
      .map((a) => `a:${a.id}`);
    return homePages(layout, reading, appKeys, spanFn, rows, isAdmin ? [] : [MARKET_TILE]);
  }, [layout, widgets, apps, spanFn, rows, isAdmin]);

  /** What the screen shows: while dragging, the pages with the tile where it would go (and room for a
   *  new page past the last); while resizing, the widget at the size it would take. */
  const shown: PhoneHomePages = useMemo(() => {
    if (sizing) {
      const span: SpanOf = (k) => (k === sizing.key ? spanOf(sizing.size) : spanFn(k));
      return resizeTile(sizing.base, sizing.key, span, rows, sizing.side === "left" ? spanOf(sizing.from) : undefined);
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
  /** Shows a page: gliding with the push spring, or at once. */
  const goTo = useCallback((index: number, behavior: "smooth" | "instant" = "smooth") => {
    const el = pagesRef.current;
    if (!el) return;
    if (behavior === "smooth") { settleTo.current(index); return; }
    settling.current?.finish(false);
    el.scrollTo({ left: index * el.clientWidth, behavior: "instant" });
  }, []);

  // ── Every change of layout is one FLIP with the reflow spring: each tile moves from where it is drawn
  // at that moment (mid-flight too) to its new place; a new size is drawn as a scale from the old box.
  /** Measures every tile right before a change of layout; `from` overrides one tile's start (a dropped
   *  tile starts where it was let go). */
  const captureLayout = useCallback((from?: { key: string; rect: DOMRect }) => {
    const el = pagesRef.current;
    if (!el) return;
    const rects = measure(el.querySelectorAll(TILE_SELECTOR), tileKey);
    if (from) rects.set(from.key, from.rect);
    flipBefore.current = { rects, at: performance.now() };
  }, []);
  useLayoutEffect(() => {
    const before = flipBefore.current;
    const el = pagesRef.current;
    // An emptied page that went takes the view with it first, so the tiles move from where they are drawn.
    if (scrollTo.current !== null) { goTo(scrollTo.current, "instant"); scrollTo.current = null; }
    if (!before || !el) return;
    flipBefore.current = null;
    // A capture that no render followed soon is stale.
    if (performance.now() - before.at > 1000) return;
    play(before.rects, el.querySelectorAll(TILE_SELECTOR), tileKey, { name: "reflow" });
  });

  // ── A press shrinks an app or a tile at once; it lets go when the finger moves, the pages scroll or
  // it lifts. Not while editing (a hold picks it up there), and not with reduced motion.
  const pressIn = (el: HTMLElement, x: number, y: number) => {
    releasePress();
    if (prefersReducedMotion()) return;
    el.style.transform = `scale(${PRESS_SCALE})`;
    pressed.current = { el, x, y };
  };
  const releasePress = () => {
    const p = pressed.current;
    if (!p) return;
    pressed.current = null;
    p.el.style.transform = "";
    try { p.el.animate([{ transform: `scale(${PRESS_SCALE})` }, { transform: "none" }], { duration: PRESS_OUT_MS, easing: "ease-out" }); } catch { /* no Web Animations */ }
  };

  // What the pointer listeners (set once) need from the latest render.
  const hiddenKeys = layout?.hidden;
  const live = useRef({ settled, spanFn, rows, gridW, pageCount, save, goTo, hidden: hiddenKeys ?? [] });
  useEffect(() => { live.current = { settled, spanFn, rows, gridW, pageCount, save, goTo, hidden: hiddenKeys ?? [] }; });

  const gridTop = useCallback(() => { const el = pagesRef.current; return el ? el.getBoundingClientRect().top - el.scrollTop : 0; }, []);
  const gridShifted = useCallback(() => Math.abs(gridTop() - gridAtPress.current) > MOVE_SLOP, [gridTop]);

  // ── Picking up and dragging ─────────────────────────────────────────────────────────────────────
  const cancelPress = () => { if (press.current) { clearTimeout(press.current.timer); press.current = null; } };

  const startDrag = (key: string, target: HTMLElement) => {
    // A glide still going on ends on its page, so the carried tile aims at the page it will be on.
    settling.current?.finish(true);
    releasePress();
    holdFired.current = true;
    const r = target.getBoundingClientRect();
    const { x, y } = finger.current ?? { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    suppressClick.current = true;
    window.getSelection()?.removeAllRanges();
    const pagesTop = pagesRef.current?.getBoundingClientRect().top ?? 0;
    const d: Drag = {
      key, x, y, x0: x, y0: y, dx: x - r.left, dy: y - r.top, left: r.left, top: r.top, w: r.width, h: r.height,
      lift: key.startsWith("a:") ? LIFT.app : LIFT.widget, base: live.current.settled,
      room: Math.max(0, pagesTop - (rootRef.current?.getBoundingClientRect().top ?? 0)), target: null,
    };
    dragRef.current = d;
    setDrag(d);
    setEditing(true);
    navigator.vibrate?.(10);
  };

  /** The picked-up tile follows the finger 1:1, lifted (set straight on the element, without a render). */
  const paintGhost = () => {
    const d = dragRef.current;
    const ghost = ghostRef.current;
    if (!d || !ghost) return;
    ghost.style.transform = `translate3d(${d.x - d.x0}px, ${d.y - d.y0}px, 0) scale(${lift.current.scale})`;
  };
  // Picked up: it lifts with the lift spring (at once with reduced motion).
  const dragKey = drag?.key ?? null;
  useLayoutEffect(() => {
    const d = dragRef.current;
    const state = lift.current;
    if (!dragKey || !d) return;
    state.spring?.stop();
    state.scale = 1;
    paintGhost();
    state.spring = spring({
      from: 1, to: d.lift, name: "lift",
      onUpdate: (scale) => { state.scale = scale; paintGhost(); },
      onDone: () => { state.spring = null; },
    });
    return () => { state.spring?.stop(); state.spring = null; };
  }, [dragKey]);

  /** A hold picks a tile up (and, while browsing, starts editing); moving first is a flick, left to
   *  the pages. */
  const onTilePointerDown = (key: string) => (e: ReactPointerEvent<HTMLElement>) => {
    if (e.button > 0 || dragRef.current || (e.target as HTMLElement).closest("[data-cell-action]")) return;
    e.stopPropagation();
    cancelPress();
    const target = e.currentTarget;
    finger.current = { x: e.clientX, y: e.clientY };
    const face = target.querySelector<HTMLElement>("[data-tile-face]");
    if (!editing && face) pressIn(face, e.clientX, e.clientY);
    press.current = { x: e.clientX, y: e.clientY, timer: setTimeout(() => {
      press.current = null;
      if (target.isConnected && !gridShifted()) { startDrag(key, target); return; }
      // The row of installs came or went: another tile is under the finger now. Nothing is picked up, or opened on lifting.
      releasePress();
      holdFired.current = true;
      suppressClick.current = true;
    }, editing ? EDIT_HOLD_MS : LONG_PRESS_MS) };
  };

  /** Holding an empty spot starts editing too; tapping one while editing leaves. */
  const onEmptyPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.button > 0 || editing || dragRef.current) return;
    cancelPress();
    press.current = { x: e.clientX, y: e.clientY, timer: setTimeout(() => { press.current = null; holdFired.current = true; suppressClick.current = true; setEditing(true); navigator.vibrate?.(10); }, LONG_PRESS_MS) };
  };

  // Each press starts afresh: a click after a drag or a hold is not a tap.
  const onRootPointerDownCapture = () => { if (!dragRef.current && !sizingRef.current) { gridAtPress.current = gridTop(); suppressClick.current = false; sizedByDrag.current = false; holdFired.current = false; } };

  /** Any press on the pages, on a tile or between them, may become a swipe (see the pointer listeners
   *  below); a widget's corner handle and the buttons on a tile keep theirs, and so do a field and
   *  anything in a widget that scrolls sideways itself (Bookmarks' tabs). A new press replaces one that
   *  never became a swipe (its pointerup may have been lost). */
  const onPagesPointerDownCapture = (e: ReactPointerEvent<HTMLElement>) => {
    const el = pagesRef.current;
    if (!el || e.button > 0 || !e.isPrimary || swipe.current?.active || dragRef.current || sizingRef.current) return;
    swipe.current = null;
    const target = e.target as HTMLElement;
    if (target.closest("[data-cell-action], input, textarea, select, [contenteditable]")) return;
    for (let node: HTMLElement | null = target; node && node !== el; node = node.parentElement) {
      const overflow = getComputedStyle(node).overflowX;
      if ((overflow === "auto" || overflow === "scroll") && node.scrollWidth > node.clientWidth + 1) return;
    }
    const width = Math.max(1, el.clientWidth);
    swipe.current = {
      id: e.pointerId, x: e.clientX, y: e.clientY, from: el.scrollLeft, start: Math.round(el.scrollLeft / width),
      active: false, samples: [{ t: e.timeStamp, x: e.clientX }],
    };
  };

  /** A side or the corner handle: dragging it resizes the widget (see the pointer listeners below). */
  const onHandlePointerDown = (item: Item, side: PhoneResizeSide) => (e: ReactPointerEvent<HTMLElement>) => {
    if (item.kind !== "widget" || e.button > 0 || dragRef.current || sizingRef.current) return;
    e.stopPropagation();
    cancelPress();
    settling.current?.finish(true);
    window.getSelection()?.removeAllRanges();
    const s: Sizing = { key: item.key, side, x: e.clientX, y: e.clientY, from: item.size, allowed: phoneWidgetSizes(item.widget.widgetType), base: settled, size: item.size, moved: false };
    sizingRef.current = s;
    setSizing(s);
  };

  // Touch: once a hold has fired, and while a swipe, a drag or a resize goes on, the finger never
  // scrolls or pans anything (on the document, not the pages: a carried tile changes its parent, and
  // a finger that has not moved yet has not started a scroll, so its next touchmove can still say no).
  // Lifting the finger after a hold is no tap (its touchend is cancelled, then clicks are held off for
  // a moment), and the long-press menu (Android) never opens. A pending hold, a swipe or a drag never
  // selects text.
  useEffect(() => {
    const busy = () => holdFired.current || !!dragRef.current || !!sizingRef.current || !!swipe.current?.active;
    const onTouchMove = (e: TouchEvent) => { if (busy() && e.cancelable) e.preventDefault(); };
    // The finger that went down first is the one a hold belongs to; a second finger's tap (Done, +) stays a tap.
    let firstFinger: number | null = null;
    const onTouchStart = (e: TouchEvent) => { if (e.touches.length === 1) firstFinger = e.changedTouches[0]?.identifier ?? null; };
    const onTouchEnd = (e: TouchEvent) => {
      if (!holdFired.current) {
        // A tap during which the row of installs came or went would open what is under the finger now.
        if (e.type === "touchend" && e.cancelable && rootRef.current?.contains(e.target as Node) && gridShifted()) e.preventDefault();
        return;
      }
      if (e.touches.length === 0) holdFired.current = false;
      else if (![...e.changedTouches].some((t) => t.identifier === firstFinger)) return;
      clickGuard.current = performance.now() + HOLD_CLICK_GUARD_MS;
      if (e.cancelable) e.preventDefault();
    };
    const onContextMenu = (e: Event) => { if (press.current || busy() || rootRef.current?.contains(e.target as Node)) e.preventDefault(); };
    const onSelectStart = (e: Event) => { if (press.current || busy()) e.preventDefault(); };
    document.addEventListener("touchstart", onTouchStart, { passive: true });
    document.addEventListener("touchmove", onTouchMove, { passive: false });
    document.addEventListener("touchend", onTouchEnd, { passive: false });
    document.addEventListener("touchcancel", onTouchEnd);
    document.addEventListener("contextmenu", onContextMenu);
    document.addEventListener("selectstart", onSelectStart);
    return () => {
      document.removeEventListener("touchstart", onTouchStart);
      document.removeEventListener("touchmove", onTouchMove);
      document.removeEventListener("touchend", onTouchEnd);
      document.removeEventListener("touchcancel", onTouchEnd);
      document.removeEventListener("contextmenu", onContextMenu);
      document.removeEventListener("selectstart", onSelectStart);
    };
  }, [gridShifted]);

  useEffect(() => {
    /** The place the carried tile would go changed: the others make room (one FLIP). */
    const retarget = (target: PhoneHomeTarget) => {
      const d = dragRef.current;
      if (!d) return;
      const next = { ...d, target };
      dragRef.current = next;
      captureLayout();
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
      aimed.current = { target, timer: setTimeout(() => { aimed.current = null; retarget(target); }, DWELL_MS) };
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
      const moved = s.moved || Math.hypot(e.clientX - s.x, e.clientY - s.y) > MOVE_SLOP;
      const next = sizeFromTravel({
        allowed: s.allowed, from: s.from, side: s.side, dx: e.clientX - s.x, dy: e.clientY - s.y,
        cellW: colW + COL_GAP, cellH: ROW + ROW_GAP, rows: n,
      });
      if (next === s.size && moved === s.moved) return;
      const updated = { ...s, size: next, moved };
      sizingRef.current = updated;
      // The widget morphs to its new size and the others make room, from where each is drawn now.
      if (next !== s.size) captureLayout();
      setSizing(updated);
    };

    // ── Swiping between pages: the pages follow the finger 1:1 (snapping off meanwhile), and on letting
    // go glide to the page `pageAfterSwipe` picks with the push spring, starting at the finger's speed.
    // A new touch catches the glide where it is. Wheel, trackpad and keys keep the pages' own scroll.
    const settleOn = (dest: number, velocity = 0) => {
      const el = pagesRef.current;
      if (!el) return;
      settling.current?.finish(false);
      const left = dest * el.clientWidth;
      let glide: SpringHandle | null = null;
      const finish = (place: boolean) => {
        glide?.stop();
        glide = null;
        if (settling.current?.finish === finish) settling.current = null;
        if (place && Math.abs(el.scrollLeft - left) > 1) el.scrollTo({ left, behavior: "instant" });
        el.style.scrollSnapType = "";
      };
      settling.current = { finish };
      if (Math.abs(el.scrollLeft - left) <= 1) { finish(true); return; }
      el.style.scrollSnapType = "none";
      glide = spring({
        from: el.scrollLeft, to: left, velocity, name: "push",
        onUpdate: (x) => { el.scrollLeft = x; },
        onDone: () => finish(true),
      });
    };
    settleTo.current = (page, velocity) => settleOn(page, velocity);

    /** Past the first or last page the pages are pulled a little (set while the finger moves); let go,
     *  they spring back with the push spring. */
    let pulled = 0;
    let pullBack: SpringHandle | null = null;
    const pull = (el: HTMLElement, overscroll: number) => {
      pullBack?.stop();
      pullBack = null;
      pulled = overscroll;
      el.style.transform = overscroll ? `translate3d(${overscroll}px,0,0)` : "";
    };
    const releasePull = (el: HTMLElement) => {
      if (!pulled) return;
      pullBack = spring({
        from: pulled, to: 0, name: "push",
        onUpdate: (x) => { pulled = x; el.style.transform = Math.abs(x) < 0.1 ? "" : `translate3d(${x}px,0,0)`; },
        onDone: () => { pullBack = null; pulled = 0; el.style.transform = ""; },
      });
    };

    /** The finger moved: once it is past the slop and mostly sideways, it swipes the pages. True while it does. */
    const swipeMove = (e: PointerEvent) => {
      const sw = swipe.current;
      const el = pagesRef.current;
      if (!sw || e.pointerId !== sw.id || !el) return false;
      if (dragRef.current || sizingRef.current) { swipe.current = null; return false; }
      // A mouse whose button came up where we did not hear it.
      if (e.pointerType === "mouse" && e.buttons === 0) { swipeEnd(e); return true; }
      const dx = e.clientX - sw.x;
      if (!sw.active) {
        const starts = swipeStarts(dx, e.clientY - sw.y);
        if (starts === null) return false;
        if (!starts) { swipe.current = null; return false; }
        sw.active = true;
        cancelPress();
        releasePress();
        suppressClick.current = true;
        window.getSelection()?.removeAllRanges();
        // A glide still going on stops where it is, and the pages follow the finger from there.
        settling.current?.finish(false);
        el.style.scrollSnapType = "none";
        el.scrollTo({ left: el.scrollLeft, behavior: "instant" });
        sw.from = el.scrollLeft + dx;
        sw.start = Math.round(el.scrollLeft / Math.max(1, el.clientWidth));
        try { el.setPointerCapture(e.pointerId); } catch { /* the pointer is already gone */ }
      }
      sw.samples.push({ t: e.timeStamp, x: e.clientX });
      if (sw.samples.length > 12) sw.samples.shift();
      const { left, overscroll } = swipePosition(sw.from, dx, el.clientWidth, live.current.pageCount);
      el.scrollLeft = left;
      pull(el, overscroll);
      return true;
    };

    /** Let go of a swipe: on to the next page, or back. */
    const swipeEnd = (e: PointerEvent) => {
      const sw = swipe.current;
      if (!sw || e.pointerId !== sw.id) return false;
      swipe.current = null;
      const el = pagesRef.current;
      if (!sw.active || !el) return false;
      try { el.releasePointerCapture(e.pointerId); } catch { /* already released */ }
      const width = el.clientWidth;
      // Where it let go counts too: a finger that stopped before lifting is no flick.
      if (e.type !== "pointercancel") sw.samples.push({ t: e.timeStamp, x: e.clientX });
      const last = sw.samples[sw.samples.length - 1];
      const travel = last.x - sw.x;
      // How far the pages are from the page they stood on when the swipe began.
      const dx = travel + (sw.start * width - sw.from);
      const velocity = e.type === "pointercancel" ? 0 : swipeVelocity(sw.samples);
      releasePull(el);
      // The finger's speed (px/ms, negative towards the next page) is the glide's start speed (px/s of scroll).
      const dest = pageAfterSwipe(sw.start, dx, velocity, width, live.current.pageCount, travel);
      settleOn(dest, Math.sign(dest * width - el.scrollLeft) === Math.sign(-velocity) ? -velocity * 1000 : 0);
      return true;
    };

    const onMove = (e: PointerEvent) => {
      finger.current = { x: e.clientX, y: e.clientY };
      if (press.current && Math.hypot(e.clientX - press.current.x, e.clientY - press.current.y) > MOVE_SLOP) cancelPress();
      if (pressed.current && Math.hypot(e.clientX - pressed.current.x, e.clientY - pressed.current.y) > PRESS_RELEASE_PX) releasePress();
      if (swipeMove(e)) return;
      if (sizingRef.current) { size(e); return; }
      const d = dragRef.current;
      if (!d) return;
      dragRef.current = { ...d, x: e.clientX, y: e.clientY };
      paintGhost();
      aim();
      watchEdge(e.clientX);
    };

    /** Let go: the tile goes where it was aiming (or back where it was) and the home is saved once. */
    const onUp = (e: PointerEvent) => {
      cancelPress();
      releasePress();
      if (swipeEnd(e)) return;
      const s = sizingRef.current;
      if (s) {
        // Let go of the handle: the widget keeps the size it shows; a tap is left to the button.
        sizingRef.current = null;
        setSizing(null);
        if (s.moved) {
          // The click after a drag that ended off the tile is not a tap on an empty spot (which leaves editing).
          sizedByDrag.current = true;
          suppressClick.current = true;
          if (s.size !== s.from) {
            captureLayout();
            const { spanFn: span, rows: n, save: saveNow } = live.current;
            const sized: SpanOf = (k) => (k === s.key ? spanOf(s.size) : span(k));
            saveNow(resizeTile(s.base, s.key, sized, n, s.side === "left" ? spanOf(s.from) : undefined), { sizes: { [s.key]: s.size } });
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
      // It springs from under the finger (lifted as it is drawn now) into its place.
      lift.current.spring?.stop();
      lift.current.spring = null;
      const ghost = ghostRef.current?.getBoundingClientRect();
      captureLayout(ghost ? { key: d.key, rect: ghost } : undefined);
      if (d.target) {
        // Pages left empty go; keep the dropped tile's page in view.
        const kept = dropEmptyPages(pages);
        const after = kept.findIndex((p) => p.some((s) => s.key === d.key));
        if (after !== pageOf) scrollTo.current = after;
        saveNow(kept);
      }
      setDrag(null);
    };

    // While a tile is carried to another page, aim again once the page has moved under it. The page
    // dots' marker follows the scroll as it moves, and a press lets go once the pages scroll.
    const el = pagesRef.current;
    const onScroll = () => {
      if (!el) return;
      if (dragRef.current) aim();
      releasePress();
      const marker = markerRef.current;
      if (marker) marker.style.transform = `translateX(${dotOffset(el.scrollLeft, el.clientWidth, live.current.pageCount)}px)`;
    };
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
      settling.current?.finish(false);
      pullBack?.stop();
    };
    // The listeners are set once; what they need from later renders is in `live` and the refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The dots' marker stands on the page in view when the pages come and go.
  useLayoutEffect(() => {
    const el = pagesRef.current;
    const marker = markerRef.current;
    if (el && marker) marker.style.transform = `translateX(${dotOffset(el.scrollLeft, el.clientWidth, pageCount)}px)`;
  }, [pageCount, editing]);

  /** × takes a tile off: it shrinks away, then the others close up (one FLIP). */
  const remove = (key: string) => {
    // Read when it lands (a second × may have landed first): the newest pages and hidden list, kept current at once.
    const off = () => {
      captureLayout();
      const now = live.current;
      const pages = removeTile(now.settled, key);
      const hidden = [...now.hidden.filter((k) => k !== key), key];
      now.save(pages, { hidden });
      live.current = { ...now, settled: pages, hidden };
      // A tile picked up (or a widget resized) before this one had gone: it does not come back with them.
      if (dragRef.current) {
        dragRef.current = { ...dragRef.current, base: dragRef.current.base.map((p) => p.filter((s) => s.key !== key)) };
        setDrag(dragRef.current);
      }
      if (sizingRef.current) {
        sizingRef.current = { ...sizingRef.current, base: sizingRef.current.base.map((p) => p.filter((s) => s.key !== key)) };
        setSizing(sizingRef.current);
      }
    };
    const el = pagesRef.current?.querySelector<HTMLElement>(`[data-home-key="${CSS.escape(key)}"]`);
    const going = animate(el, [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "scale(0.3)" }], "reflow", { fill: "forwards" });
    if (!going) { off(); return; }
    going.finished.then(off, off);
  };
  const putBack = (key: string) => {
    const hidden = (layout?.hidden ?? []).filter((k) => k !== key);
    captureLayout();
    save(addTile(settled, key, spanFn, rows, page), { hidden });
    setAddOpen(false);
  };
  const resize = (item: Item) => {
    if (item.kind !== "widget" || sizedByDrag.current) { sizedByDrag.current = false; return; }
    const allowed = phoneWidgetSizes(item.widget.widgetType);
    const next = allowed[(allowed.indexOf(item.size) + 1) % allowed.length];
    const span: SpanOf = (k) => (k === item.key ? spanOf(next) : spanFn(k));
    captureLayout();
    save(resizeTile(settled, item.key, span, rows), { sizes: { [item.key]: next } });
  };
  const startOver = () => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    captureLayout();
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
    if (w) return nameOf(w);
    return appByKey.get(key)?.name ?? "";
  };

  // ── Drawing ─────────────────────────────────────────────────────────────────────────────────────
  const colW = (gridW - (COLS - 1) * COL_GAP) / COLS;
  const cellHeight = (size: PhoneTileSize) => spanOf(size).h * ROW + (spanOf(size).h - 1) * ROW_GAP;
  /** A tile's box on its page, set at once: the move to it is drawn by FLIP (the tile's transform is
   *  left to that). */
  const tileStyle = (spot: PhoneHomeSpot, size: PhoneTileSize): CSSProperties => {
    const { w, h } = spanOf(size);
    return {
      left: spot.col * (colW + COL_GAP),
      top: spot.row * (ROW + ROW_GAP),
      width: w * colW + (w - 1) * COL_GAP,
      height: h * ROW + (h - 1) * ROW_GAP,
      // Sideways moves are the pages' (they follow the finger themselves); up and down stay a widget's own.
      touchAction: "pan-y",
    };
  };

  const renderTile = (item: Item) => {
    if (item.kind === "app") {
      const app = item.app;
      if (!app) return <span className="mx-auto mt-0.5 block size-[58px] rounded-[17px] bg-muted/60" aria-hidden="true" />;
      const state = appState(app.status);
      const body = (
        <>
          <AppIcon {...appIconProps(app)} data-launch-icon="" size={58} onWallpaper />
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
          onClick={(e) => { if (!opens || suppressClick.current || performance.now() < clickGuard.current) { e.preventDefault(); return; } recordAppOpen(app.id); launchFromIcon(app.id, e.currentTarget, page); }}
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
      data-home-apps-known={apps ? "" : undefined}
      onPointerDownCapture={onRootPointerDownCapture}
      onContextMenu={(e) => e.preventDefault()}
      className="fixed inset-0 z-10 flex select-none flex-col [-webkit-touch-callout:none] [-webkit-user-select:none]"
    >
      {/* Above the pages, never over a tile: the pages get the room that is left and scroll (docs/home.md). */}
      <InstallQueueRow isAdmin={isAdmin} variant="phone" hidden={editing || !!drag || !!sizing} />
      {drag && drag.room > 0 && <div aria-hidden="true" className="shrink-0" style={{ height: drag.room }} />}
      <div
        ref={pagesRef}
        data-home-pages=""
        onScroll={(e) => { const el = e.currentTarget; setPage(Math.round(el.scrollLeft / Math.max(1, el.clientWidth))); }}
        onPointerDownCapture={onPagesPointerDownCapture}
        onPointerDown={onEmptyPointerDown}
        onDragStart={(e) => e.preventDefault()}
        onClick={(e) => {
          if (editing && !suppressClick.current && performance.now() >= clickGuard.current && !(e.target as HTMLElement).closest("[data-home-key], button")) setEditing(false);
        }}
        className={`${short ? "overflow-y-auto overscroll-y-contain" : "overflow-y-hidden"} relative flex min-h-[106px] flex-1 touch-pan-y snap-x snap-mandatory overflow-x-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden`}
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
              {editing && gridW > 0 && (
                // The grid's cells while editing: faint, stronger while something is held.
                <div aria-hidden="true" className={`pointer-events-none absolute inset-0 transition-opacity duration-200 motion-reduce:transition-none ${drag || sizing ? "opacity-100" : "opacity-50"}`}>
                  {Array.from({ length: rows * COLS }, (_, i) => (
                    <span
                      key={i}
                      className="absolute rounded-[18px] border border-dashed border-white/35 bg-white/[0.08]"
                      style={{ left: (i % COLS) * (colW + COL_GAP), top: Math.floor(i / COLS) * (ROW + ROW_GAP), width: colW, height: ROW }}
                    />
                  ))}
                </div>
              )}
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
                    className={`absolute min-w-0 ${editing && item.kind === "widget" ? "z-[5]" : ""} ${held ? "rounded-3xl bg-primary/10 outline-2 outline-dashed outline-primary/50 [&>*]:invisible" : ""} ${resizing ? "z-10 rounded-[22px] outline-2 outline-offset-2 outline-primary" : ""}`}
                  >
                    <div data-tile-face className={`h-full w-full ${editing && !held && !resizing ? "ye-jiggle" : ""}`} style={editing ? { animationDelay: `${-((i * 97) % 300)}ms` } : undefined}>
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
                        {item.kind === "widget" && resizeSides(item.widget.widgetType).map((side) => (
                          // A side: drag it to resize (a tap steps sizes, as the corner does); the corner
                          // button is the one keyboards and screen readers use.
                          <div
                            key={side}
                            data-cell-action
                            aria-hidden="true"
                            onPointerDown={onHandlePointerDown(item, side)}
                            onClick={() => resize(item)}
                            style={{ touchAction: "none" }}
                            className={`absolute z-20 ${SIDE_HANDLE[side].box}`}
                          >
                            <span className={`absolute rounded-full bg-white/80 shadow-[0_0_4px_rgb(0_0_0/0.4)] ${SIDE_HANDLE[side].grip}`} />
                          </div>
                        ))}
                        {item.kind === "widget" && phoneWidgetSizes(item.widget.widgetType).length > 1 && (
                          <button
                            type="button"
                            data-cell-action
                            onPointerDown={onHandlePointerDown(item, "corner")}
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
          // A dot per page, and a marker over them that follows the pages as they move.
          <div className="relative flex gap-2" aria-hidden="true">
            {shown.map((_, i) => (
              <span key={i} className="size-[7px] rounded-full bg-foreground opacity-35 [box-shadow:0_0_0_1px_var(--background)]" />
            ))}
            <span ref={markerRef} data-page-marker className="absolute left-0 top-0 size-[7px] rounded-full bg-foreground opacity-90" />
          </div>
        ) : null}
      </div>

      {/* While editing, the floating bar's place holds Add widget, Wallpaper and Done. */}
      {editing && (
        <div ref={editBar} role="toolbar" data-home-editing="" data-no-wallpaper-tap aria-label={shell("editHome")} className={`${FLOATING_BAR_CLASS} gap-1.5 px-2`}>
          <button type="button" onClick={() => setAddOpen(true)} className="inline-flex h-12 flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-full text-[15px] font-semibold hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring">
            <Plus className="size-[18px]" />{t("addWidget")}
          </button>
          <button type="button" onClick={onOpenWallpaper} className="inline-flex h-12 flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-full text-[15px] font-medium hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring">
            <ImageIcon className="size-[18px]" />{t("wallpaper")}
          </button>
          <button type="button" onClick={() => setEditing(false)} className="inline-flex h-12 flex-1 items-center justify-center gap-1.5 rounded-full bg-primary text-[15px] font-semibold text-primary-foreground hover:bg-primary/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
            <Check className="size-[18px]" />{t("done")}
          </button>
        </div>
      )}

      {drag && dragged && typeof document !== "undefined" && createPortal(
        <div
          ref={ghostRef}
          aria-hidden="true"
          className="pointer-events-none fixed z-[90] [filter:drop-shadow(0_12px_22px_rgb(0_0_0/0.25))]"
          style={{ left: drag.left, top: drag.top, width: drag.w, height: drag.h, transformOrigin: `${drag.dx}px ${drag.dy}px` }}
        >
          {renderTile(dragged)}
        </div>,
        document.body,
      )}

      <BottomSheet open={addOpen} onClose={() => setAddOpen(false)} title={t("addWidget")} closeLabel={shell("close")} height="86dvh">
        {renderWidgetGallery(() => setAddOpen(false))}
        {offHome.length > 0 && (
          <>
            <h3 className="mb-1.5 mt-6 px-1 text-[13px] font-semibold text-muted-foreground">{t("putBack")}</h3>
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

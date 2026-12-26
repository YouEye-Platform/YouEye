"use client";

/**
 * DesktopHome — the home on a computer or a tablet: pages of freely placed widgets.
 *
 * - Pages: arrows at the middle of the left and right sides (no left one on the first page; on the last page the
 *   right one is a + that adds an empty page and turns to it, but not on an empty last page). No dots: while a
 *   page turns a small "2 of 3" shows at the bottom and fades out after it, and screen readers hear "Page 2 of 3".
 *   Also ← → Page Up/Down Home End, a sideways two-finger trackpad swipe (one page per gesture), and a drag on an
 *   empty spot or a touch swipe anywhere, which follows the pointer and settles by distance or speed (a swipe
 *   never adds a page). Turning is the push spring of @youeye/motion. An empty page shows "Add a widget"; leaving
 *   it while still empty (outside edit mode) removes it, and edit mode ending drops every empty page. The page in
 *   view is remembered on this device.
 * - Edit mode: widgets move and resize freely (percentages of the page, as saved before), snapping within 8 px to
 *   the page's edges and centre, to other widgets' edges and centres, and to a 16 px gap beside another widget,
 *   with a line for what it snapped to (Alt or Option places freely). A widget held at the screen's side for
 *   0.6 s goes to the page beyond (a new one past the last). Arrows move a focused widget 10 px, Shift and arrows
 *   resize it. The server's name keeps its shape: its corners make it bigger or smaller, Shift and arrows by 10 px,
 *   and near the size it usually has it takes just that (Escape, handled by the Edit home toolbar, closes a gallery and then leaves). On a touch screen, holding a widget for 0.45 s starts edit mode with it picked up.
 *
 * Every widget lives in one layer over the pages' track (its page's offset added to its place), so carrying one
 * to another page never mounts it again.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { useTranslations } from "next-intl";
import { ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { animate, fade, prefersReducedMotion, releaseVelocity, settle, spring, suppressNextClick, type PointerSample, type SpringHandle } from "@youeye/motion";
import { WidgetContainer } from "./widget-container";
import { getWidgetMeta } from "@/components/widgets";
import {
  carryPlacement,
  closeUpPages,
  pageCount,
  pageKeyAction,
  pageOf,
  rememberedPage,
  rubberBand,
  sideButtons,
  wheelStart,
  wheelStep,
} from "@/lib/hooks/home-pages.mjs";
import { shownBox } from "./widget-auto-size";
import { MAX_TITLE_SCALE, MIN_TITLE_SCALE, TITLE_ROOM, TITLE_WINDOW_MARGIN, largestTitleScale, titleScale } from "@/components/widgets/title-size";
import { nudge, resizeInProportion, snapMove, snapResize, type GuideBox, type Guides, type ResizeCorner, type ResizeSide } from "@/lib/hooks/widget-guides.mjs";
import type { WidgetData } from "./widget-grid";

/** Never smaller than this while resizing (px). */
const MIN_W = 60;
const MIN_H = 30;
/** A touch held this long starts edit mode (on a widget: picked up). */
const HOLD_MS = 450;
/** A pointer that moves further than this is swiping, not holding. */
const SLOP = 8;
/** Held this close to the home's side for this long, a moved widget goes to the page beyond. */
const EDGE_PX = 40;
const CARRY_MS = 600;
/** The side arrows come up when the pointer is this near their side. */
const NEAR_PX = 140;
/** The "2 of 3" stays this long after a turn ends. */
const POSITION_MS = 1200;
/** Where the page in view is kept on the device, per account. */
const pageKey = (account: string) => `youeye:home:page:${account}`;

type Box = Pick<WidgetData, "positionX" | "positionY" | "width" | "height">;
type Size = { width: number; height: number };

export interface DesktopHomeProps {
  widgets: WidgetData[];
  editing: boolean;
  onEditingChange: (editing: boolean) => void;
  /** A widget moved, resized or carried to another page (percentages of the page). */
  onBoxChange: (id: string, box: Partial<Box> & { page?: number; titleScale?: number }) => void;
  /** Every widget at once, from the latest ones (empty pages closed up). */
  onWidgetsReplace: (update: (widgets: WidgetData[]) => WidgetData[]) => void;
  onPositionChange: (id: string, x: number, y: number) => void;
  onSizeChange: (id: string, width: number, height: number) => void;
  onRemove: (id: string) => void;
  onSettingsOpen: (id: string) => void;
  /** "Add a widget" on an empty page. */
  onAddWidget: () => void;
  /** The page in view changed (new widgets go there). */
  onPageChange: (page: number) => void;
  /** A widget's declared min and max size (percentages of the page). */
  sizeLimits: (widget: WidgetData) => { min?: Size; max?: Size };
  /** What a widget is called. */
  nameOf: (widget: WidgetData) => string;
  /** Whose home this is (the page in view is remembered per account). */
  account: string;
  /** How far a panel open at the left (a gallery) reaches into the home, in px: the left arrow and the
   *  carry edge sit past it. */
  leftReach?: number;
}

interface Act {
  pointer: number;
  id: string;
  side: ResizeSide | null;
  x: number;
  y: number;
  from: GuideBox;
  /** A title's size when it was picked up (a factor of its usual one). */
  scale: number;
  lift: Animation | null;
}

interface Swipe {
  pointer: number;
  x: number;
  y: number;
  base: number;
  on: boolean;
  samples: PointerSample[];
}

/** Whether `el` (or something it is in, up to `root`) scrolls sideways itself (a widget's tab row): a
 *  swipe or a sideways wheel there is its own, not the pages'. */
function scrollsSideways(el: Element | null, root: Element | null) {
  for (let node = el; node && node !== root; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowX;
    if ((overflow === "auto" || overflow === "scroll") && node.scrollWidth > node.clientWidth + 1) return true;
  }
  return false;
}

const typingTarget = (el: Element | null) =>
  !!el?.closest?.("input, textarea, select, [contenteditable=''], [contenteditable='true'], [role='dialog'], [role='menu'], [role='listbox']");

/** Where a widget stands on the page (px), as it is shown. */
const pxBox = (w: WidgetData, a: Size): GuideBox => {
  const { positionX, positionY, width, height } = shownBox(w, titleScale(w.settings) !== 1);
  return { x: (positionX / 100) * a.width, y: (positionY / 100) * a.height, w: (width / 100) * a.width, h: (height / 100) * a.height };
};
const percentBox = (b: GuideBox, a: Size): Box => ({
  positionX: (b.x / a.width) * 100,
  positionY: (b.y / a.height) * 100,
  width: (b.w / a.width) * 100,
  height: (b.h / a.height) * 100,
});
/** A widget's size limits in px of the page: its declared min and max, never smaller than MIN_W × MIN_H. */
function limitsPx(limits: { min?: Size; max?: Size }, a: Size) {
  const { min, max } = limits;
  return {
    min: { w: Math.max(MIN_W, ((min?.width ?? 0) / 100) * a.width), h: Math.max(MIN_H, ((min?.height ?? 0) / 100) * a.height) },
    max: { w: max ? (max.width / 100) * a.width : undefined, h: max ? (max.height / 100) * a.height : undefined },
  };
}
/** The part of a widget that lifts while it is held. */
const bodyOf = (root: HTMLElement | null, id: string) =>
  root?.querySelector<HTMLElement>(`[data-widget-id="${CSS.escape(id)}"] > [data-widget-body]`) ?? null;

export function DesktopHome({
  widgets,
  editing,
  onEditingChange,
  onBoxChange,
  onWidgetsReplace,
  onPositionChange,
  onSizeChange,
  onRemove,
  onSettingsOpen,
  onAddWidget,
  onPageChange,
  sizeLimits,
  nameOf,
  account,
  leftReach = 0,
}: DesktopHomeProps) {
  const t = useTranslations("widgetGrid");
  const rootRef = useRef<HTMLDivElement>(null);
  const homeRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const positionRef = useRef<HTMLDivElement>(null);
  const [homeSize, setHomeSize] = useState({ width: 0, height: 0 });
  const [page, setPage] = useState(0);
  /** Pages shown beyond the widgets' own (an empty page added by +). */
  const [shownPages, setShownPages] = useState(1);
  // Edit mode ending forgets the empty pages added while editing (set during render, React's pattern for state that follows a prop).
  const [shownFor, setShownFor] = useState(editing);
  if (shownFor !== editing) {
    setShownFor(editing);
    if (!editing) setShownPages(1);
  }
  const [near, setNear] = useState<{ left: boolean; right: boolean }>({ left: false, right: false });
  const [announce, setAnnounce] = useState("");
  const [position, setPosition] = useState("");
  /** The widget being moved or resized, what it snapped to, and its size while resizing. */
  const [held, setHeld] = useState<{ id: string; guides: Guides; page: number; resizing: boolean; sizeTag: string | null } | null>(null);
  /** Each title's usual size (px), as it last said. */
  const usualSizes = useRef(new Map<string, Size>());
  const rememberUsual = useCallback((id: string, usual: Size) => { usualSizes.current.set(id, usual); }, []);

  const count = Math.max(pageCount(widgets), shownPages);
  // A page is the whole home, as before pages, so a layout saved then stays where it was; the side
  // arrows sit over it, quiet until the pointer comes near.
  const area = homeSize;
  const pageWidgets = useCallback((p: number) => widgets.filter((w) => pageOf(w) === p), [widgets]);
  const sides = sideButtons(page, count, pageWidgets(page).length === 0);

  // ── Sizes ─────────────────────────────────────────────────────────────────────────────────────────
  useLayoutEffect(() => {
    const el = homeRef.current;
    if (!el) return;
    const measure = () => setHomeSize({ width: el.clientWidth, height: el.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // What the listeners (set once) need from the latest render.
  const live = useRef({ widgets, editing, count, page, area, homeW: homeSize.width, sizeLimits, onBoxChange, onEditingChange, leftReach });
  useLayoutEffect(() => {
    live.current = { widgets, editing, count, page, area, homeW: homeSize.width, sizeLimits, onBoxChange, onEditingChange, leftReach };
  });

  // ── The track ─────────────────────────────────────────────────────────────────────────────────────
  const tx = useRef(0);
  const turning = useRef<SpringHandle | null>(null);
  /** The page a turn still running (or cut short by a swipe) is leaving, so it is dropped when empty. */
  const leaving = useRef<number | null>(null);
  const swipe = useRef<Swipe | null>(null);
  const act = useRef<Act | null>(null);
  const setX = useCallback((x: number) => {
    tx.current = x;
    if (trackRef.current) trackRef.current.style.transform = `translate3d(${x}px, 0, 0)`;
  }, []);

  // Where the track rests when nothing moves it: the page in view (after a resize, a page dropped, a reload).
  useLayoutEffect(() => {
    if (turning.current || swipe.current?.on) return;
    setX(-page * homeSize.width);
  }, [page, homeSize.width, count, setX]);

  // The page last seen on this device, once the widgets are known.
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current) return;
    restored.current = true;
    let stored: string | null = null;
    try { stored = window.localStorage.getItem(pageKey(account)); } catch { /* storage refused */ }
    const at = rememberedPage(stored, pageCount(widgets));
    if (at) setPage(at);
  }, [widgets, account]);
  useEffect(() => {
    try { window.localStorage.setItem(pageKey(account), String(page)); } catch { /* storage refused */ }
    onPageChange(page);
  }, [page, onPageChange, account]);

  // ── "2 of 3" while a page turns ──────────────────────────────────────────────────────────────────
  const positionTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const positionShown = useRef(false);
  const showPosition = useCallback((at: number, total: number) => {
    if (positionTimer.current) clearTimeout(positionTimer.current);
    if (total < 2) return;
    setPosition(t("pageShort", { n: at + 1, total }));
    setAnnounce(t("pageOf", { n: at + 1, total }));
    const el = positionRef.current;
    if (!el || positionShown.current) return;
    positionShown.current = true;
    if (prefersReducedMotion()) el.style.opacity = "1";
    else { el.style.opacity = "1"; fade(el, 0, 1); }
  }, [t]);
  const hidePositionSoon = useCallback(() => {
    if (positionTimer.current) clearTimeout(positionTimer.current);
    positionTimer.current = setTimeout(() => {
      const el = positionRef.current;
      if (!el || !positionShown.current) return;
      positionShown.current = false;
      el.style.opacity = "0";
      if (!prefersReducedMotion()) fade(el, 1, 0);
    }, POSITION_MS);
  }, []);
  useEffect(() => () => { if (positionTimer.current) clearTimeout(positionTimer.current); }, []);

  /** Leaving an empty page outside edit mode removes it (the pages after it move down). */
  const dropLeftPage = useCallback((left: number, now: number) => {
    const { widgets: all, editing: editingNow, count: total } = live.current;
    if (editingNow || left === now || total < 2 || all.some((w) => pageOf(w) === left)) return;
    const closed = left < pageCount(all) ? closeUpPages(all, now) : null;
    const at = closed ? closed.page : left < now ? now - 1 : now;
    // The pages there are once it has gone: those holding widgets, up to the one turned to.
    const fewer = Math.max(1, pageCount(closed ? closed.widgets : all), at + 1);
    setShownPages(fewer);
    if (closed) onWidgetsReplace((latest) => closeUpPages(latest, now).widgets);
    if (at !== now) setPage(at);
    // The "2 of 3" still showing counts the pages there are now.
    if (positionShown.current) setPosition(t("pageShort", { n: at + 1, total: fewer }));
  }, [onWidgetsReplace, t]);

  /** Turn to a page (held to the pages there are), springing from where the track is at `velocity` px/s. */
  const go = useCallback((target: number, velocity = 0) => {
    const { count: total, homeW } = live.current;
    const from = live.current.page;
    const to = Math.max(0, Math.min(total - 1, target));
    // A turn cut short still leaves the page it was leaving.
    const left = leaving.current ?? from;
    turning.current?.stop();
    turning.current = null;
    if (to !== from) {
      live.current = { ...live.current, page: to };
      setPage(to);
      showPosition(to, total);
      if (prefersReducedMotion()) fade(trackRef.current, 0, 1);
    }
    leaving.current = left;
    // With reduced motion the spring ends before it returns, so the handle is kept only while it runs.
    let handle: SpringHandle | null = null;
    let ended = false;
    handle = spring({
      from: tx.current,
      to: -to * homeW,
      velocity,
      name: "push",
      onUpdate: setX,
      onDone: () => {
        ended = true;
        if (turning.current === handle) turning.current = null;
        leaving.current = null;
        hidePositionSoon();
        dropLeftPage(left, to);
      },
    });
    if (!ended) turning.current = handle;
  }, [setX, showPosition, hidePositionSoon, dropLeftPage]);

  /** A turn still running ends at once where it was going (a widget picked up mid-turn). */
  const finishTurn = useCallback(() => {
    if (!turning.current) return;
    turning.current.stop();
    turning.current = null;
    setX(-live.current.page * live.current.homeW);
    const left = leaving.current;
    leaving.current = null;
    hidePositionSoon();
    if (left !== null) dropLeftPage(left, live.current.page);
  }, [setX, hidePositionSoon, dropLeftPage]);
  useEffect(() => () => { turning.current?.stop(); }, []);

  /** + on the last page: an empty page, turned to. */
  const addPage = useCallback(() => {
    const total = live.current.count + 1;
    setShownPages(total);
    live.current = { ...live.current, count: total };
    go(total - 1);
  }, [go]);

  // Edit mode ending drops every empty page (the save closes the gap); the view stays with its page.
  const wasEditing = useRef(editing);
  useEffect(() => {
    if (wasEditing.current === editing) return;
    wasEditing.current = editing;
    if (editing) return;
    const closed = closeUpPages(widgets, page);
    if (closed.changed) onWidgetsReplace((latest) => closeUpPages(latest, page).widgets);
    if (closed.page !== page) go(closed.page);
  }, [editing, widgets, page, onWidgetsReplace, go]);

  // ── A sideways trackpad swipe ─────────────────────────────────────────────────────────────────────
  useEffect(() => {
    const el = homeRef.current;
    if (!el) return;
    let state = wheelStart();
    const onWheel = (e: WheelEvent) => {
      if (act.current || swipe.current?.on) return;
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && scrollsSideways(e.target instanceof Element ? e.target : null, el)) return;
      const step = wheelStep(state, e, performance.now());
      state = step.state;
      if (!step.handled) return;
      e.preventDefault();
      if (step.turn) go(live.current.page + step.turn);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [go]);

  // The side arrows come up when the mouse is near their side.
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      if (e.pointerType !== "mouse") return;
      const r = homeRef.current?.getBoundingClientRect();
      if (!r) return;
      const inside = e.clientY >= r.top && e.clientY <= r.bottom;
      const fromLeft = e.clientX - r.left - live.current.leftReach;
      const next = { left: inside && fromLeft >= 0 && fromLeft < NEAR_PX, right: inside && r.right - e.clientX < NEAR_PX };
      setNear((now) => (now.left === next.left && now.right === next.right ? now : next));
    };
    window.addEventListener("pointermove", onMove);
    return () => window.removeEventListener("pointermove", onMove);
  }, []);

  // ── Moving and resizing (edit mode) ──────────────────────────────────────────────────────────────
  /** The title `w` resized by a corner from `from`, the pointer moved by `dx`, `dy`; saved with its size in one go. */
  const resizeTitle = useCallback((w: WidgetData, from: { box: GuideBox; scale: number }, side: ResizeCorner, dx: number, dy: number, others: GuideBox[], free: boolean) => {
    const { area: a } = live.current;
    const usual = usualSizes.current.get(w.id);
    if (!usual) return null;
    const next = resizeInProportion({
      start: from.box, side, dx, dy, scale: from.scale, size: { w: usual.width, h: usual.height }, room: TITLE_ROOM, area: a, others, free,
      min: MIN_TITLE_SCALE, max: largestTitleScale(usual, window.innerWidth - TITLE_WINDOW_MARGIN, a.height),
    });
    live.current.onBoxChange(w.id, { ...percentBox(next.box, a), titleScale: next.scale });
    return next;
  }, []);
  /** The size a title has now: what was saved, as far as this window has room for it. */
  const shownScale = useCallback((w: WidgetData) => {
    const usual = usualSizes.current.get(w.id);
    const most = usual ? largestTitleScale(usual, window.innerWidth - TITLE_WINDOW_MARGIN, live.current.area.height) : MAX_TITLE_SCALE;
    return Math.min(titleScale(w.settings), most);
  }, []);

  const nudgeWidget = useCallback((id: string, key: string, resize: boolean) => {
    const { widgets: all, area: a } = live.current;
    const w = all.find((x) => x.id === id);
    if (!w || a.width <= 0) return;
    const meta = getWidgetMeta(w.widgetType);
    if (resize && meta?.resize === "scale") {
      const usual = usualSizes.current.get(id);
      if (!usual) return;
      const step = key === "ArrowRight" || key === "ArrowDown" ? 10 : -10;
      const from = { box: pxBox(w, a), scale: shownScale(w) };
      // Along the diagonal, so it gets just that much wider or narrower; past its usual size it stops there first.
      const crosses = (from.scale - 1) * (from.scale + step / usual.width - 1) < -1e-9;
      const dx = crosses || Math.abs(from.scale + step / usual.width - 1) * usual.width < 1 ? (1 - from.scale) * usual.width : step;
      const next = resizeTitle(w, from, "se", dx, (dx * usual.height) / usual.width, [], true);
      if (next?.usual) setAnnounce(t("usualSize"));
      return;
    }
    const next = nudge({ box: pxBox(w, a), key, resize, area: a, ...limitsPx(live.current.sizeLimits(w), a), widthOnly: !!meta?.autoFit });
    live.current.onBoxChange(id, percentBox(next, a));
  }, [resizeTitle, shownScale, t]);

  const edgeTimer = useRef<{ side: -1 | 1; timer: ReturnType<typeof setTimeout> } | null>(null);
  const clearEdge = useCallback(() => { if (edgeTimer.current) { clearTimeout(edgeTimer.current.timer); edgeTimer.current = null; } }, []);
  const press = useRef<{ pointer: number; timer: ReturnType<typeof setTimeout>; x: number; y: number } | null>(null);
  const cancelPress = useCallback(() => { if (press.current) { clearTimeout(press.current.timer); press.current = null; } }, []);

  /** Pick a widget up (to move it, or by a side to resize it). */
  const begin = useCallback((id: string, side: ResizeSide | null, x: number, y: number, pointer: number) => {
    const { widgets: all, area: a } = live.current;
    const w = all.find((one) => one.id === id);
    if (!w || a.width <= 0) return;
    finishTurn();
    swipe.current = null;
    const lift = side ? null : animate(bodyOf(rootRef.current, id), [{ transform: "none" }, { transform: "scale(1.03)" }], "lift", { fill: "forwards" });
    act.current = { pointer, id, side, x, y, from: pxBox(w, a), scale: shownScale(w), lift };
    setHeld({ id, guides: { x: null, y: null }, page: pageOf(w), resizing: side !== null, sizeTag: null });
    getSelection()?.removeAllRanges();
  }, [finishTurn, shownScale]);

  /** A widget carried to the page beyond `side`: put down there, at the side it came in from. */
  const carry = useCallback((side: -1 | 1) => {
    const a = act.current;
    if (!a) return;
    const { widgets: all, count: total, page: at } = live.current;
    const w = all.find((one) => one.id === a.id);
    if (!w) return;
    const to = at + side;
    if (to < 0) return;
    if (to >= total) {
      // A new page past the last, unless the widget is alone on its page (that would only move the empty page).
      if (!all.some((o) => o.id !== w.id && pageOf(o) === at)) return;
      setShownPages(total + 1);
      live.current = { ...live.current, count: total + 1 };
    }
    act.current = null;
    clearEdge();
    setHeld(null);
    a.lift?.cancel();
    // Carried right, it arrives past an open gallery down the left, so it stays in sight and can be picked up.
    const { area: pageArea, leftReach: covered } = live.current;
    live.current.onBoxChange(w.id, { ...carryPlacement(w, side, pageArea.width > 0 ? (covered / pageArea.width) * 100 : 0), page: to });
    go(to);
    animate(bodyOf(rootRef.current, w.id), [{ transform: `translateX(${side * -40}px)`, opacity: 0.6 }, { transform: "none", opacity: 1 }], "reflow");
  }, [go, clearEdge]);

  const watchEdge = useCallback((clientX: number) => {
    const r = homeRef.current?.getBoundingClientRect();
    const side = !r ? 0 : clientX < r.left + live.current.leftReach + EDGE_PX ? -1 : clientX > r.right - EDGE_PX ? 1 : 0;
    if (!side) { clearEdge(); return; }
    if (edgeTimer.current?.side === side) return;
    clearEdge();
    edgeTimer.current = { side, timer: setTimeout(() => { edgeTimer.current = null; carry(side); }, CARRY_MS) };
  }, [carry, clearEdge]);

  const moveAct = useCallback((e: PointerEvent) => {
    const a = act.current;
    if (!a) return;
    const { widgets: all, area: size } = live.current;
    const w = all.find((one) => one.id === a.id);
    if (!w || size.width <= 0) return;
    const others = all.filter((o) => o.id !== w.id && pageOf(o) === pageOf(w)).map((o) => pxBox(o, size));
    const dx = e.clientX - a.x;
    const dy = e.clientY - a.y;
    const free = e.altKey;
    if (!a.side) {
      const { box, guides } = snapMove({ box: { ...a.from, x: a.from.x + dx, y: a.from.y + dy }, area: size, others, free });
      live.current.onBoxChange(w.id, { positionX: (box.x / size.width) * 100, positionY: (box.y / size.height) * 100 });
      setHeld((h) => (h ? { ...h, guides } : h));
      watchEdge(e.clientX);
      return;
    }
    const meta = getWidgetMeta(w.widgetType);
    if (meta?.resize === "scale") {
      if (a.side.length !== 2) return;
      const next = resizeTitle(w, { box: a.from, scale: a.scale }, a.side as ResizeCorner, dx, dy, others, free);
      if (next) setHeld((h) => (h ? { ...h, guides: next.guides, sizeTag: next.usual ? t("usualSize") : `${Math.round(next.box.w)} × ${Math.round(next.box.h)}` } : h));
      return;
    }
    const { box, guides } = snapResize({ start: a.from, side: a.side, dx, dy, area: size, others, free, ...limitsPx(live.current.sizeLimits(w), size), widthOnly: !!meta?.autoFit });
    live.current.onBoxChange(w.id, percentBox(box, size));
    setHeld((h) => (h ? { ...h, guides, sizeTag: `${Math.round(box.w)} × ${Math.round(box.h)}` } : h));
  }, [watchEdge, resizeTitle, t]);

  const endAct = useCallback(() => {
    const a = act.current;
    act.current = null;
    clearEdge();
    setHeld(null);
    if (a?.lift) {
      a.lift.cancel();
      animate(bodyOf(rootRef.current, a.id), [{ transform: "scale(1.03)" }, { transform: "none" }], "reflow");
    }
  }, [clearEdge]);

  const refocus = useRef(false);
  /** The kind of the last press on the home ("mouse", "touch", "pen"). */
  const lastPointer = useRef("");

  // ── Keys ──────────────────────────────────────────────────────────────────────────────────────────
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      // While a widget is held, Escape stays with it (the toolbar would leave editing under the finger).
      if (act.current) { if (e.key === "Escape") e.preventDefault(); return; }
      const target = e.target instanceof Element ? e.target : null;
      // Only keys meant for the home: on the page itself or inside it (not in a dialog, a menu or a field).
      if (target && target !== document.body && !rootRef.current?.contains(target)) return;
      const typing = typingTarget(target);
      const { editing: editingNow, page: at, count: total } = live.current;
      const focused = editingNow ? target?.closest<HTMLElement>("[data-widget-id]") : null;
      if (focused && e.key.startsWith("Arrow") && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        nudgeWidget(focused.dataset.widgetId!, e.key, e.shiftKey);
        return;
      }
      const action = pageKeyAction(e, { typing, widgetFocused: !!focused });
      if (!action) return;
      e.preventDefault();
      // A focused arrow that goes away with this turn hands its focus on, as after a click.
      if (document.activeElement?.closest("[data-home-arrow]")) refocus.current = true;
      go(action === "prev" ? at - 1 : action === "next" ? at + 1 : action === "first" ? 0 : total - 1);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [go, nudgeWidget]);

  // ── One set of pointer listeners: swipes, holds, moves and resizes ───────────────────────────────

  const onEditPointerDown = useCallback((e: ReactPointerEvent<HTMLElement>, id: string, side: ResizeSide | null) => {
    if (e.button > 0 || act.current) return;
    e.preventDefault();
    cancelPress();
    begin(id, side, e.clientX, e.clientY, e.pointerId);
  }, [begin, cancelPress]);

  const onHomePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    lastPointer.current = e.pointerType;
    if (e.button > 0 || act.current || swipe.current) return;
    const target = e.target as HTMLElement;
    if (target.closest("[data-home-control]")) return;
    const widget = target.closest<HTMLElement>("[data-widget-id]");
    const mouse = e.pointerType === "mouse";
    // A drag on an empty spot (or a touch anywhere but a row that scrolls sideways itself) turns the page.
    if ((!widget || !mouse) && !scrollsSideways(target, homeRef.current)) {
      if (mouse) e.preventDefault();
      const base = turning.current ? turning.current.stop() : tx.current;
      turning.current = null;
      setX(base);
      swipe.current = { pointer: e.pointerId, x: e.clientX, y: e.clientY, base, on: false, samples: [[performance.now(), e.clientX, e.clientY]] };
    }
    // A touch hold (on a widget or an empty spot) starts edit mode; on a widget it picks it up.
    if (!live.current.editing && !mouse) {
      const x = e.clientX;
      const y = e.clientY;
      const id = widget?.dataset.widgetId;
      const pointer = e.pointerId;
      // One hold at a time: a second finger's press replaces the first, whose timer goes with it.
      cancelPress();
      press.current = {
        pointer, x, y,
        timer: setTimeout(() => {
          press.current = null;
          swipe.current = null;
          setX(-live.current.page * live.current.homeW);
          navigator.vibrate?.(10);
          suppressNextClick();
          live.current.onEditingChange(true);
          if (id) begin(id, null, x, y, pointer);
        }, HOLD_MS),
      };
    }
  };

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      // Each press follows its own pointer; a second finger never moves it.
      if (press.current?.pointer === e.pointerId && Math.hypot(e.clientX - press.current.x, e.clientY - press.current.y) > SLOP) cancelPress();
      if (act.current) { if (act.current.pointer === e.pointerId) moveAct(e); return; }
      const s = swipe.current;
      if (!s || s.pointer !== e.pointerId) return;
      const dx = e.clientX - s.x;
      if (!s.on && Math.abs(dx) > SLOP && Math.abs(dx) > Math.abs(e.clientY - s.y)) {
        s.on = true;
        cancelPress();
        getSelection()?.removeAllRanges();
      }
      if (!s.on) return;
      s.samples.push([performance.now(), e.clientX, e.clientY]);
      if (s.samples.length > 12) s.samples.shift();
      const { count: total, homeW } = live.current;
      setX(rubberBand(s.base + dx, -(total - 1) * homeW, 0));
    };
    const onUp = (e: PointerEvent) => {
      if (press.current?.pointer === e.pointerId) cancelPress();
      if (act.current) { if (act.current.pointer === e.pointerId) endAct(); return; }
      const s = swipe.current;
      if (!s || s.pointer !== e.pointerId) return;
      swipe.current = null;
      const { page: at, homeW } = live.current;
      if (!s.on) {
        if (s.base !== -at * homeW) go(at);
        return;
      }
      suppressNextClick();
      const cancelled = e.type === "pointercancel";
      const { vx } = releaseVelocity(s.samples);
      const dir = cancelled ? 0 : settle({ offset: tx.current + at * homeW, size: homeW, velocity: vx, past: 0.25 });
      // A swipe never adds a page: past the last it springs back.
      go(at - dir, cancelled ? 0 : vx);
    };
    // Only a widget being moved or the pages being swiped keep the finger; a list in a widget still scrolls.
    const onTouchMove = (e: TouchEvent) => { if ((act.current || swipe.current?.on) && e.cancelable) e.preventDefault(); };
    const onSelectStart = (e: Event) => { if (press.current || act.current || swipe.current?.on) e.preventDefault(); };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    const home = homeRef.current;
    home?.addEventListener("touchmove", onTouchMove, { passive: false });
    document.addEventListener("selectstart", onSelectStart);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      home?.removeEventListener("touchmove", onTouchMove);
      document.removeEventListener("selectstart", onSelectStart);
      cancelPress();
      clearEdge();
    };
  }, [moveAct, endAct, go, setX, cancelPress, clearEdge]);

  // An arrow that goes away with its turn (none before the first page, none on an empty last page) hands
  // its focus on: to the page's "Add a widget" when the page is empty, else to the other arrow.
  useEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    const root = rootRef.current;
    if (!root || (document.activeElement && document.activeElement !== document.body)) return;
    const target = root.querySelector<HTMLElement>(`[data-page-add="${page}"]`) ?? root.querySelector<HTMLElement>("[data-home-arrow]");
    target?.focus();
  }, [page, count]);

  // ── Drawing ───────────────────────────────────────────────────────────────────────────────────────
  const W = homeSize.width;
  const ready = W > 0 && area.width > 0;
  const pages = Array.from({ length: count }, (_, p) => p);
  const guideStyle = (axis: "x" | "y", kind: string): CSSProperties => {
    const stroke = kind === "page-centre" ? 2 : 1;
    const dashed = kind === "gap";
    return axis === "x"
      ? { top: 0, bottom: 0, width: stroke, marginLeft: -stroke / 2, ...(dashed ? { borderLeft: "1px dashed #ec4899" } : { background: "#ec4899" }) }
      : { left: 0, right: 0, height: stroke, marginTop: -stroke / 2, ...(dashed ? { borderTop: "1px dashed #ec4899" } : { background: "#ec4899" }) };
  };
  const arrowClass = "absolute top-1/2 z-30 grid size-10 -translate-y-1/2 place-items-center rounded-full border border-border/80 bg-card/80 text-foreground shadow-[0_4px_14px_-6px_rgb(0_0_0/0.35)] backdrop-blur-xl transition-[left,opacity,background-color] duration-150 motion-reduce:transition-none hover:bg-card hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:size-11";

  return (
    <div ref={rootRef} className="absolute inset-0">
      <div
        ref={homeRef}
        onPointerDown={onHomePointerDown}
        onContextMenu={(e) => {
          // A touch hold edits the home, so its menu never comes up; a mouse keeps its own (outside editing).
          // A browser whose contextmenu carries no pointer type: the press that led to it says.
          const kind = (e.nativeEvent as Partial<PointerEvent>).pointerType ?? lastPointer.current;
          if (editing || kind === "touch" || kind === "pen") e.preventDefault();
        }}
        onScroll={(e) => { e.currentTarget.scrollLeft = 0; e.currentTarget.scrollTop = 0; }}
        role="region"
        aria-label={t("pages")}
        className={`absolute inset-0 z-10 overflow-hidden [-webkit-touch-callout:none] ${held ? "select-none" : ""} ${held && !held.resizing ? "cursor-grabbing" : ""}`}
        style={{ touchAction: "pan-y pinch-zoom" }}
      >
        <div ref={trackRef} className="absolute inset-0 will-change-transform">
          {ready && pages.map((p) => {
            const empty = pageWidgets(p).length === 0;
            return (
              <section
                key={p}
                aria-label={t("pageOf", { n: p + 1, total: count })}
                inert={p !== page || undefined}
                className="absolute inset-y-0"
                style={{ left: p * W, width: W }}
              >
                <div className="absolute inset-0">
                  {held && held.page === p && (
                    <div className="pointer-events-none absolute inset-0 z-[60]" aria-hidden="true">
                      {held.guides.x && <i className="absolute" style={{ left: held.guides.x.at, ...guideStyle("x", held.guides.x.kind) }} />}
                      {held.guides.y && <i className="absolute" style={{ top: held.guides.y.at, ...guideStyle("y", held.guides.y.kind) }} />}
                    </div>
                  )}
                  {empty && (
                    <button
                      type="button"
                      data-home-control
                      data-page-add={p}
                      onClick={onAddWidget}
                      className="absolute left-1/2 top-[45%] inline-flex h-10 -translate-x-1/2 -translate-y-1/2 items-center gap-2 rounded-full border border-border/80 bg-card/70 px-4 text-sm text-foreground opacity-85 backdrop-blur-xl transition-opacity hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-ring"
                    >
                      <Plus className="size-4" />
                      {t("addWidgetHere")}
                    </button>
                  )}
                </div>
              </section>
            );
          })}
          {ready && widgets.map((widget) => {
            const p = pageOf(widget);
            return (
              <WidgetContainer
                key={widget.id}
                widget={widget}
                name={nameOf(widget)}
                isEditMode={editing}
                containerSize={area}
                offset={{ x: p * W, y: 0 }}
                inert={p !== page}
                active={held?.id === widget.id}
                resizing={held?.id === widget.id && held.resizing}
                onUsualSize={rememberUsual}
                sizeTag={held?.id === widget.id ? held.sizeTag : null}
                onEditPointerDown={onEditPointerDown}
                onPositionChange={onPositionChange}
                onSizeChange={onSizeChange}
                onRemove={onRemove}
                onSettingsOpen={onSettingsOpen}
              />
            );
          })}
        </div>
      </div>

      {/* The side arrows: quiet at rest, full when the pointer is near their side or one has focus. */}
      {sides.prev && (
        <button
          type="button"
          data-home-control
          data-home-arrow
          onClick={() => { refocus.current = true; go(page - 1); }}
          aria-label={t("previousPage")}
          title={t("previousPage")}
          style={{ left: leftReach || 16 }}
          className={`${arrowClass} ${near.left ? "opacity-100" : "opacity-40 pointer-coarse:opacity-60"}`}
        >
          <ChevronLeft className="size-5" />
        </button>
      )}
      {sides.next && (
        <button
          type="button"
          data-home-control
          data-home-arrow
          onClick={() => { refocus.current = true; if (sides.next === "add") addPage(); else go(page + 1); }}
          aria-label={sides.next === "add" ? t("addPage") : t("nextPage")}
          title={sides.next === "add" ? t("addPage") : t("nextPage")}
          className={`${arrowClass} right-4 ${near.right ? "opacity-100" : "opacity-40 pointer-coarse:opacity-60"}`}
        >
          {sides.next === "add" ? <Plus className="size-5" /> : <ChevronRight className="size-5" />}
        </button>
      )}

      <div
        ref={positionRef}
        aria-hidden="true"
        className="pointer-events-none absolute bottom-[18px] left-1/2 z-30 -translate-x-1/2 rounded-full bg-foreground/70 px-3 py-1 text-[13px] font-semibold tabular-nums text-background opacity-0 backdrop-blur-md"
      >
        {position}
      </div>
      <p className="sr-only" aria-live="polite">{announce}</p>
    </div>
  );
}

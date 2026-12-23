"use client";

/**
 * The app drawer: the person's pins (apps and folders) in their own order, opened from the header's nine dots (or
 * Ctrl+K / Cmd+K, with the cursor in search). A pinned folder opens inside the drawer. Search finds every app the
 * person may open, with Pin on each. Edit makes the icons wiggle: drag (or the arrow keys) to reorder, the minus
 * takes one out (it stays in All apps), Add app goes to search. An empty drawer suggests Drive and the
 * apps the household opens most. Footer: All apps (with how many there are), Market, Settings.
 *
 * Shown in the `/embed/drawer` overlay (layout "popover": a floating panel) and on a phone inside a full-height
 * sheet (layout "sheet"). Every movement goes through `@youeye/motion`; the panel's height follows its content.
 */

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { ChevronLeft, LayoutGrid, Pencil, Search, Settings as SettingsIcon, Store } from "lucide-react";
import { animate, liftLayer, finished } from "@youeye/motion";
import { useFlip, usePrefersReducedMotion } from "@youeye/motion/react";
import { recordAppOpen } from "@/lib/apps/record-open";
import { launchFromIcon } from "@/lib/app-launch";
import { appState } from "./app-state";
import { isDrawerSearchShortcut, postOpenDrawerSearch, postOverlayClose } from "./embed-overlay-shell";
import { AddTile, AppRow, AppTile, FolderTile } from "./drawer/parts";
import { iconRect, useReorderDrag } from "./drawer/use-reorder-drag";
import {
  DEFAULT_PREFS, allAppsCount, drawerItems, isPinned, keyboardMove, openSuggestions, pinKey, pinsInOrder, readDrawer,
  readPrefs, searchApps, togglePin, type DrawerApp, type DrawerData, type DrawerPrefs, type Pin,
} from "./drawer/model";
import { createPinSaver } from "./drawer/pin-saver";

export { AppIcon, DotsIcon } from "./drawer/icons";

/** The icons wiggle in Edit; Reduce Motion stops them. */
const WIGGLE_CSS = `@keyframes ye-drawer-wiggle{0%{rotate:-1.4deg}50%{rotate:1.4deg}100%{rotate:-1.4deg}}
[data-drawer-wiggle]{animation:ye-drawer-wiggle .32s ease-in-out infinite}
@media (prefers-reduced-motion: reduce){[data-drawer-wiggle]{animation:none}}`;

const PHONE_QUERY = "(max-width: 639px)";

/** A running animation of the panel's width or height (not the open's transform). */
function isSizeAnimation(animation: Animation) {
  const effect = animation.effect as KeyframeEffect | null;
  return effect?.getKeyframes?.().some((frame) => frame.height != null || frame.width != null) ?? false;
}

function isPhoneWidth() {
  return typeof window !== "undefined" && window.matchMedia?.(PHONE_QUERY).matches === true;
}

/** The column counts offered under Edit (all the saved setting allows). */
const DRAWER_COLUMNS = [2, 3, 4, 5, 6];

export function AppDrawer({
  isAdmin = false,
  embedded = false,
  layout = "popover",
  onOpenLauncher,
  onNavigate,
  focusSearch = false,
}: {
  isAdmin?: boolean;
  embedded?: boolean;
  /** "popover": the floating panel of the `/embed/drawer` overlay. "sheet": inside a phone's full-height sheet. */
  layout?: "popover" | "sheet";
  onOpenLauncher?: () => void;
  onNavigate?: () => void;
  /** Opened from a Search button: the field takes focus (the person asked to type, so the keyboard may open). */
  focusSearch?: boolean;
}) {
  const sheet = layout === "sheet";
  const t = useTranslations("appDrawer");
  const shell = useTranslations("shell");
  const reduced = usePrefersReducedMotion();
  const hintId = useId();
  const columnsId = useId();

  const [data, setData] = useState<DrawerData | null>(null);
  const [pins, setPins] = useState<Pin[]>([]);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [saveFailed, setSaveFailed] = useState(false);
  const [prefs, setPrefs] = useState<DrawerPrefs>(DEFAULT_PREFS);
  /** The saved columns, icon size and height have been read (or could not be): the panel's size is known. */
  const [prefsRead, setPrefsRead] = useState(false);
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState(false);
  const [folderId, setFolderId] = useState<string | null>(null);
  /** An empty drawer's suggestions, kept while the drawer is open so each one pinned leaves the others in view. */
  const [suggested, setSuggested] = useState<string[] | null>(null);
  const [announcement, setAnnouncement] = useState("");

  const rootRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const flip = useFlip(rootRef, { name: "reflow", rectOf: iconRect });

  // ── Derived ──
  const apps = useMemo(() => data?.apps ?? [], [data]);
  const items = useMemo(() => drawerItems({ apps, folders: data?.folders ?? [] }, pins), [apps, data, pins]);
  const keys = useMemo(() => items.map((item) => item.key), [items]);
  const results = useMemo(() => searchApps(apps, query), [apps, query]);
  const count = useMemo(() => allAppsCount(apps), [apps]);
  const remaining = useMemo(() => (suggested ? openSuggestions(suggested, apps, pins) : []), [suggested, apps, pins]);
  const openFolder = folderId ? items.find((item) => item.kind === "folder" && item.folder.id === folderId) ?? null : null;
  const folderNames = useMemo(() => new Map((data?.folders ?? []).map((folder) => [folder.id, folder.name])), [data]);
  const searching = query.trim().length > 0;
  const starter = !editing && !searching && (items.length === 0 || remaining.length > 0);

  // The latest values for listeners and callbacks that outlive a render.
  const latest = useRef({ pins, query, folderId, editing, items, apps, folders: data?.folders ?? [] });
  useLayoutEffect(() => {
    latest.current = { pins, query, folderId, editing, items, apps, folders: data?.folders ?? [] };
  });

  // ── Loading and saving ──
  const busy = useRef<() => boolean>(() => false);
  const drag = useRef<() => boolean>(() => false);
  /** Counts the person's changes, so a read that started before one does not undo it. */
  const changes = useRef(0);
  const apply = useCallback((json: unknown, keepPins: boolean) => {
    const next = readDrawer(json);
    setData(next);
    if (!keepPins) setPins(next.pins);
    setLoadState("ready");
    const shownPins = keepPins ? latest.current.pins : next.pins;
    if (drawerItems(next, shownPins).length === 0 && next.suggestions.length) setSuggested(next.suggestions);
  }, []);

  const load = useCallback(async () => {
    const started = changes.current;
    try {
      const response = await fetch("/api/v1/apps/drawer", { cache: "no-store" });
      if (!response.ok) throw new Error(String(response.status));
      const json = await response.json();
      apply(json, busy.current() || changes.current !== started);
    } catch {
      setLoadState((state) => (state === "ready" ? state : "error"));
    }
  }, [apply]);

  // Columns and icon size, chosen under Edit: shown at once, saved once the person stops changing them, and at once
  // when the drawer hides or the page goes away. A pending save wins over reading the saved ones again.
  const prefsRef = useRef<DrawerPrefs>(DEFAULT_PREFS);
  const prefsTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingPrefs = useRef<DrawerPrefs | null>(null);
  const sendPrefs = useCallback((keepalive = false) => {
    if (prefsTimer.current) clearTimeout(prefsTimer.current);
    prefsTimer.current = null;
    const next = pendingPrefs.current;
    if (!next) return;
    pendingPrefs.current = null;
    void fetch("/api/v1/apps/drawer/prefs", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ columns: next.columns, iconScale: next.iconScale, maxHeight: next.maxHeight }),
      keepalive,
    }).catch(() => { /* kept on screen; the next open reads what was saved */ });
  }, []);
  const changePrefs = useCallback((change: Partial<DrawerPrefs>) => {
    const next = { ...prefsRef.current, ...change };
    prefsRef.current = next;
    setPrefs(next);
    pendingPrefs.current = next;
    if (prefsTimer.current) clearTimeout(prefsTimer.current);
    prefsTimer.current = setTimeout(() => sendPrefs(), 400);
  }, [sendPrefs]);
  useEffect(() => {
    const flush = () => sendPrefs(true);
    window.addEventListener("pagehide", flush);
    return () => { window.removeEventListener("pagehide", flush); flush(); };
  }, [sendPrefs]);

  const loadPrefs = useCallback(async () => {
    try {
      const response = await fetch("/api/v1/apps/drawer/prefs");
      if (!response.ok) return;
      const saved = readPrefs(await response.json());
      if (pendingPrefs.current) return; // the person changed them meanwhile: theirs stay
      prefsRef.current = saved;
      setPrefs(saved);
    } catch { /* the defaults stay */ } finally {
      setPrefsRead(true);
    }
  }, []);

  const [saver] = useState(() => createPinSaver({
    put: (next) => fetch("/api/v1/apps/drawer/pins", {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pins: next }),
    }),
    onSaved: (json) => apply(json, drag.current()),
    onConflict: () => { void load(); },
    onError: () => { setSaveFailed(true); void load(); },
  }));
  useLayoutEffect(() => {
    busy.current = () => saver.busy || drag.current();
  });

  useEffect(() => {
    void load();
    void loadPrefs();
  }, [load, loadPrefs]);

  /** Changes the drawer: shown at once (the icons move), saved in order behind it. */
  const changePins = useCallback((next: Pin[]) => {
    // A second change before the next render (two quick clicks) builds on this one.
    const { apps: allApps, folders } = latest.current;
    latest.current = { ...latest.current, pins: next, items: drawerItems({ apps: allApps, folders }, next) };
    changes.current += 1;
    flip.capture();
    setPins(next);
    setSaveFailed(false);
    saver.save(next);
  }, [flip, saver]);

  // ── Search focus ──
  const putCursorInSearch = useCallback(() => {
    const input = searchRef.current;
    if (!input) return;
    if (typeof window !== "undefined") window.focus();
    input.focus({ preventScroll: true });
    input.select();
  }, []);

  useEffect(() => {
    if (!focusSearch) return;
    const timer = setTimeout(() => searchRef.current?.focus({ preventScroll: true }), 80);
    return () => clearTimeout(timer);
  }, [focusSearch]);

  // ── Opening ──
  // The panel opens at the person's own size: it is first drawn once their pins and their saved columns, icon size and
  // height are here (the frame reads them while it waits, hidden, for its first open), and the open plays from that
  // size. Without an answer in a moment it shows what it has (the placeholder tiles) rather than nothing.
  // Once drawn it stays drawn: a later load ("Try again") never hides the panel again.
  const popover = embedded && !sheet;
  const [drawnOnce, setDrawnOnce] = useState(false);
  const drawn = !popover || drawnOnce || (prefsRead && loadState !== "loading");
  if (drawn && !drawnOnce) setDrawnOnce(true);
  const drawnRef = useRef(drawn);
  useLayoutEffect(() => {
    drawnRef.current = drawn;
  });
  useEffect(() => {
    if (drawn) return;
    const timer = setTimeout(() => setDrawnOnce(true), 1500);
    return () => clearTimeout(timer);
  }, [drawn]);

  const playOpen = useCallback(() => {
    const root = rootRef.current;
    if (!root || sheet) return;
    const frames = isPhoneWidth()
      ? [{ transform: "translateY(100%)" }, { transform: "none" }]
      : [{ transform: "scale(.9) translateY(-8px)", opacity: 0 }, { transform: "none", opacity: 1 }];
    animate(root, frames, "sheet");
  }, [sheet]);

  /** An open asked for before the panel is drawn: it plays (and takes the cursor) once it is. */
  const pendingOpen = useRef<{ focus: boolean } | null>(null);
  const openNow = useCallback((focus: boolean) => {
    playOpen();
    if (focus) putCursorInSearch();
  }, [playOpen, putCursorInSearch]);
  const requestOpen = useCallback((focus: boolean) => {
    if (drawnRef.current) openNow(focus);
    else pendingOpen.current = { focus };
  }, [openNow]);
  useLayoutEffect(() => {
    const pending = pendingOpen.current;
    if (!drawn || !pending) return;
    pendingOpen.current = null;
    openNow(pending.focus);
  }, [drawn, openNow]);

  useEffect(() => {
    if (!popover) return;
    requestOpen(false);
  }, [popover, requestOpen]);

  const reset = useCallback(() => {
    setQuery("");
    setEditing(false);
    setFolderId(null);
    if (latest.current.items.length) setSuggested(null); // an empty drawer keeps its suggestions for next time
    setSaveFailed(false);
    setAnnouncement("");
  }, []);

  // The host shows and hides the overlay; it stays loaded in between.
  const shown = useRef(true);
  /** The panel's last laid-out size, where a size change starts from. */
  const lastSize = useRef<{ width: number; height: number } | null>(null);
  /** Ends a size change still moving and takes the size the panel has now. */
  const settleSize = useCallback(() => {
    const root = rootRef.current;
    if (!root || sheet) return;
    for (const each of root.getAnimations().filter(isSizeAnimation)) each.cancel();
    lastSize.current = root.offsetWidth > 0 && root.offsetHeight > 0 ? { width: root.offsetWidth, height: root.offsetHeight } : null;
  }, [sheet]);
  useEffect(() => {
    if (!embedded) return;
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (event.data?.type !== "youeye:overlay-visibility" || event.data?.kind !== "drawer") return;
      shown.current = event.data.open === true;
      if (event.data.open !== true) {
        // An open asked for before the panel was drawn is dropped with it: it would take the focus while hidden.
        pendingOpen.current = null;
        sendPrefs(true);
        reset();
        // The keys still reach this hidden frame: nothing in it keeps the focus.
        (document.activeElement as HTMLElement | null)?.blur?.();
        return;
      }
      // The open starts from the size the panel has now (it took any change while hidden at once); what the reads
      // below change while it is open moves through the size animation.
      settleSize();
      requestOpen(event.data.focus === "search" || (event.data.focus !== "none" && window.matchMedia?.("(pointer: fine)").matches === true));
      void load();
      void loadPrefs();
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [embedded, load, loadPrefs, requestOpen, reset, sendPrefs, settleSize]);

  const go = useCallback((url: string) => {
    if (embedded && window.top) window.top.location.href = url;
    else window.location.href = url;
  }, [embedded]);

  const openApp = useCallback((app: DrawerApp, from?: Element) => {
    if (latest.current.editing || !app.url) return;
    recordAppOpen(app.id);
    launchFromIcon(app.id, from ?? document.querySelector(`[data-drawer-row="${CSS.escape(app.id)}"]`));
    if (app.new) setData((current) => current && { ...current, apps: current.apps.map((each) => (each.id === app.id ? { ...each, new: false } : each)) });
    go(app.url);
    onNavigate?.();
  }, [go, onNavigate]);

  // ── Folder inside the drawer (slides in, Back slides out) ──
  const nav = useRef<{ dir: 1 | -1; focus: string | null } | null>(null);
  const showFolder = useCallback((id: string | null) => {
    const from = latest.current.folderId;
    nav.current = { dir: id ? 1 : -1, focus: id ? "back" : from };
    setFolderId(id);
  }, []);
  useLayoutEffect(() => {
    const move = nav.current;
    if (!move) return;
    nav.current = null;
    animate(pageRef.current, [{ transform: `translateX(${move.dir * 28}px)`, opacity: 0 }, { transform: "none", opacity: 1 }], "push");
    const target = move.focus === "back"
      ? rootRef.current?.querySelector<HTMLElement>("[data-drawer-back]")
      : move.focus ? rootRef.current?.querySelector<HTMLElement>(`[data-drawer-folder="${CSS.escape(move.focus)}"]`) : null;
    target?.focus({ preventScroll: true });
  }, [folderId]);

  // ── Pins ──
  const pinApp = useCallback((app: DrawerApp) => {
    const pin: Pin = { kind: "app", id: app.id };
    const was = isPinned(latest.current.pins, pin);
    changePins(togglePin(latest.current.pins, pin));
    setAnnouncement(was ? t("takenOut", { name: app.name }) : t("pinnedNotice", { name: app.name }));
  }, [changePins, t]);

  const takeOut = useCallback((key: string) => {
    const { pins: current, items: shown } = latest.current;
    const index = shown.findIndex((item) => item.key === key);
    const item = shown[index];
    if (!item) return;
    // The icon shrinks away where it was while the others close the gap.
    const icon = gridRef.current?.querySelector<HTMLElement>(`[data-flip-key="${CSS.escape(key)}"] [data-drawer-icon]`);
    if (icon) {
      const ghost = liftLayer(icon, { scale: 1 });
      finished(animate(ghost.element.firstElementChild, [{ transform: "scale(1)", opacity: 1 }, { transform: "scale(.3)", opacity: 0 }], "reflow", { fill: "forwards" }), ghost.remove);
    }
    const next = current.filter((pin) => pinKey(pin) !== key);
    changePins(next);
    const name = item.kind === "app" ? item.app.name : item.folder.name;
    setAnnouncement(t("takenOut", { name }));
    const left = shown.filter((each) => each.key !== key);
    if (!left.length) setEditing(false);
    // Keyboard: the focus goes to the next minus (or the one before, or Done).
    const nextKey = left[Math.min(index, left.length - 1)]?.key;
    requestAnimationFrame(() => {
      const target = nextKey
        ? gridRef.current?.querySelector<HTMLElement>(`[data-flip-key="${CSS.escape(nextKey)}"] [data-drawer-minus]`)
        : null;
      if (document.activeElement === document.body || !document.activeElement || !rootRef.current?.contains(document.activeElement)) {
        (target ?? rootRef.current?.querySelector<HTMLElement>("[data-drawer-edit]") ?? searchRef.current)?.focus({ preventScroll: true });
      }
    });
  }, [changePins, t]);

  // ── Reorder: pointer ──
  const reorder = useReorderDrag({
    gridRef,
    scrollerRef: bodyRef,
    keys,
    enabled: editing && !searching && !openFolder,
    flip,
    onPreview: (order) => setPins((current) => pinsInOrder(current, order)),
    onDrop: (order, start, key) => {
      if (order.join() === start.join()) return;
      const next = pinsInOrder(latest.current.pins, order);
      changes.current += 1;
      setSaveFailed(false);
      saver.save(next);
      const moved = latest.current.items.find((item) => item.key === key);
      if (moved) setAnnouncement(t("moved", { name: moved.kind === "app" ? moved.app.name : moved.folder.name, place: order.indexOf(moved.key) + 1, count: order.length }));
    },
  });
  useLayoutEffect(() => {
    drag.current = reorder.isDragging;
  });

  // ── Reorder: keyboard (arrow keys on a tile in Edit) ──
  const refocus = useRef<string | null>(null);
  const columns = sheet ? 4 : prefs.columns;
  const onMoveKey = useCallback((event: ReactKeyboardEvent, key: string) => {
    const shown = latest.current.items;
    const from = shown.findIndex((item) => item.key === key);
    const to = keyboardMove(event.key, from, shown.length, columns);
    if (to === null) return;
    event.preventDefault();
    const order = shown.map((item) => item.key);
    const [moved] = order.splice(from, 1);
    order.splice(to, 0, moved);
    refocus.current = key;
    changePins(pinsInOrder(latest.current.pins, order));
    const item = shown[from];
    setAnnouncement(t("moved", { name: item.kind === "app" ? item.app.name : item.folder.name, place: to + 1, count: order.length }));
  }, [changePins, columns, t]);
  useLayoutEffect(() => {
    const key = refocus.current;
    if (!key) return;
    refocus.current = null;
    gridRef.current?.querySelector<HTMLElement>(`[data-flip-key="${CSS.escape(key)}"] button:not([data-drawer-minus])`)?.focus({ preventScroll: true });
  }, [pins]);

  // Leaving Edit turns each tile from a button back into a link: a tile that had the focus keeps it.
  const leaveEditFocus = useRef<string | null>(null);
  const leaveEdit = useCallback(() => {
    const active = document.activeElement;
    const tile = active && gridRef.current?.contains(active) ? active.closest<HTMLElement>("[data-drawer-item]") : null;
    leaveEditFocus.current = tile?.dataset.flipKey ?? null;
    setEditing(false);
  }, []);
  useLayoutEffect(() => {
    const key = leaveEditFocus.current;
    if (editing || !key) return;
    leaveEditFocus.current = null;
    gridRef.current?.querySelector<HTMLElement>(`[data-flip-key="${CSS.escape(key)}"] :is(a, button):not([data-drawer-minus])`)?.focus({ preventScroll: true });
  }, [editing]);

  // ── Keys: Ctrl+K / Cmd+K puts the cursor in search; Escape closes the innermost thing ──
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (isDrawerSearchShortcut(event)) {
        event.preventDefault();
        event.stopPropagation();
        if (shown.current) putCursorInSearch();
        else postOpenDrawerSearch(); // hidden: the host opens the drawer with the cursor in search
        return;
      }
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || !shown.current || drag.current()) return;
      const now = latest.current;
      if (now.query) setQuery("");
      else if (now.folderId) showFolder(null);
      else if (now.editing) leaveEdit();
      else if (embedded && !sheet) postOverlayClose();
      else return; // the sheet around the drawer closes itself
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [embedded, leaveEdit, putCursorInSearch, sheet, showFolder]);

  // ── The size follows the content: width and height move together, never a jump ──
  const drawnBefore = useRef(drawn);
  // Sizes are the panel's layout box (offsetWidth/offsetHeight), not its on-screen rectangle, which the open's scale
  // shrinks for a moment. Hidden or not yet drawn, the panel takes a new size at once.
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root || sheet) return;
    const running = root.getAnimations().filter(isSizeAnimation);
    let from = lastSize.current;
    if (running.length) {
      from = { width: root.offsetWidth, height: root.offsetHeight };
      for (const each of running) each.cancel();
    }
    const to = { width: root.offsetWidth, height: root.offsetHeight };
    lastSize.current = to.width > 0 && to.height > 0 ? to : null;
    // The commit that first draws the panel shows it at its size: the open plays from there, nothing grows into it.
    const wasDrawn = drawnBefore.current;
    drawnBefore.current = drawn;
    if (!from || !lastSize.current || !shown.current || !wasDrawn) return;
    if (Math.abs(from.width - to.width) <= 2 && Math.abs(from.height - to.height) <= 2) return;
    animate(root, [
      { width: `${from.width}px`, height: `${from.height}px` },
      { width: `${to.width}px`, height: `${to.height}px` },
    ], "sheet");
  });

  // ── Sizes ──
  const iconSize = sheet ? 58 : Math.round(54 * prefs.iconScale);
  const cellWidth = Math.max(88, iconSize + 34);
  const panelWidth = columns * cellWidth + 20;
  const gridStyle = { gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` };
  const wiggle = editing && !reduced;

  const tileProps = (key: string) => ({
    itemKey: key,
    size: iconSize,
    sheet,
    editing,
    placeholder: reorder.dragKey === key,
    wiggle,
    hintId,
    onPointerDown: reorder.onPointerDown,
    onMoveKey,
    onTakeOut: takeOut,
  });

  const startAdding = () => {
    setEditing(false);
    setQuery("");
    setAnnouncement(t("addHint"));
    requestAnimationFrame(() => searchRef.current?.focus({ preventScroll: true }));
  };

  const grid = (
    <div ref={gridRef} role="list" aria-label={t("yourApps")} className="relative grid gap-x-0 gap-y-0.5" style={gridStyle}>
      {items.map((item) => (
        <div key={item.key} role="listitem" className="contents">
          {item.kind === "app"
            ? <AppTile {...tileProps(item.key)} app={item.app} embedded={embedded} onOpen={openApp} />
            : <FolderTile {...tileProps(item.key)} folder={item.folder} members={item.members} onOpenFolder={showFolder} />}
        </div>
      ))}
      {editing && <div role="listitem" className="contents"><AddTile size={iconSize} sheet={sheet} onAdd={startAdding} /></div>}
    </div>
  );

  // ── Body ──
  let body: ReactNode;
  if (loadState === "loading" && !data) {
    body = (
      <div className="grid gap-y-0.5 py-1" style={gridStyle} aria-busy="true" aria-label={t("loading")}>
        {Array.from({ length: columns * 2 }, (_, index) => (
          <div key={index} className="flex flex-col items-center gap-[7px] px-0.5 pb-1.5 pt-2">
            <div className="animate-pulse rounded-[23%] bg-foreground/[0.08] motion-reduce:animate-none" style={{ width: iconSize, height: iconSize }} />
            <div className="h-2 w-12 animate-pulse rounded bg-foreground/[0.06] motion-reduce:animate-none" />
          </div>
        ))}
      </div>
    );
  } else if (loadState === "error" && !data) {
    body = (
      <div className="px-2 py-8 text-center">
        <p className="mb-3 text-sm text-muted-foreground">{t("loadFailed")}</p>
        <button type="button" onClick={() => { setLoadState("loading"); void load(); }} className="text-sm font-medium text-primary hover:underline">{t("tryAgain")}</button>
      </div>
    );
  } else if (searching) {
    body = results.length ? (
      <>
        <div className="px-2 pb-1 pt-2.5 text-[12px] font-semibold text-muted-foreground" aria-live="polite">{t("resultCount", { count: results.length })}</div>
        <div className="flex flex-col">
          {results.map((app) => (
            <AppRow
              key={app.id}
              app={app}
              pinned={isPinned(pins, { kind: "app", id: app.id })}
              embedded={embedded}
              sheet={sheet}
              where={app.folder_id && folderNames.has(app.folder_id) ? t("inFolder", { name: folderNames.get(app.folder_id)! }) : undefined}
              onOpen={openApp}
              onTogglePin={pinApp}
            />
          ))}
        </div>
      </>
    ) : (
      <p className="px-2 pb-1.5 pt-3.5 text-sm text-muted-foreground" aria-live="polite">
        {t("noAppCalled", { query: query.trim() })}{" "}
        {isAdmin && <a href="/market" target={embedded ? "_top" : undefined} onClick={() => onNavigate?.()} className="font-medium text-primary hover:underline">{t("lookInMarket")}</a>}
      </p>
    );
  } else if (openFolder && openFolder.kind === "folder") {
    body = (
      <>
        <div className="grid grid-cols-[1fr_auto_1fr] items-center pb-2 pt-0.5">
          <button
            type="button"
            data-drawer-back=""
            onClick={() => showFolder(null)}
            className={`inline-flex items-center gap-px justify-self-start rounded-lg py-1 pr-1.5 text-primary outline-none focus-visible:outline-2 focus-visible:outline-ring ${sheet ? "min-h-11 text-[15px]" : "text-sm"}`}
          >
            <ChevronLeft className="size-[18px]" aria-hidden="true" />
            {t("back")}
          </button>
          <h3 className="m-0 truncate text-[15px] font-semibold">{openFolder.folder.name}</h3>
          <span />
        </div>
        <div role="list" aria-label={openFolder.folder.name} className="grid gap-y-0.5" style={gridStyle}>
          {openFolder.members.map((app) => (
            <div key={app.id} role="listitem" className="contents">
              <AppTile {...tileProps(`member:${app.id}`)} editing={false} wiggle={false} app={app} embedded={embedded} onOpen={openApp} />
            </div>
          ))}
        </div>
      </>
    );
  } else if (starter) {
    body = (
      <>
        <div className="px-2 pb-1.5 pt-3.5">
          <h3 className="mb-1 mt-1 text-[17px] font-semibold">{count ? t("emptyTitle") : t("noAppsInstalled")}</h3>
          <p className="mb-2 text-sm text-muted-foreground">
            {count ? t("emptyNote") : isAdmin ? t("noAppsAdmin") : t("noAppsPerson")}
          </p>
          {!count && isAdmin && <a href="/market" target={embedded ? "_top" : undefined} onClick={() => onNavigate?.()} className="text-sm font-medium text-primary hover:underline">{t("visitMarket")}</a>}
        </div>
        {items.length > 0 && grid}
        {remaining.length > 0 && (
          <>
            <div className="px-2 pb-1 pt-2.5 text-[12px] font-semibold text-muted-foreground" id={`${hintId}-suggested`}>{t("suggestionsLabel")}</div>
            <div className="flex flex-col" role="list" aria-labelledby={`${hintId}-suggested`}>
              {remaining.map((app) => (
                <div key={app.id} role="listitem">
                  <AppRow app={app} pinned={false} embedded={embedded} sheet={sheet} onOpen={openApp} onTogglePin={pinApp} />
                </div>
              ))}
            </div>
          </>
        )}
      </>
    );
  } else {
    body = (
      <>
        {editing && <p id={hintId} className="mx-2 mb-2 mt-0.5 text-[12.5px] text-muted-foreground">{t("editHint")}</p>}
        {grid}
      </>
    );
  }

  const roundButton = `grid shrink-0 place-items-center rounded-full bg-foreground/[0.06] text-foreground outline-none transition-colors hover:bg-foreground/[0.11] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${sheet ? "size-11" : "size-8"}`;
  const pillButton = `inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-[13px] text-[13.5px] font-medium outline-none transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${sheet ? "h-11" : "h-8"}`;
  const settingsLabel = isAdmin ? shell("appSettings") : shell("settings");
  const showEdit = items.length > 0 && !openFolder && loadState !== "loading";

  return (
    <div
      ref={rootRef}
      data-app-drawer={layout}
      data-walkthrough="drawer"
      data-apps-known={loadState === "ready" ? "" : undefined}
      role={sheet ? undefined : "dialog"}
      aria-label={sheet ? undefined : t("yourApps")}
      className={sheet
        ? "flex w-full flex-col text-foreground"
        : "flex max-h-[calc(100dvh-72px)] max-w-[calc(100vw-24px)] origin-top-right flex-col overflow-hidden rounded-[22px] border-[0.5px] border-foreground/12 bg-popover/[0.94] text-popover-foreground shadow-[0_24px_60px_-14px_rgba(16,32,44,0.28),0_2px_8px_rgba(16,32,44,0.08)] backdrop-blur-[30px] backdrop-saturate-[1.8] max-sm:max-h-[calc(100dvh-16px)] max-sm:w-full! max-sm:max-w-none max-sm:origin-bottom dark:shadow-[0_24px_60px_-14px_rgba(0,0,0,0.7),0_2px_8px_rgba(0,0,0,0.4)]"}
      style={sheet ? undefined : { width: panelWidth, ...(drawn ? {} : { visibility: "hidden" as const }) }}
      aria-busy={drawn ? undefined : true}
    >
      <style href="youeye-app-drawer" precedence="default">{WIGGLE_CSS}</style>
      <div className={sheet ? "sticky top-0 z-10 -mx-4 bg-background px-4 pb-2 pt-1" : "px-3.5 pb-1.5 pt-3.5"}>
        <label className={`flex items-center gap-[7px] rounded-[11px] bg-foreground/[0.06] px-[11px] text-muted-foreground focus-within:outline-2 focus-within:outline-offset-1 focus-within:outline-ring ${sheet ? "h-11" : "h-9"}`}>
          <Search className="size-4 shrink-0" aria-hidden="true" />
          <span className="sr-only">{t("searchApps")}</span>
          <input
            ref={searchRef}
            type="search"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              if (latest.current.folderId) setFolderId(null);
              if (latest.current.editing) setEditing(false);
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
              const first = results[0];
              if (first && appState(first.status).openable) {
                event.preventDefault();
                openApp(first);
              }
            }}
            placeholder={t("searchApps")}
            aria-keyshortcuts="Control+K Meta+K"
            autoComplete="off"
            enterKeyHint="go"
            className={`min-w-0 flex-1 border-0 bg-transparent text-foreground outline-none placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:hidden ${sheet ? "text-base" : "text-[15px]"}`}
          />
        </label>
      </div>

      <div
        ref={bodyRef}
        className={sheet ? "pb-2" : "min-h-0 flex-1 overflow-y-auto overscroll-contain px-2.5 pb-2.5 pt-1"}
        style={sheet ? undefined : { maxHeight: prefs.maxHeight }}
      >
        {saveFailed && <p role="alert" className="mx-2 mb-2 mt-1 text-[12.5px] text-destructive">{t("saveFailed")}</p>}
        <div ref={pageRef}>{body}</div>
      </div>

      {editing && !sheet && (
        <div data-drawer-prefs="" className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t-[0.5px] border-foreground/12 px-3.5 py-2.5 text-[12.5px] text-muted-foreground">
          <span id={columnsId}>{t("columns")}</span>
          <div role="group" aria-labelledby={columnsId} className="flex gap-1">
            {DRAWER_COLUMNS.map((n) => (
              <button
                key={n}
                type="button"
                aria-pressed={prefs.columns === n}
                onClick={() => changePrefs({ columns: n })}
                className={`grid size-7 place-items-center rounded-full text-[12.5px] font-medium outline-none transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${prefs.columns === n ? "bg-primary text-primary-foreground" : "bg-foreground/[0.06] text-foreground hover:bg-foreground/[0.11]"}`}
              >
                {n}
              </button>
            ))}
          </div>
          <span className="flex-1" />
          <label className="flex items-center gap-2">
            {t("iconSize")}
            <input
              type="range"
              min={0.5}
              max={2}
              step={0.1}
              value={prefs.iconScale}
              aria-valuetext={`${Math.round(prefs.iconScale * 100)}%`}
              onChange={(event) => changePrefs({ iconScale: Number(event.target.value) })}
              className="h-1.5 w-24 cursor-pointer accent-primary"
            />
          </label>
        </div>
      )}

      <div className={`flex items-center gap-1.5 border-t-[0.5px] border-foreground/12 ${sheet ? "-mx-4 mt-2 px-4 py-3" : "px-3 py-2.5"}`}>
        {onOpenLauncher && (
          <button type="button" data-drawer-all-apps="" onClick={onOpenLauncher} className={`${pillButton} bg-foreground/[0.06] text-foreground hover:bg-foreground/[0.11]`} aria-label={t("allAppsCount", { count })}>
            <LayoutGrid className="size-4" strokeWidth={1.75} aria-hidden="true" />
            {t("allApps")}
            <span className="font-normal text-muted-foreground">{count}</span>
          </button>
        )}
        <span className="flex-1" />
        {isAdmin && (
          <a data-walkthrough="market" href="/market" target={embedded ? "_top" : undefined} onClick={() => onNavigate?.()} className={roundButton} aria-label={shell("market")} title={shell("market")}>
            <Store className="size-[17px]" strokeWidth={1.75} aria-hidden="true" />
          </a>
        )}
        <a data-walkthrough="settings" href={isAdmin ? "/settings/apps" : "/settings"} target={embedded ? "_top" : undefined} onClick={() => onNavigate?.()} className={roundButton} aria-label={settingsLabel} title={settingsLabel}>
          <SettingsIcon className="size-[17px]" strokeWidth={1.75} aria-hidden="true" />
        </a>
        {showEdit && (editing ? (
          <button type="button" data-drawer-edit="" onClick={() => setEditing(false)} className={`${pillButton} bg-primary text-primary-foreground`}>
            {t("doneEditing")}
          </button>
        ) : (
          <button
            type="button"
            data-drawer-edit=""
            onClick={() => { setQuery(""); setEditing(true); }}
            className={roundButton}
            aria-label={t("editDrawer")}
            title={t("editDrawer")}
          >
            <Pencil className="size-[17px]" strokeWidth={1.75} aria-hidden="true" />
          </button>
        ))}
      </div>
      <p className="sr-only" aria-live="polite">{announcement}</p>
    </div>
  );
}

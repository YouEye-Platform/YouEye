"use client";

/**
 * All apps: every app and folder of the person in one grid, in their own order, in a floating box over the page (a
 * light dim around it; a click there closes it). Served at `/embed/launcher` (the dashboard, the Control Panel and
 * native apps host it in a full-window transparent frame; `?surface=sheet` draws it without the box, inside a host's
 * sheet). Data from the dashboard's drawer API.
 *
 * Arranging: drag an app and the others move aside; rest it on another app and a folder forms (named after their
 * shared Market category); rest it on a folder and it goes in, longer and the folder opens; drag it out of an open
 * folder and it comes back. Dragging starts arrange mode (the icons wiggle; Done ends it). More on every app and
 * folder (hover button, right-click, the menu key or Shift+F10, a hold on touch) offers the same by menu, and in
 * arrange mode Space picks an app up for the arrow keys. Tidy up sorts once, with Undo in its message.
 * Every movement goes through @youeye/motion.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslations } from "next-intl";
import {
  ArrowDownWideNarrow, ChevronLeft, CircleHelp, Clock, ExternalLink, Folder as FolderIcon, FolderMinus, FolderOutput, FolderPlus,
  LayoutGrid, Pencil, Pin, PinOff, Search, Settings, X,
} from "lucide-react";
import { animate, fade, finished } from "@youeye/motion";
import { usePrefersReducedMotion } from "@youeye/motion/react";
import { focusWithPointer } from "./focus-with-pointer";
import { appState } from "./app-state";
import { isDrawerSearchShortcut, postOpenDrawerSearch } from "./embed-overlay-shell";
import { recordAppOpen } from "@/lib/apps/record-open";
import { launchFromIcon } from "@/lib/app-launch";
import {
  addToFolder, appKey, EMPTY, folderKey, folderNameFor, folderOf, fromData, isFolderKey, isShown, keyId, moveInFolder,
  moveInGrid, newFolderId, newFolderWith, removeFolder, renameFolder, sameLayout, takeOutOfFolder, tidy,
  type Apps, type Arrangement, type DrawerData, type LauncherApp, type Pin as DrawerPin, type TidyHow,
} from "./all-apps/model";
import { createSaveQueue, fetchDrawer } from "./all-apps/api";
import { AllAppsIcon, FolderPlate } from "./all-apps/app-icon";
import { Tile, type TileZone } from "./all-apps/tile";
import { Menu, type MenuAnchor, type MenuEntry } from "./all-apps/menu";
import { Message, type MessageState } from "./all-apps/message";
import { FolderPanel, closeFolderLayer } from "./all-apps/folder-panel";
import { useGridFlip } from "./all-apps/use-grid-flip";
import { useTileDrag, type CommitOptions, type DragHost, type DragZone, type Hover } from "./all-apps/use-tile-drag";
import { BOX_MATERIAL, BOX_SHADOW, DIM, FILL, FOCUS, PILL, PILL_PRIMARY, ROUND } from "./all-apps/styles";

/** Market categories with a name of their own in every language. */
const CATEGORIES = new Set(["productivity", "media", "search", "social", "home", "utilities", "downloaders", "ai"]);
const GRID_ICON = 68;
const PHONE_ICON = 60;
const FOLDER_OPEN_DELAY_MS = 520;

function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (notify) => {
      const list = window.matchMedia(query);
      list.addEventListener("change", notify);
      return () => list.removeEventListener("change", notify);
    },
    () => window.matchMedia(query).matches,
    () => false,
  );
}

interface MenuState {
  kind: "app" | "folder" | "tidy";
  key?: string;
  anchor: MenuAnchor;
  returnFocus: HTMLElement | null;
}

interface Grabbed { key: string; zone: DragZone; snapshot: Arrangement }

/**
 * The box going away: its movements (held at their end), `asked` once the host was asked to close (or hid the page
 * first, so it is not asked any more), and the timer that brings the box back unseen.
 */
interface Shutting { motions: (Animation | null)[]; asked: boolean; timer: ReturnType<typeof setTimeout> | null }

export function Launcher({ embedded = false, onClose, surface, onDrawerSearch }: {
  embedded?: boolean;
  onClose?: () => void;
  /** Ctrl+K (Cmd+K): the drawer's search. By default the host is asked for it (an overlay). */
  onDrawerSearch?: () => void;
  /** "sheet": inside a host's own sheet (no layer of its own). By default a page that can close is an overlay. */
  surface?: "overlay" | "sheet";
}) {
  const t = useTranslations("allApps");
  const connectText = useTranslations("connect");
  const reduced = usePrefersReducedMotion();
  const phone = useMedia("(max-width: 640px)");
  const finePointer = useMedia("(hover: hover) and (pointer: fine)");
  const iconSize = phone ? PHONE_ICON : GRID_ICON;
  /** In a host's full-window frame, drawn as the floating box; "sheet" and the page on its own have no box. */
  const overlay = surface ? surface === "overlay" : Boolean(onClose);

  const [apps, setAppsState] = useState<Apps>({});
  const [arr, setArrState] = useState<Arrangement>(EMPTY);
  const [pins, setPinsState] = useState<DrawerPin[]>([]);
  // The newest pins for handlers (two quick toggles build on each other), and a count of pin changes so an older
  // save's answer never undoes a newer toggle.
  const pinsRef = useRef<DrawerPin[]>([]);
  const pinEdits = useRef(0);
  const setPins = useCallback((next: DrawerPin[] | ((now: DrawerPin[]) => DrawerPin[])) => {
    const value = typeof next === "function" ? next(pinsRef.current) : next;
    pinsRef.current = value;
    setPinsState(value);
  }, []);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [query, setQuery] = useState("");
  const [openFolderId, setOpenFolderState] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [arrange, setArrangeState] = useState(false);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [message, setMessage] = useState<MessageState | null>(null);
  const [drag, setDrag] = useState<{ key: string; zone: DragZone } | null>(null);
  const [hover, setHoverState] = useState<Hover | null>(null);
  const [grabbed, setGrabbed] = useState<Grabbed | null>(null);
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");

  const rootRef = useRef<HTMLDivElement | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const gridRef = useRef<HTMLUListElement | null>(null);
  const folderGridRef = useRef<HTMLUListElement | null>(null);
  const folderLayerRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const tidyButtonRef = useRef<HTMLButtonElement | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const dimRef = useRef<HTMLDivElement | null>(null);

  // The drag and the timers read the page as it is now, not as it was when they started.
  const arrRef = useRef(arr);
  const appsRef = useRef(apps);
  const hoverRef = useRef(hover);
  const arrangeRef = useRef(arrange);
  const openFolderRef = useRef(openFolderId);
  const messageCount = useRef(0);
  const folderTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const grabbedRef = useRef<Grabbed | null>(null);
  /** Counts local changes, so a list fetched while one was made is not drawn over it. */
  const changes = useRef(0);
  /** A keyboard put-down with Space: the click some browsers send on key up must not open the tile. */
  const skipActivate = useRef(false);

  const setArr = useCallback((next: Arrangement) => { arrRef.current = next; setArrState(next); }, []);
  const setApps = useCallback((next: Apps) => { appsRef.current = next; setAppsState(next); }, []);
  const setHover = useCallback((next: Hover | null) => { hoverRef.current = next; setHoverState(next); }, []);
  const setArrange = useCallback((next: boolean) => { arrangeRef.current = next; setArrangeState(next); }, []);
  const setOpenFolder = useCallback((next: string | null) => { openFolderRef.current = next; setOpenFolderState(next); }, []);
  const setGrab = useCallback((next: Grabbed | null) => { grabbedRef.current = next; setGrabbed(next); }, []);

  const capture = useGridFlip(rootRef);

  const say = useCallback((text: string, action?: MessageState["action"]) => {
    messageCount.current += 1;
    setMessage({ id: messageCount.current, text, action });
  }, []);
  const clearMessage = useCallback(() => setMessage(null), []);

  // ── Data ──
  const [saves] = useState(createSaveQueue);
  const dragging = useRef(false);

  const load = useCallback(async (options: { flip?: boolean } = {}) => {
    try {
      // A change made while the list was on its way: wait for its save and fetch again.
      let data: DrawerData | null = null;
      let mark = -1;
      for (let tries = 0; tries < 4 && mark !== changes.current; tries++) {
        await saves.idle();
        mark = changes.current;
        data = await fetchDrawer();
      }
      // Nor is anything pulled from under a drag or a picked-up app; the list comes again on the next open.
      if (!data || mark !== changes.current || dragging.current || grabbedRef.current) return;
      const next = fromData(data);
      const known = new Set(arrRef.current.grid);
      const fresh = arrRef.current.grid.length ? next.grid.filter((key) => !known.has(key)) : [];
      if (options.flip) {
        capture(undefined, () => {
          for (const key of fresh) {
            const tile = gridRef.current?.querySelector(`[data-flip-key="${CSS.escape(key)}"]`);
            animate(tile, [{ opacity: 0, transform: "scale(.6)" }, { opacity: 1, transform: "none" }], "lift");
          }
        });
      }
      setApps(Object.fromEntries(data.apps.map((app) => [app.id, app])));
      setArr(next);
      setPins(data.pins);
      setLoadState("ready");
    } catch {
      setLoadState((now) => (now === "ready" ? "ready" : "error"));
    }
  }, [capture, saves, setApps, setArr, setPins]);

  useEffect(() => {
    saves.onFailure((why) => {
      say(why === "changed" ? t("message.changed") : t("message.saveFailed"));
      void load({ flip: true });
    });
  }, [load, saves, say, t]);

  useEffect(() => { void load(); }, [load]);

  const commit = useCallback((next: Arrangement, options: CommitOptions = {}) => {
    if (options.flip) capture(options.overrides, options.after);
    else if (options.after) requestAnimationFrame(options.after);
    changes.current += 1;
    setArr(next);
    // A folder that went away is no longer in the drawer either (the server drops its pin with the layout).
    setPins((now) => {
      const kept = now.filter((pin) => pin.kind !== "folder" || Boolean(next.folders[pin.id]));
      return kept.length === now.length ? now : kept;
    });
    if (options.save) void saves.layout(next);
  }, [capture, saves, setArr, setPins]);

  // ── Words ──
  const categoryName = useCallback((category: string) => (
    CATEGORIES.has(category) ? t(`category.${category}`) : category.charAt(0).toUpperCase() + category.slice(1).replace(/-/g, " ")
  ), [t]);
  const folderName = useCallback((ids: string[]) => {
    const shared = folderNameFor(ids.map((id) => appsRef.current[id]));
    return shared ? categoryName(shared) : t("newFolder");
  }, [categoryName, t]);
  const isPinned = useCallback((kind: "app" | "folder", id: string) => pins.some((pin) => pin.kind === kind && pin.id === id), [pins]);
  const nameOf = useCallback((key: string) => (
    isFolderKey(key) ? arrRef.current.folders[keyId(key)]?.name ?? "" : appsRef.current[keyId(key)]?.name ?? ""
  ), []);

  // ── Opening things ──
  /** close() is defined further down (it needs the page's state); opening an app reaches it through this. */
  const closeRef = useRef<() => void>(() => {});

  const go = useCallback((href: string) => {
    if (embedded && typeof window !== "undefined" && window.top) window.top.location.href = href;
    else window.location.href = href;
  }, [embedded]);

  const openApp = useCallback((app: LauncherApp, from?: Element | null) => {
    if (!app.url) return;
    if (!appState(app.status).openable) { say(t("message.stopped", { name: app.name })); return; }
    recordAppOpen(app.id);
    const grows = launchFromIcon(app.id, from);
    if (app.new) setApps({ ...appsRef.current, [app.id]: { ...app, new: false } });
    go(app.url);
    // The box closes while the app loads, unless the app grows from its icon over everything.
    if (overlay && !grows) closeRef.current();
  }, [go, overlay, say, setApps, t]);

  /** A folder made a moment ago opens after its movement; anything else the person does first cancels that. */
  const cancelOpenSoon = useCallback(() => {
    if (folderTimer.current) clearTimeout(folderTimer.current);
    folderTimer.current = null;
  }, []);

  const openFolder = useCallback((folderId: string, options: { rename?: boolean } = {}) => {
    cancelOpenSoon();
    setMenu(null);
    setOpenFolder(folderId);
    setRenaming(Boolean(options.rename));
  }, [cancelOpenSoon, setOpenFolder]);

  const closeFolder = useCallback(() => {
    cancelOpenSoon();
    const id = openFolderRef.current;
    if (!id) return;
    const hadFocus = Boolean(folderLayerRef.current?.contains(document.activeElement));
    closeFolderLayer(folderLayerRef.current, id);
    setOpenFolder(null);
    setRenaming(false);
    if (hadFocus) {
      requestAnimationFrame(() => {
        gridRef.current?.querySelector<HTMLElement>(`[data-flip-key="${CSS.escape(folderKey(id))}"] [data-tile-button]`)?.focus({ preventScroll: true });
      });
    }
  }, [cancelOpenSoon, setOpenFolder]);

  // A folder that lost its last app closes.
  useEffect(() => {
    if (openFolderId && !arr.folders[openFolderId]) closeFolder();
  }, [arr, closeFolder, openFolderId]);

  const openSoon = useCallback((folderId: string, rename: boolean) => {
    cancelOpenSoon();
    folderTimer.current = setTimeout(() => openFolder(folderId, { rename }), reduced ? 0 : FOLDER_OPEN_DELAY_MS);
  }, [cancelOpenSoon, openFolder, reduced]);
  useEffect(() => cancelOpenSoon, [cancelOpenSoon]);

  // ── Changes from menus ──
  const togglePin = useCallback((kind: "app" | "folder", id: string) => {
    const name = kind === "folder" ? arrRef.current.folders[id]?.name ?? "" : appsRef.current[id]?.name ?? "";
    const now = pinsRef.current;
    const pinned = now.some((pin) => pin.kind === kind && pin.id === id);
    const next = pinned ? now.filter((pin) => !(pin.kind === kind && pin.id === id)) : [...now, { kind, id }];
    changes.current += 1;
    const edit = ++pinEdits.current;
    setPins(next);
    void saves.pins(next).then((answer) => { if (answer && edit === pinEdits.current) setPins(answer); });
    say(pinned ? t("message.unpinned", { name }) : t("message.pinned", { name }));
  }, [saves, say, setPins, t]);

  const moveToFolder = useCallback((appId: string, folderId: string) => {
    commit(addToFolder(arrRef.current, appId, folderId), { flip: true, save: true });
    say(t("message.movedInto", { app: appsRef.current[appId]?.name ?? "", folder: arrRef.current.folders[folderId]?.name ?? "" }));
  }, [commit, say, t]);

  const moveToNewFolder = useCallback((appId: string) => {
    const folder = { id: newFolderId(), name: t("newFolder") };
    commit(newFolderWith(arrRef.current, appId, folder), { flip: true, save: true });
    openSoon(folder.id, true);
  }, [commit, openSoon, t]);

  const takeOut = useCallback((appId: string) => {
    commit(takeOutOfFolder(arrRef.current, appId), { flip: true, save: true });
    say(t("message.takenOut", { name: appsRef.current[appId]?.name ?? "" }));
  }, [commit, say, t]);

  const dropFolder = useCallback((folderId: string) => {
    const name = arrRef.current.folders[folderId]?.name ?? "";
    if (openFolderRef.current === folderId) closeFolder();
    commit(removeFolder(arrRef.current, folderId), { flip: true, save: true });
    say(t("message.folderRemoved", { name }));
  }, [closeFolder, commit, say, t]);

  const finishRename = useCallback((name: string | null) => {
    const id = openFolderRef.current;
    setRenaming(false);
    if (!id || name === null) return;
    const next = renameFolder(arrRef.current, id, name);
    if (next !== arrRef.current) commit(next, { save: true });
  }, [commit]);

  const runTidy = useCallback((how: TidyHow) => {
    const before = arrRef.current;
    const { arr: next, made } = tidy(before, appsRef.current, how, categoryName);
    if (how === "category" && !made) { say(t("message.noCategories")); return; }
    commit(next, { flip: true, save: true });
    const text = how === "az" ? t("message.sortedAz") : how === "newest" ? t("message.sortedNewest") : t("message.sortedCategory");
    say(text, { label: t("undo"), run: () => commit(before, { flip: true, save: true }) });
  }, [categoryName, commit, say, t]);

  const startArrange = useCallback(() => {
    setArrange(true);
    setAnnouncement(t("hint.arrange"));
  }, [setArrange, t]);

  // ── The drag ──
  const host = useRef<DragHost>(null as unknown as DragHost);
  const tileDrag = useTileDrag(host);

  /** Ends a keyboard pick-up where the app is now (saved), e.g. when the pointer or a menu takes over. */
  const settleGrab = useCallback(() => {
    const now = grabbedRef.current;
    if (!now) return;
    if (!sameLayout(now.snapshot, arrRef.current)) void saves.layout(arrRef.current);
    setGrab(null);
  }, [saves, setGrab]);

  const openMore = useCallback((key: string, zone: TileZone, anchorEl: HTMLElement, at?: { x: number; y: number }) => {
    settleGrab();
    const tile = anchorEl.closest<HTMLElement>("[data-flip-key]");
    const rect = (anchorEl.matches("[data-more]") ? anchorEl : tile?.querySelector("[data-plate]") ?? anchorEl).getBoundingClientRect();
    setMenu({
      kind: isFolderKey(key) ? "folder" : "app", key, anchor: at ? { at } : { rect },
      returnFocus: tile?.querySelector<HTMLElement>("[data-tile-button]") ?? null,
    });
    void zone;
  }, [settleGrab]);

  useLayoutEffect(() => {
    host.current = {
      arr: () => arrRef.current,
      apps: () => appsRef.current,
      arrange: () => arrangeRef.current,
      hover: () => hoverRef.current,
      openFolderId: () => openFolderRef.current,
      iconSize: () => iconSize,
      gridEl: () => gridRef.current,
      folderGridEl: () => folderGridRef.current,
      panelEl: () => panelRef.current,
      scrollerEl: () => scrollerRef.current,
      commit,
      setDrag: (next) => { dragging.current = Boolean(next); setDrag(next); },
      setHover,
      startArrange: () => { cancelOpenSoon(); settleGrab(); setArrange(true); },
      closeMenu: () => setMenu(null),
      holdMenu: (key, zone, tile) => openMore(key, zone, tile),
      openFolder: (id) => openFolder(id),
      closeFolder,
      folderName,
      merged: (id) => openSoon(id, true),
      movedInto: (appId, folderId) => say(t("message.movedInto", { app: appsRef.current[appId]?.name ?? "", folder: arrRef.current.folders[folderId]?.name ?? "" })),
    };
  });

  // A folder forming under the dragged app, or a folder about to take it: the icon shrinks into a well or grows.
  const lastHover = useRef<Hover | null>(null);
  useLayoutEffect(() => {
    const before = lastHover.current;
    lastHover.current = hover;
    const part = (key: string, name: string) => gridRef.current?.querySelector(`[data-flip-key="${CSS.escape(key)}"] [${name}]`);
    const scaleOf = (kind: Hover["kind"]) => (kind === "merge" ? "scale(.78)" : "scale(1.12)");
    if (before && (!hover || hover.key !== before.key || hover.kind !== before.kind)) {
      animate(part(before.key, "data-plate-wrap"), [{ transform: scaleOf(before.kind) }, { transform: "none" }], "lift");
      if (before.kind === "merge") animate(part(before.key, "data-well"), [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "scale(.7)" }], "lift");
    }
    if (hover && (!before || hover.key !== before.key || hover.kind !== before.kind)) {
      animate(part(hover.key, "data-plate-wrap"), [{ transform: "none" }, { transform: scaleOf(hover.kind) }], "lift");
      if (hover.kind === "merge") animate(part(hover.key, "data-well"), [{ opacity: 0, transform: "scale(.7)" }, { opacity: 1, transform: "none" }], "lift");
    }
  }, [hover]);

  // ── Keyboard: moving focus, and arranging with Space and the arrow keys ──
  const zoneTiles = useCallback((zone: TileZone) => {
    const list = zone === "folder" ? folderGridRef.current : zone === "grid" ? gridRef.current : rootRef.current?.querySelector("[data-zone-list='search']");
    return [...(list?.querySelectorAll<HTMLElement>(":scope > [data-flip-key]") ?? [])];
  }, []);
  const stepIndex = useCallback((tiles: HTMLElement[], at: number, key: string): number | null => {
    const columns = Math.max(1, tiles.filter((tile) => tile.offsetTop === tiles[0].offsetTop).length);
    const step: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns };
    if (key === "Home") return 0;
    if (key === "End") return tiles.length - 1;
    if (!(key in step)) return null;
    return Math.max(0, Math.min(tiles.length - 1, at + step[key]));
  }, []);

  const putDown = useCallback((cancel: boolean) => {
    const now = grabbedRef.current;
    if (!now) return;
    const name = nameOf(now.key);
    if (cancel) {
      commit(now.snapshot, { flip: true, save: !sameLayout(now.snapshot, arrRef.current) });
      setAnnouncement(t("keyboard.cancelled", { name }));
      setGrab(null);
    } else {
      settleGrab();
      setAnnouncement(t("keyboard.dropped", { name }));
    }
  }, [commit, nameOf, setGrab, settleGrab, t]);

  // Keep the focus on a picked-up app while it moves.
  useLayoutEffect(() => {
    if (!grabbed) return;
    const button = rootRef.current?.querySelector<HTMLElement>(`[data-zone="${grabbed.zone}"][data-flip-key="${CSS.escape(grabbed.key)}"] [data-tile-button]`);
    if (button && document.activeElement !== button) button.focus({ preventScroll: true });
  }, [arr, grabbed]);

  const onTileKeyDown = useCallback((event: React.KeyboardEvent<HTMLButtonElement>, key: string, zone: TileZone) => {
    const tile = event.currentTarget.closest<HTMLElement>("[data-flip-key]");
    if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
      event.preventDefault();
      if (tile) openMore(key, zone, tile);
      return;
    }
    const tiles = zoneTiles(zone);
    const at = tile ? tiles.indexOf(tile) : -1;
    if (grabbed) {
      if (grabbed.key !== key) return;
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        if (event.key === " ") {
          skipActivate.current = true;
          window.addEventListener("keyup", () => setTimeout(() => { skipActivate.current = false; }, 0), { once: true });
        }
        putDown(false);
        return;
      }
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); putDown(true); return; }
      if (event.key === "Tab") { putDown(false); return; }
      const to = stepIndex(tiles, at, event.key);
      if (to === null) return;
      event.preventDefault();
      if (to === at) return;
      const folderId = openFolderRef.current;
      const next = zone === "grid" ? moveInGrid(arrRef.current, appsRef.current, key, to)
        : zone === "folder" && folderId ? moveInFolder(arrRef.current, appsRef.current, folderId, keyId(key), to) : arrRef.current;
      commit(next, { flip: true });
      setAnnouncement(t("keyboard.moved", { name: nameOf(key), position: to + 1, total: tiles.length }));
      return;
    }
    if (arrange && zone !== "search" && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      setGrab({ key, zone: zone as DragZone, snapshot: arrRef.current });
      setAnnouncement(t("keyboard.pickedUp", { name: nameOf(key) }));
      return;
    }
    const to = stepIndex(tiles, at, event.key);
    if (to === null || to === at || !tiles[to]) return;
    event.preventDefault();
    tiles[to].querySelector<HTMLElement>("[data-tile-button]")?.focus();
  }, [arrange, commit, grabbed, nameOf, openMore, putDown, setGrab, stepIndex, t, zoneTiles]);

  const onActivate = useCallback((key: string, zone: TileZone) => {
    if (skipActivate.current) { skipActivate.current = false; return; }
    if (grabbed) return;
    if (isFolderKey(key)) { openFolder(keyId(key)); return; }
    if (arrange && zone !== "search") return; // arranging: a press moves apps, it does not open them
    const app = appsRef.current[keyId(key)];
    if (app) openApp(app, document.querySelector(`[data-key="${CSS.escape(key)}"][data-zone="${zone}"] [data-plate-wrap]`));
  }, [arrange, grabbed, openApp, openFolder]);

  // ── The page as a whole: the box opening and closing, Escape, Ctrl+K, Ctrl+Z, and the host showing or hiding it ──
  const shutting = useRef<Shutting | null>(null);
  const unshut = useCallback(() => {
    const now = shutting.current;
    shutting.current = null;
    if (!now) return;
    if (now.timer) clearTimeout(now.timer);
    for (const motion of now.motions) motion?.cancel();
  }, []);
  useEffect(() => unshut, [unshut]);

  /** The box opens from 96 % and transparent while the dim fades in; it ends with no transform left on the box. */
  const playOpen = useCallback(() => {
    unshut();
    animate(boxRef.current, [{ opacity: 0, transform: "scale(.96)" }, { opacity: 1, transform: "none" }], "sheet");
    fade(dimRef.current, 0, 1);
  }, [unshut]);

  /** Once the host hides its frame, the box comes back unseen for the next open (also for a host that never says). */
  const bringBackLater = useCallback((state: Shutting) => {
    state.asked = true;
    state.timer = setTimeout(() => { if (shutting.current === state) unshut(); }, 400);
  }, [unshut]);

  /** Closing plays the opening back, then asks the host to close (a page without the box asks at once). */
  const close = useCallback(() => {
    if (!onClose) return;
    const box = boxRef.current;
    if (!box) { onClose(); return; }
    if (shutting.current) return;
    const motion = animate(box, [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "scale(.96)" }], "sheet", { fill: "forwards" });
    const state: Shutting = { motions: [motion, fade(dimRef.current, 1, 0, { fill: "forwards" })], asked: false, timer: null };
    shutting.current = state;
    finished(motion, () => {
      if (shutting.current !== state || state.asked) return; // opened again, or hidden by the host, meanwhile
      onClose();
      bringBackLater(state);
    });
  }, [bringBackLater, onClose]);

  const resetView = useCallback(() => {
    cancelOpenSoon();
    settleGrab();
    setQuery("");
    setOpenFolder(null);
    setRenaming(false);
    setArrange(false);
    setMenu(null);
    setMessage(null);
  }, [cancelOpenSoon, setArrange, setOpenFolder, settleGrab]);

  useLayoutEffect(() => { closeRef.current = close; }, [close]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (isDrawerSearchShortcut(event)) { event.preventDefault(); (onDrawerSearch ?? postOpenDrawerSearch)(); return; }
      const typing = event.target instanceof HTMLInputElement;
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === "z" && !typing && message?.action && message.text !== "") {
        event.preventDefault();
        message.action.run();
        setMessage(null);
        return;
      }
      if (event.key !== "Escape" || event.defaultPrevented || dragging.current) return;
      cancelOpenSoon();
      if (menu) { setMenu(null); menu.returnFocus?.focus(); return; }
      if (renaming) { setRenaming(false); return; }
      if (grabbed) { putDown(true); return; }
      if (openFolderRef.current) { closeFolder(); return; }
      if (arrangeRef.current) { setArrange(false); return; }
      if (query && document.activeElement === searchRef.current) { setQuery(""); return; }
      close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [cancelOpenSoon, close, closeFolder, grabbed, menu, message, onDrawerSearch, putDown, query, renaming, setArrange]);

  useEffect(() => {
    if (!embedded) return;
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (event.data?.type !== "youeye:overlay-visibility" || event.data?.kind !== "launcher") return;
      if (event.data.open === true) {
        void load({ flip: true });
        if (boxRef.current) playOpen();
        else animate(scrollerRef.current, [{ opacity: 0, transform: "scale(1.04)" }, { opacity: 1, transform: "none" }], "sheet");
        // Opened by the person: the search takes focus (with a mouse or trackpad only).
        requestAnimationFrame(() => {
          if (window.matchMedia("(pointer: fine)").matches) searchRef.current?.focus({ preventScroll: true });
        });
        return;
      }
      // Hidden by the host before the box asked (it shows something else now): the box does not ask any more, as a
      // late close would shut what the host shows instead.
      if (shutting.current && !shutting.current.asked) bringBackLater(shutting.current);
      resetView();
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [bringBackLater, embedded, load, playOpen, resetView]);

  const setSearchRef = useCallback((el: HTMLInputElement | null) => {
    searchRef.current = el;
    focusWithPointer(el);
  }, []);

  // ── What is shown ──
  const q = query.trim().toLocaleLowerCase();
  const searching = q.length > 0;
  const gridKeys = useMemo(() => arr.grid.filter((key) => isShown(arr, apps, key)), [apps, arr]);
  const hits = useMemo(() => {
    if (!searching) return [];
    const compare = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
    return Object.values(apps)
      .filter((app) => app.url && (app.name.toLocaleLowerCase().includes(q) || (app.category && categoryName(app.category).toLocaleLowerCase().includes(q))))
      .sort((a, b) => compare.compare(a.name, b.name));
  }, [apps, categoryName, q, searching]);
  const openFolderState = openFolderId ? arr.folders[openFolderId] : null;
  const openMembers = useMemo(() => (openFolderState?.members ?? []).filter((id) => apps[id]?.url), [apps, openFolderState]);
  const market = useMemo(() => Object.values(apps).find((app) => app.id === "platform-market" && app.url), [apps]);

  const tabbableIn = (keys: string[]) => (focusKey && keys.includes(focusKey) ? focusKey : keys[0]);

  const renderTile = (key: string, zone: TileZone, tabbable: boolean) => {
    const folder = isFolderKey(key) ? arr.folders[keyId(key)] : null;
    const app = folder ? null : apps[keyId(key)];
    if (!folder && !app) return null;
    const placeholder = Boolean(drag && drag.key === key && drag.zone === zone);
    const size = iconSize;
    const pinned = folder ? isPinned("folder", folder.id) : isPinned("app", app!.id);
    let label: string, plate: React.ReactNode, stateLine: string | undefined, dim = false;
    if (folder) {
      const members = folder.members.map((id) => apps[id]).filter((each): each is LauncherApp => Boolean(each?.url));
      plate = <FolderPlate apps={members} size={size} />;
      label = [t("tile.folder", { name: folder.name, count: members.length }), pinned && t("tile.inDrawer")].filter(Boolean).join(", ");
    } else {
      const state = appState(app!.status);
      stateLine = state.kind === "ready" ? undefined : t(`state.${state.kind}`);
      dim = !state.openable;
      plate = <AllAppsIcon app={app!} size={size} />;
      label = [app!.name, app!.new && t("tile.new"), pinned && t("tile.inDrawer"), stateLine].filter(Boolean).join(", ");
    }
    const name = folder ? folder.name : app!.name;
    return (
      <Tile
        key={key}
        entryKey={key}
        zone={zone}
        name={name}
        plate={plate}
        size={size}
        label={label}
        moreLabel={t("tile.more", { name })}
        pinnedLabel={t("tile.inDrawer")}
        newLabel={t("tile.new")}
        isNew={Boolean(app?.new)}
        pinned={pinned}
        dim={dim}
        stateLine={stateLine}
        placeholder={placeholder}
        target={zone === "grid" && hover?.key === key ? hover.kind : null}
        wiggle={arrange && !reduced && zone !== "search"}
        grabbed={grabbed?.key === key && grabbed.zone === zone}
        tabbable={tabbable}
        showMore={!arrange && !grabbed}
        phone={phone}
        onPointerDown={zone === "search" ? undefined : tileDrag.onPointerDown}
        onActivate={onActivate}
        onMore={openMore}
        onKeyDown={onTileKeyDown}
        onFocus={setFocusKey}
      />
    );
  };

  // ── Menus ──
  const menuEntries = (state: MenuState): MenuEntry[] => {
    if (state.kind === "tidy") {
      return [
        { kind: "label", id: "about", text: t("tidy.about") },
        { kind: "item", id: "az", label: t("tidy.az"), icon: <ArrowDownWideNarrow />, onSelect: () => runTidy("az") },
        { kind: "item", id: "newest", label: t("tidy.newest"), icon: <Clock />, onSelect: () => runTidy("newest") },
        { kind: "item", id: "category", label: t("tidy.category"), icon: <FolderIcon />, onSelect: () => runTidy("category") },
      ];
    }
    const id = keyId(state.key ?? "");
    if (state.kind === "folder") {
      const pinned = isPinned("folder", id);
      return [
        { kind: "item", id: "open", label: t("menu.open"), icon: <FolderIcon />, onSelect: () => openFolder(id) },
        { kind: "item", id: "pin", label: pinned ? t("menu.unpinFolder") : t("menu.pinFolder"), icon: pinned ? <PinOff /> : <Pin />, onSelect: () => togglePin("folder", id) },
        { kind: "item", id: "rename", label: t("menu.rename"), icon: <Pencil />, onSelect: () => openFolder(id, { rename: true }) },
        { kind: "separator", id: "s1" },
        { kind: "item", id: "remove", label: t("menu.removeFolder"), icon: <FolderMinus />, onSelect: () => dropFolder(id) },
      ];
    }
    const app = apps[id];
    if (!app) return [];
    const pinned = isPinned("app", id);
    const current = folderOf(arr, id);
    const folders = arr.grid.filter(isFolderKey).map((key) => arr.folders[keyId(key)])
      .filter((folder) => folder && folder.id !== current?.id && isShown(arr, apps, folderKey(folder.id)));
    const entries: MenuEntry[] = [];
    if (app.url) {
      const instructions = app.connect?.noWebPage;
      entries.push({
        kind: "item", id: "open",
        label: instructions ? connectText("pageTitle", { app: app.name }) : t("menu.open"),
        icon: instructions ? <CircleHelp /> : <ExternalLink />,
        onSelect: () => openApp(app),
      });
    }
    entries.push(
      { kind: "item", id: "pin", label: pinned ? t("menu.unpin") : t("menu.pin"), icon: pinned ? <PinOff /> : <Pin />, onSelect: () => togglePin("app", id) },
      { kind: "separator", id: "s1" },
      { kind: "label", id: "move", text: t("menu.moveToFolder") },
      ...folders.map((folder): MenuEntry => ({ kind: "item", id: `to:${folder.id}`, label: folder.name, icon: <FolderIcon />, onSelect: () => moveToFolder(id, folder.id) })),
      { kind: "item", id: "new-folder", label: t("menu.newFolder"), icon: <FolderPlus />, onSelect: () => moveToNewFolder(id) },
    );
    if (current) entries.push({ kind: "item", id: "take-out", label: t("menu.takeOut", { folder: current.name }), icon: <FolderOutput />, onSelect: () => takeOut(id) });
    entries.push({ kind: "separator", id: "s2" });
    if (!arrange && !searching) entries.push({ kind: "item", id: "arrange", label: t("menu.arrange"), icon: <LayoutGrid />, onSelect: startArrange });
    if (!app.platform) entries.push({ kind: "item", id: "settings", label: t("menu.settings"), icon: <Settings />, onSelect: () => go(`/settings/apps/${encodeURIComponent(id)}`) });
    if (entries[entries.length - 1].kind === "separator") entries.pop();
    return entries;
  };

  const menuName = (key: string) => (isFolderKey(key) ? arr.folders[keyId(key)]?.name : apps[keyId(key)]?.name) ?? "";

  /**
   * After a menu action the tile it was opened from may be gone (moved into a folder, a folder removed): focus goes
   * to where the thing is now, so it never falls to the page.
   */
  const refocus = (key: string, alternates: string[]) => requestAnimationFrame(() => requestAnimationFrame(() => {
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    const keys = [key, ...alternates];
    if (!isFolderKey(key)) {
      const folder = folderOf(arrRef.current, keyId(key));
      if (folder) keys.push(folderKey(folder.id));
    }
    for (const each of keys) {
      const buttons = rootRef.current?.querySelectorAll<HTMLElement>(`[data-flip-key="${CSS.escape(each)}"]:not([data-placeholder]) [data-tile-button]`) ?? [];
      const button = [...buttons].find((el) => !el.closest("[inert]"));
      if (button) { button.focus({ preventScroll: true }); return; }
    }
  }));

  const closeMenu = (restoreFocus: boolean) => {
    const back = menu?.returnFocus;
    const key = menu?.key;
    const members = key && isFolderKey(key) ? (arr.folders[keyId(key)]?.members ?? []).map(appKey) : [];
    setMenu(null);
    if (restoreFocus && back?.isConnected) back.focus({ preventScroll: true });
    if (restoreFocus && key) refocus(key, members);
  };

  // ── Layout ──
  const ready = loadState === "ready";
  const loading = loadState === "loading";
  const retry = () => { setLoadState("loading"); void load(); };
  const hint = searching ? t("results", { count: hits.length, query: query.trim() })
    : grabbed ? t("hint.grabbed")
    : arrange ? t("hint.arrange")
    : finePointer ? t("hint.desktop") : t("hint.touch");
  const blocked = Boolean(openFolderId);
  const gridClass = phone ? "relative grid grid-cols-4 gap-x-0 gap-y-1.5" : "relative grid grid-cols-[repeat(auto-fill,minmax(112px,1fr))] gap-x-1 gap-y-2.5";

  const tidyOrDone = arrange ? (
    <button type="button" data-arrange-done="" onClick={() => { cancelOpenSoon(); putDown(false); setArrange(false); }} className={PILL_PRIMARY}>{t("done")}</button>
  ) : (
    <button
      ref={tidyButtonRef}
      type="button"
      data-tidy=""
      aria-haspopup="menu"
      aria-expanded={menu?.kind === "tidy"}
      disabled={searching || !ready}
      onClick={(event) => setMenu({ kind: "tidy", anchor: { rect: event.currentTarget.getBoundingClientRect() }, returnFocus: event.currentTarget })}
      className={`${PILL} disabled:opacity-50`}
    >
      <ArrowDownWideNarrow className="h-4 w-4" aria-hidden="true" />
      {t("tidyUp")}
    </button>
  );

  const searchField = (
    <label className={`flex items-center gap-[7px] rounded-[11px] px-[11px] text-muted-foreground focus-within:outline-[3px] focus-within:outline-offset-1 focus-within:outline-ring focus-within:[outline-style:solid] ${FILL} ${phone ? "mt-1.5 h-10 w-full rounded-xl" : "h-9 w-[260px] flex-none"}`}>
      <Search className="h-4 w-4 flex-none" aria-hidden="true" />
      <span className="sr-only">{t("searchLabel")}</span>
      <input
        ref={setSearchRef}
        type="search"
        value={query}
        autoComplete="off"
        spellCheck={false}
        placeholder={t("search")}
        onChange={(event) => { setQuery(event.target.value); if (event.target.value.trim()) { settleGrab(); setArrange(false); } }}
        className={`min-w-0 flex-1 border-0 bg-transparent text-foreground outline-none placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:hidden ${phone ? "text-[16px]" : "text-[15px]"}`}
      />
    </label>
  );

  /** A click outside the box closes an open folder first (as Escape does), else All apps. */
  const onDim = () => {
    if (openFolderRef.current) closeFolder();
    else close();
  };

  const closeButton = (
    <button type="button" data-close="" aria-label={t("close")} title={t("close")} onClick={close} className={ROUND}>
      <X className="h-[17px] w-[17px]" />
    </button>
  );

  const page = (
    <>
      <header inert={blocked} className={`mx-auto w-full max-w-[1176px] ${phone ? `grid grid-cols-[auto_1fr_auto] items-center gap-1.5 px-3.5 pb-1.5 ${overlay ? "pt-3.5" : "pt-[calc(env(safe-area-inset-top)+14px)]"}` : "flex items-center gap-2.5 px-7 pb-2 pt-5"}`}>
        {phone ? (
          <>
            {onClose && !overlay ? (
              <button type="button" data-back="" onClick={close} className={`inline-flex h-10 items-center gap-0.5 rounded-lg pr-1.5 text-[16px] text-primary ${FOCUS}`}>
                <ChevronLeft className="h-[22px] w-[22px]" aria-hidden="true" />
                {t("back")}
              </button>
            ) : <span />}
            <span />
            <span className="flex items-center gap-2 justify-self-end">
              {tidyOrDone}
              {onClose && overlay && closeButton}
            </span>
            <h1 tabIndex={-1} className="col-span-3 outline-none px-1 pt-0.5 text-[26px] font-semibold tracking-[-0.01em]">{t("title")}</h1>
            <div className="col-span-3">{searchField}</div>
          </>
        ) : (
          <>
            <h1 tabIndex={-1} className="m-0 outline-none text-[28px] font-semibold tracking-[-0.01em]">{t("title")}</h1>
            <span className="flex-1" />
            {searchField}
            {tidyOrDone}
            {onClose && (surface === "sheet" ? (
              <button type="button" data-back="" onClick={close} className={`${PILL} order-first`}>
                <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                {t("back")}
              </button>
            ) : closeButton)}
          </>
        )}
      </header>

      <div
        ref={scrollerRef}
        data-all-apps-scroller=""
        inert={blocked}
        className={`min-h-0 flex-1 overflow-y-auto overscroll-contain ${phone ? "px-2 pb-10 pt-1" : "px-7 pb-[120px]"}`}
        onClick={(event) => {
          const target = event.target as HTMLElement;
          if (arrange && !target.closest("[data-flip-key]")) { putDown(false); setArrange(false); }
        }}
      >
        <div className="mx-auto max-w-[1064px]">
          <p className={`mb-3.5 text-[12.5px] text-muted-foreground ${phone ? "mx-2 mt-0.5" : "px-1.5"}`}>{ready ? hint : " "}</p>
          {loading ? (
            <ul className={gridClass} aria-busy="true">
              {Array.from({ length: 12 }, (_, index) => (
                <li key={index} className="flex flex-col items-center gap-2 pb-1.5 pt-2">
                  <span className={`rounded-[23%] motion-safe:animate-pulse ${FILL}`} style={{ width: iconSize, height: iconSize }} />
                  <span className={`h-3 w-14 rounded motion-safe:animate-pulse ${FILL}`} />
                </li>
              ))}
            </ul>
          ) : !ready ? (
            <div className="grid justify-items-start gap-3 px-1.5 text-sm text-muted-foreground">
              <p>{t("loadError")}</p>
              <button type="button" onClick={retry} className={PILL}>{t("retry")}</button>
            </div>
          ) : searching ? (
            hits.length ? (
              <ul className={gridClass} data-zone-list="search" aria-label={t("title")}>
                {hits.map((app) => renderTile(appKey(app.id), "search", appKey(app.id) === tabbableIn(hits.map((each) => appKey(each.id)))))}
              </ul>
            ) : (
              <p className="px-1.5 text-sm text-muted-foreground">
                {t("noResults", { query: query.trim() })}{" "}
                {market && <button type="button" onClick={() => openApp(market)} className={`rounded font-medium text-primary underline-offset-2 hover:underline ${FOCUS}`}>{t("lookInMarket")}</button>}
              </p>
            )
          ) : gridKeys.length ? (
            <ul ref={gridRef} className={gridClass} data-zone-list="grid" aria-label={t("title")}>
              {gridKeys.map((key) => renderTile(key, "grid", key === tabbableIn(gridKeys)))}
            </ul>
          ) : (
            <p className="px-1.5 text-sm text-muted-foreground">{t("empty")}</p>
          )}
        </div>
      </div>

      {openFolderState && (
        <FolderPanel
          folderId={openFolderState.id}
          name={openFolderState.name}
          subtitle={openFolderState.bundleId ? t("folder.bundle") : t("folder.count", { count: openMembers.length })}
          renaming={renaming}
          pinned={isPinned("folder", openFolderState.id)}
          phone={phone}
          contained={overlay}
          labels={{ close: t("folder.close"), rename: t("folder.rename", { name: openFolderState.name }), folderName: t("folder.name"), pin: t("menu.pinFolder"), inDrawer: t("folder.inDrawer") }}
          layerRef={folderLayerRef}
          panelRef={panelRef}
          onStartRename={() => setRenaming(true)}
          onRename={finishRename}
          onTogglePin={() => togglePin("folder", openFolderState.id)}
          onClose={closeFolder}
        >
          <ul ref={folderGridRef} className={phone ? "relative grid grid-cols-3 gap-y-1.5" : "relative grid grid-cols-[repeat(auto-fill,minmax(104px,1fr))] gap-x-1 gap-y-2.5"} data-zone-list="folder" aria-label={openFolderState.name}>
            {openMembers.map((id) => renderTile(appKey(id), "folder", appKey(id) === tabbableIn(openMembers.map(appKey))))}
          </ul>
        </FolderPanel>
      )}

      <Message message={message} onDone={clearMessage} contained={overlay} />
    </>
  );

  const menuLayer = menu && (
    <Menu
      key={`${menu.kind}:${menu.key ?? ""}`}
      entries={menuEntries(menu)}
      anchor={menu.anchor}
      label={menu.kind === "tidy" ? t("tidyUp") : t("tile.more", { name: menuName(menu.key ?? "") })}
      onClose={closeMenu}
    />
  );

  if (!overlay) {
    return (
      <div ref={rootRef} data-all-apps="" className="relative flex h-full w-full flex-col overflow-hidden font-sans text-foreground">
        {page}
        {menuLayer}

        <div className="sr-only" aria-live="assertive">{announcement}</div>
      </div>
    );
  }

  // The floating box over the host's page. Where it sits: a computer (over 1024 px) 68 px from the top (below every
  // host's header), 28 px from the sides and 20 px from the bottom, at most 1176 px wide; a tablet 64 px from the top
  // and 20 px from the other edges; a phone 8 px from the sides and the safe areas (over the phone bar). Its material
  // is a layer behind the content, and the box keeps no transform once open, so fixed menus and a lifted icon are
  // placed against the window.
  return (
    <div ref={rootRef} data-all-apps="" className="fixed inset-0 font-sans text-foreground">
      <div ref={dimRef} data-all-apps-dim="" aria-hidden="true" className={`absolute inset-0 ${DIM}`} onClick={onDim} />
      <div
        ref={boxRef}
        data-all-apps-box=""
        className={`absolute isolate flex flex-col overflow-hidden ${BOX_SHADOW} inset-x-2 bottom-[calc(env(safe-area-inset-bottom)+8px)] top-[calc(env(safe-area-inset-top)+8px)] origin-bottom rounded-[22px] min-[641px]:inset-x-5 min-[641px]:bottom-5 min-[641px]:top-16 min-[641px]:origin-top min-[641px]:rounded-[28px] min-[1025px]:inset-x-7 min-[1025px]:top-[68px] min-[1025px]:mx-auto min-[1025px]:max-w-[1176px]`}
      >
        <div aria-hidden="true" className={`pointer-events-none absolute inset-0 -z-10 rounded-[inherit] ${BOX_MATERIAL}`} />
        {page}
      </div>
      {menuLayer}

      <div className="sr-only" aria-live="assertive">{announcement}</div>
    </div>
  );
}

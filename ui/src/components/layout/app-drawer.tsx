"use client";




import { useTranslations as useInterfaceTranslations } from "next-intl";
/**
 * App Drawer.
 *
 * The QUICK drawer: the user's PINNED apps (`pinned` === the old `visible`).
 * A search box finds ANY app and opens it. Edit mode manages pins ("Add app" →
 * search → add, × to remove) and **reorders live** via pointer drag (icons shift
 * into new positions as you drag — see useGridDrag). No hidden tray. "All apps"
 * opens the launcher.
 *
 * Renders as drawer content inside the UI-owned /embed/drawer overlay. The old
 * direct popover mode is kept for local callers, but platform hosts use the
 * iframe route so sizing, scroll, transparency, and animation live in one place.
 */



import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import { createPortal } from "react-dom";
import { focusWithPointer } from "./focus-with-pointer";
import { Pencil, Check, Search, Plus, X, LayoutGrid, Store, Settings as SettingsIcon, ChevronRight } from "lucide-react";
import * as LucideIcons from "lucide-react";
import type { ComponentType } from "react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { useTranslations } from "next-intl";
import Link from "next/link";
import { useGridDrag } from "@/lib/hooks/use-grid-drag";
import { appState, type AppState } from "./app-state";

interface DrawerApp {
  id: string;
  name: string;
  original_name: string;
  icon: string | null;
  custom_icon_url: string | null;
  visible: boolean;
  pinned?: boolean;
  order: number;
  section_id: string | null;
  folder_id: string | null;
  launcher_visible: boolean;
  status: string | null;
  url: string | null;
}

interface DrawerFolder { id: string; name: string; order: number; }
type DrawerGridItem =
  | { kind: "app"; id: string; order: number; app: DrawerApp }
  | { kind: "folder"; id: string; order: number; folder: DrawerFolder; members: DrawerApp[] };

interface DrawerPrefs {
  columns: number;
  iconScale: number;
  maxHeight: number;
}

const DEFAULT_PREFS: DrawerPrefs = { columns: 4, iconScale: 1, maxHeight: 400 };

export function DotsIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className}>
      {[4, 12, 20].map((cy) => [4, 12, 20].map((cx) => <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r="2" />))}
    </svg>
  );
}

function kebabToPascal(s: string): string {
  return s.split("-").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join("");
}

function getLucideIcon(name: string): ComponentType<{ className?: string; style?: React.CSSProperties }> | undefined {
  const icon = (LucideIcons as Record<string, unknown>)[kebabToPascal(name)];
  if (typeof icon === "function" || (typeof icon === "object" && icon !== null && "$$typeof" in (icon as Record<string, unknown>))) {
    return icon as ComponentType<{ className?: string; style?: React.CSSProperties }>;
  }
  return undefined;
}

export function AppIcon({ icon, customIconUrl, name, size = 40 }: { icon: string | null; customIconUrl: string | null; name: string; size?: number }) {
  const [imgError, setImgError] = useState(false);
  const displayIcon = customIconUrl ?? icon;
  if (displayIcon && displayIcon.startsWith("emoji:")) {
    return <span className="leading-none" style={{ fontSize: size * 0.5 }}>{displayIcon.slice(6)}</span>;
  }
  if (displayIcon && !imgError && (displayIcon.startsWith("http") || displayIcon.startsWith("/") || displayIcon.startsWith("data:"))) {
    return <img src={displayIcon} alt={name} draggable={false} className="rounded-xl object-cover" style={{ width: size, height: size }} onError={() => setImgError(true)} />;
  }
  if (displayIcon && !imgError) {
    const IconComponent = getLucideIcon(displayIcon);
    if (IconComponent) return <IconComponent className="text-foreground/80" style={{ width: size * 0.5, height: size * 0.5 }} />;
  }
  return <span className="text-foreground/80">{name.charAt(0).toUpperCase()}</span>;
}

/** The state line under a tile's name; nothing for a ready app. */
function StateLine({ state, label }: { state: AppState; label: string }) {
  if (state.kind === "ready") return null;
  const tone = state.kind === "notResponding" ? "text-amber-700 dark:text-amber-300" : "text-muted-foreground";
  return <span className={`mt-0.5 line-clamp-1 w-full text-center text-[11px] font-medium leading-tight ${tone}`}>{label}</span>;
}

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
  /** Opened from a Search button: the field takes focus (the person asked to type, so the keyboard may open). */
  focusSearch?: boolean;
  /** "sheet": the phone's full-height app list (search, pinned, all apps A–Z, Market and Settings). */
  layout?: "popover" | "sheet";
  onOpenLauncher?: () => void;
  onNavigate?: () => void;
}) {
  const sheet = layout === "sheet";
  const searchInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!focusSearch) return;
    const timer = setTimeout(() => searchInput.current?.focus({ preventScroll: true }), 80);
    return () => clearTimeout(timer);
  }, [focusSearch]);
  const shell = useTranslations("shell");
  const stateLabel = (state: AppState) => state.kind === "ready" ? "" : shell(`state.${state.kind}`);
  const translateInterface = useInterfaceTranslations("interface");

  const [open, setOpen] = useState(false);
  const [allApps, setAllApps] = useState<DrawerApp[]>([]);
  const [folders, setFolders] = useState<DrawerFolder[]>([]);
  const [openFolderId, setOpenFolderId] = useState<string | null>(null);
  const [appsLoaded, setAppsLoaded] = useState(false);
  const [appsError, setAppsError] = useState(false);
  const [editMode, setEditMode] = useState(false);
  const [addMode, setAddMode] = useState(false);
  const [query, setQuery] = useState("");
  const [addQuery, setAddQuery] = useState("");
  const [prefs, setPrefs] = useState<DrawerPrefs>(DEFAULT_PREFS);
  const [prefsLoaded, setPrefsLoaded] = useState(false);
  const savePrefsTimeout = useRef<NodeJS.Timeout | null>(null);
  const t = useTranslations("appDrawer");

  const active = embedded || open;

  const fetchApps = useCallback(async () => {
    try {
      setAppsError(false);
      const res = await fetch("/api/v1/apps/drawer");
      if (!res.ok) {
        setAppsError(true);
        setAppsLoaded(true);
        return;
      }
      const data = await res.json();
      setAllApps(data.apps ?? []);
      setFolders(data.folders ?? []);
      setAppsLoaded(true);
    } catch {
      setAppsError(true);
      setAppsLoaded(true);
    }
  }, []);

  const fetchPrefs = useCallback(async () => {
    try {
      const res = await fetch("/api/v1/apps/drawer/prefs");
      if (!res.ok) return;
      const data = await res.json();
      setPrefs({ columns: data.columns ?? DEFAULT_PREFS.columns, iconScale: data.iconScale ?? DEFAULT_PREFS.iconScale, maxHeight: data.maxHeight ?? DEFAULT_PREFS.maxHeight });
    } catch { /* defaults */ } finally { setPrefsLoaded(true); }
  }, []);

  useEffect(() => {
    if (active) { fetchApps(); if (!prefsLoaded) fetchPrefs(); }
  }, [active, fetchApps, fetchPrefs, prefsLoaded]);

  useEffect(() => {
    if (!embedded) return;
    const handleVisibility = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (event.data?.type !== "youeye:overlay-visibility" || event.data?.kind !== "drawer") return;
      if (event.data.open === true) {
        fetchApps();
        if (!prefsLoaded) fetchPrefs();
        return;
      }
      setEditMode(false);
      setAddMode(false);
      setQuery("");
      setAddQuery("");
      setOpenFolderId(null);
    };
    window.addEventListener("message", handleVisibility);
    return () => window.removeEventListener("message", handleVisibility);
  }, [embedded, fetchApps, fetchPrefs, prefsLoaded]);

  const persistPrefs = useCallback((newPrefs: DrawerPrefs) => {
    setPrefs(newPrefs);
    if (savePrefsTimeout.current) clearTimeout(savePrefsTimeout.current);
    savePrefsTimeout.current = setTimeout(() => {
      fetch("/api/v1/apps/drawer/prefs", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(newPrefs) }).catch(() => {});
    }, 500);
  }, []);

  const setPinned = useCallback(async (appId: string, pinned: boolean) => {
    setAllApps((prev) => prev.map((a) => (a.id === appId ? { ...a, visible: pinned, pinned } : a)));
    try {
      await fetch(`/api/v1/apps/drawer/${appId}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ visible: pinned }) });
    } catch {
      setAllApps((prev) => prev.map((a) => (a.id === appId ? { ...a, visible: !pinned, pinned: !pinned } : a)));
    }
  }, []);

  // In the /embed/drawer iframe (native apps), navigate the TOP window so apps
  // open as the real page — not inside the little drawer popover iframe.
  const go = useCallback((url: string) => {
    if (embedded && typeof window !== "undefined" && window.top) window.top.location.href = url;
    else window.location.href = url;
  }, [embedded]);

  const handleAppClick = (app: DrawerApp) => {
    if (editMode || !app.url) return;
    if (!appState(app.status).openable) return;
    go(app.url);
    setOpen(false);
    onNavigate?.();
  };

  // ── Derived lists ──
  const pinnedApps = useMemo(
    () => [...allApps].filter((a) => a.visible).sort((a, b) => {
      const ao = a.order ?? 999, bo = b.order ?? 999;
      return ao !== bo ? ao - bo : a.name.localeCompare(b.name);
    }),
    [allApps]
  );
  const unpinnedApps = useMemo(() => [...allApps].filter((a) => !a.visible).sort((a, b) => a.name.localeCompare(b.name)), [allApps]);

  const membersOf = useMemo(() => {
    const map = new Map<string, DrawerApp[]>();
    for (const app of pinnedApps) if (app.folder_id) map.set(app.folder_id, [...(map.get(app.folder_id) ?? []), app]);
    return map;
  }, [pinnedApps]);
  const validFolders = useMemo(() => folders.filter((folder) => (membersOf.get(folder.id)?.length ?? 0) > 0), [folders, membersOf]);
  const gridItems = useMemo<DrawerGridItem[]>(() => [
    ...pinnedApps.filter((app) => !app.folder_id).map((app) => ({ kind: "app" as const, id: app.id, order: app.order ?? 999, app })),
    ...validFolders.map((folder) => ({ kind: "folder" as const, id: folder.id, order: folder.order ?? 999, folder, members: membersOf.get(folder.id) ?? [] })),
  ].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id)), [membersOf, pinnedApps, validFolders]);

  const q = query.trim().toLowerCase();
  const searchApps = useMemo(
    () => (q ? [...allApps].filter((a) => a.url && a.name.toLowerCase().includes(q)).sort((a, b) => a.name.localeCompare(b.name)) : pinnedApps),
    [q, allApps, pinnedApps]
  );
  const aq = addQuery.trim().toLowerCase();
  const addCandidates = useMemo(() => (aq ? unpinnedApps.filter((a) => a.name.toLowerCase().includes(aq)) : unpinnedApps), [aq, unpinnedApps]);

  // ── Live reorder (pointer drag) ──
  const reorderPinned = useCallback((draggedId: string, toIndex: number) => {
    const ids = gridItems.map((item) => item.id);
    const from = ids.indexOf(draggedId);
    if (from < 0 || from === toIndex) return;
    ids.splice(from, 1);
    ids.splice(toIndex, 0, draggedId);
    const orderMap = new Map(ids.map((id, index) => [id, index] as const));
    setAllApps((prev) => prev.map((app) => orderMap.has(app.id) ? { ...app, order: orderMap.get(app.id)! } : app));
    setFolders((prev) => prev.map((folder) => orderMap.has(folder.id) ? { ...folder, order: orderMap.get(folder.id)! } : folder));
  }, [gridItems]);

  const persistOrder = useCallback(() => {
    gridItems.forEach((item, index) => { if (item.kind === "app") fetch(`/api/v1/apps/drawer/${item.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ order: index }) }).catch(() => {}); });
    fetch("/api/v1/apps/drawer/folders", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ folders: folders.map((folder) => ({ ...folder, order: gridItems.findIndex((item) => item.id === folder.id) })) }) }).catch(() => {});
  }, [folders, gridItems]);

  const persistFolders = useCallback((next: DrawerFolder[]) => fetch("/api/v1/apps/drawer/folders", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ folders: next }) }).catch(() => {}), []);
  const setFolder = useCallback((appId: string, folderId: string | null) => fetch(`/api/v1/apps/drawer/${appId}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ folder_id: folderId }) }).catch(() => {}), []);
  const onMerge = useCallback((draggedId: string, targetId: string) => {
    const dragged = allApps.find((app) => app.id === draggedId && app.visible && !app.folder_id);
    if (!dragged) return;
    const targetFolder = folders.find((folder) => folder.id === targetId);
    if (targetFolder) {
      setAllApps((prev) => prev.map((app) => app.id === draggedId ? { ...app, folder_id: targetFolder.id } : app));
      void setFolder(draggedId, targetFolder.id);
      return;
    }
    const target = allApps.find((app) => app.id === targetId && app.visible && !app.folder_id);
    if (!target) return;
    const id = `f-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const nextFolders = [...folders, { id, name: "Folder", order: target.order ?? folders.length }];
    setFolders(nextFolders);
    setAllApps((prev) => prev.map((app) => app.id === draggedId || app.id === targetId ? { ...app, folder_id: id } : app));
    void setFolder(draggedId, id); void setFolder(targetId, id); void persistFolders(nextFolders);
  }, [allApps, folders, persistFolders, setFolder]);

  const removeFromFolder = useCallback((appId: string) => {
    const nextApps = allApps.map((app) => app.id === appId ? { ...app, folder_id: null } : app);
    const nextFolders = folders.filter((folder) => nextApps.some((app) => app.folder_id === folder.id));
    setAllApps(nextApps); setFolders(nextFolders); void setFolder(appId, null);
    if (nextFolders.length !== folders.length) void persistFolders(nextFolders);
  }, [allApps, folders, persistFolders, setFolder]);

  const renameFolder = useCallback((folderId: string, name: string) => {
    const next = folders.map((folder) => folder.id === folderId ? { ...folder, name } : folder);
    setFolders(next); void persistFolders(next);
  }, [folders, persistFolders]);

  const drag = useGridDrag({
    order: gridItems.map((item) => item.id),
    enabled: editMode && !q,
    onReorder: reorderPinned,
    onCommit: persistOrder,
    onMerge,
    canMerge: (draggedId) => allApps.some((app) => app.id === draggedId && app.visible && !app.folder_id),
    reorderDelayMs: 0,
  });

  const cols = sheet ? 4 : prefs.columns;
  const iconPx = sheet ? 52 : 40 * prefs.iconScale;
  // The phone's list shows every app A–Z under the pinned ones (folders stay with the pinned).
  // The sheet's second section: every app not already pinned above, A–Z (all of them when nothing is pinned).
  const everyApp = useMemo(() => [...allApps].filter((a) => a.launcher_visible !== false && !a.visible).sort((a, b) => a.name.localeCompare(b.name)), [allApps]);
  const draggedItem = drag.draggingId ? gridItems.find((item) => item.id === drag.draggingId) : null;

  const renderTile = (app: DrawerApp, mode: "open" | "edit" | "add") => {
    const state = appState(app.status);
    const up = state.openable;
    const off = !state.openable;
    const dragging = drag.draggingId === app.id;
    const merge = drag.mergeTargetId === app.id;
    return (
      <div
        key={app.id}
        ref={mode === "edit" ? drag.register(app.id) : undefined}
        role={mode === "edit" ? undefined : "button"}
        tabIndex={mode === "edit" ? undefined : 0}
        aria-label={mode === "add" ? translateInterface("m641cf33675f8", { value0: String(app.name) }) : mode === "open" ? [translateInterface("m3dfbdb809ebf", { value0: String(app.name) }), stateLabel(state)].filter(Boolean).join(", ") : undefined}
        aria-disabled={mode === "open" && !up ? true : undefined}
        className={`relative flex flex-col items-center rounded-xl p-2 transition-[transform,opacity] duration-150 ${
          mode === "edit" ? "cursor-grab touch-none select-none active:cursor-grabbing hover:bg-accent/40" : up ? "cursor-pointer hover:bg-accent" : "cursor-default"
        } focus-visible:outline-2 focus-visible:outline-ring${sheet ? " min-h-[92px] justify-start" : ""}${dragging ? " scale-95 opacity-30" : ""}${merge ? " scale-110 ring-2 ring-primary" : ""}`}
        onPointerDown={mode === "edit" ? (e) => drag.startDrag(e, app.id) : undefined}
        onMouseDown={mode === "edit" ? (e) => drag.startDrag(e, app.id) : undefined}
        onClick={
          mode === "open"
            ? () => { if (!drag.consumeClick()) handleAppClick(app); }
            : mode === "add"
              ? () => setPinned(app.id, true)
              : (e) => { e.stopPropagation(); }
        }
        onKeyDown={mode === "edit" ? undefined : (event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          if (mode === "add") setPinned(app.id, true);
          else handleAppClick(app);
        }}
        title={state.kind === "stopped" ? translateInterface("m113d9f1f10ad", { value0: String(app.name) }) : app.name}
      >
        {mode === "edit" && (
          <button
            type="button"
            aria-label={t("removeApp")}
            title={t("removeApp")}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => { e.stopPropagation(); setPinned(app.id, false); }}
            className="absolute -right-1 -top-1 z-10 grid h-5 w-5 place-items-center rounded-full border bg-background text-muted-foreground shadow-sm hover:text-danger"
          >
            <X className="h-3 w-3" />
          </button>
        )}
        {mode === "add" && (
          <span className="absolute -right-1 -top-1 z-10 grid h-5 w-5 place-items-center rounded-full bg-primary text-primary-foreground shadow-sm"><Plus className="h-3 w-3" /></span>
        )}
        <div className={`flex items-center justify-center overflow-hidden rounded-xl${off ? " opacity-45 grayscale" : ""}`} style={{ width: iconPx, height: iconPx }}>
          <AppIcon icon={app.icon} customIconUrl={app.custom_icon_url} name={app.name} size={iconPx} />
        </div>
        <span className={`mt-1.5 w-full text-center leading-tight text-foreground ${sheet ? "line-clamp-2 text-[12.5px]" : "line-clamp-2 text-[11.5px]"}`}>{app.name}</span>
        {mode === "open" && <StateLine state={state} label={stateLabel(state)} />}
      </div>
    );
  };

  const renderFolder = (folder: DrawerFolder, members: DrawerApp[]) => {
    const dragging = drag.draggingId === folder.id;
    const merge = drag.mergeTargetId === folder.id;
    return <button key={folder.id} type="button" ref={editMode ? drag.register(folder.id) : undefined} onPointerDown={editMode ? (event) => drag.startDrag(event, folder.id) : undefined} onMouseDown={editMode ? (event) => drag.startDrag(event, folder.id) : undefined} onClick={() => { if (!drag.consumeClick()) setOpenFolderId(folder.id); }} className={`grid touch-none select-none justify-items-center rounded-xl p-2 transition-[transform,opacity] hover:bg-accent/40 ${editMode ? "cursor-grab" : "hover:scale-105"} ${dragging ? "scale-95 opacity-30" : ""} ${merge ? "scale-110 ring-2 ring-primary" : ""}`} title={folder.name}>
      <span className="grid grid-cols-2 gap-0.5 rounded-xl border bg-card p-1" style={{ width: iconPx, height: iconPx }}>{members.slice(0, 4).map((app) => <span key={app.id} className="grid place-items-center overflow-hidden rounded-sm"><AppIcon icon={app.icon} customIconUrl={app.custom_icon_url} name={app.name} size={Math.max(12, iconPx / 2 - 4)} /></span>)}</span>
      <span className="mt-1.5 line-clamp-1 w-full text-center text-[11px] leading-tight text-foreground/80">{folder.name}</span>
    </button>;
  };

  const openFolder = openFolderId ? validFolders.find((folder) => folder.id === openFolderId) : null;
  const openMembers = openFolderId ? membersOf.get(openFolderId) ?? [] : [];

  const content = (
    <div className={`flex flex-col ${embedded ? "w-full" : ""}`}>
      {/* Top bar: search + edit toggle */}
      <div className={`flex items-center gap-2 ${sheet ? "sticky top-0 z-10 -mx-4 bg-background px-4 pb-3 pt-1" : "p-3 pb-2"}`}>
        <div className="relative flex-1">
          <Search className={`pointer-events-none absolute top-1/2 -translate-y-1/2 text-muted-foreground ${sheet ? "left-3.5 size-[18px]" : "left-3 h-3.5 w-3.5"}`} />
          <input
            type="search"
            ref={searchInput}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && q && searchApps.length === 1) handleAppClick(searchApps[0]); }}
            placeholder={t("searchApps")}
            aria-label={t("searchApps")}
            enterKeyHint="go"
            className={sheet
              ? "h-11 w-full rounded-lg border border-input bg-muted/60 pl-11 pr-3 text-base outline-none placeholder:text-muted-foreground focus:border-ring focus:bg-background focus:ring-2 focus:ring-ring/30"
              : "h-9 w-full rounded-lg border border-input bg-card/60 pl-9 pr-3 text-sm outline-none focus:ring-2 focus:ring-ring"}
          />
        </div>
        {sheet ? (
          <Button variant={editMode ? "default" : "outline"} className="h-11 shrink-0 px-3.5 text-[14px]" onClick={() => { setEditMode((v) => !v); setAddMode(false); setQuery(""); }}>
            {editMode ? <Check className="size-4" /> : <Pencil className="size-4" />}
            {editMode ? t("doneEditing") : shell("editPinned")}
          </Button>
        ) : (
          <Button variant={editMode ? "default" : "ghost"} size="icon" className="h-9 w-9 shrink-0" onClick={() => { setEditMode((v) => !v); setAddMode(false); setQuery(""); }} title={editMode ? t("doneEditing") : t("manageApps")} aria-label={editMode ? t("doneEditing") : t("manageApps")}>
            {editMode ? <Check className="h-4 w-4" /> : <Pencil className="h-3.5 w-3.5" />}
          </Button>
        )}
      </div>

      <ScrollArea style={sheet ? undefined : { maxHeight: editMode ? (embedded ? 360 : "calc(100vh - 260px)") : prefs.maxHeight }}>
        <div className={sheet ? "pb-2" : "px-3 pb-2"}>
          {sheet && appsLoaded && !appsError && !q && gridItems.length > 0 && (
            <h3 className="mb-1 px-1 text-[13px] font-semibold text-muted-foreground">{shell("pinned")}</h3>
          )}
          {!appsLoaded ? (
            <div className="grid gap-3 px-2 py-4" aria-busy="true">
              {[0, 1, 2].map((i) => (
                <div key={i} className="grid gap-1.5" style={{ gridTemplateColumns: `repeat(${cols}, 1fr)` }}>
                  {Array.from({ length: cols }).map((_, j) => (
                    <div key={`${i}-${j}`} className="flex flex-col items-center gap-2 rounded-xl p-2">
                      <div className="h-10 w-10 animate-pulse rounded-xl bg-muted" />
                      <div className="h-2 w-12 animate-pulse rounded bg-muted/70" />
                    </div>
                  ))}
                </div>
              ))}
            </div>
          ) : appsError ? (
            <div className="flex flex-col items-center justify-center py-10 text-center">
              <p className="mb-3 text-sm text-muted-foreground">{translateInterface("m09bb16e48881")}</p>
              <button type="button" onClick={fetchApps} className="text-sm text-primary hover:underline">{translateInterface("m942087cc2d41")}</button>
            </div>
          ) : (q ? searchApps.length === 0 : gridItems.length === 0) ? (
            <div className="flex flex-col items-center justify-center py-10 text-center">
              <p className="mb-3 text-sm text-muted-foreground">{q ? t("noMatchingApps") : t("noAppsInstalled")}</p>
              {!q && isAdmin && <Link href="/market" target={embedded ? "_top" : undefined} className="text-sm text-primary hover:underline" onClick={() => setOpen(false)}>{t("visitMarket")}</Link>}
            </div>
          ) : (
            <div className="grid gap-1" style={{ gridTemplateColumns: `repeat(${cols}, 1fr)` }}>
              {q ? searchApps.map((app) => renderTile(app, "open")) : gridItems.map((item) => item.kind === "app" ? renderTile(item.app, editMode ? "edit" : "open") : renderFolder(item.folder, item.members))}
            </div>
          )}

          {sheet && appsLoaded && !appsError && !q && !editMode && everyApp.length > 0 && (
            <section aria-labelledby="ye-apps-all" className="mt-5">
              <h3 id="ye-apps-all" className="mb-1 px-1 text-[13px] font-semibold text-muted-foreground">{pinnedApps.length > 0 ? shell("moreApps") : t("allApps")}</h3>
              <div className="grid gap-1" style={{ gridTemplateColumns: `repeat(${cols}, 1fr)` }}>
                {everyApp.map((app) => renderTile(app, "open"))}
              </div>
            </section>
          )}

          {sheet && !editMode && (
            <div className="mt-5 overflow-hidden rounded-lg border border-border bg-card">
              {isAdmin && (
                <a href="/market" target={embedded ? "_top" : undefined} onClick={() => onNavigate?.()} className="flex min-h-12 items-center gap-3 px-3.5 text-[15px] transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring">
                  <Store className="size-[18px] text-muted-foreground" />
                  <span className="flex-1">{shell("market")}</span>
                  <ChevronRight className="size-4 text-muted-foreground" />
                </a>
              )}
              <a href={isAdmin ? "/settings/apps" : "/settings"} target={embedded ? "_top" : undefined} onClick={() => onNavigate?.()} className={`flex min-h-12 items-center gap-3 px-3.5 text-[15px] transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring ${isAdmin ? "border-t border-border" : ""}`}>
                <SettingsIcon className="size-[18px] text-muted-foreground" />
                <span className="flex-1">{isAdmin ? shell("appSettings") : shell("settings")}</span>
                <ChevronRight className="size-4 text-muted-foreground" />
              </a>
            </div>
          )}

          {editMode && (
            <div className="mt-2 rounded-xl border border-dashed border-border/70">
              {!addMode ? (
                <button type="button" onClick={() => setAddMode(true)} className="flex w-full items-center justify-center gap-2 py-2.5 text-sm text-muted-foreground transition-colors hover:text-foreground"><Plus className="h-4 w-4" /> {t("addApp")}</button>
              ) : (
                <div className="p-2">
                  <div className="relative mb-2">
                    <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                    <input ref={focusWithPointer} value={addQuery} onChange={(e) => setAddQuery(e.target.value)} placeholder={t("searchApps")} className="h-8 w-full rounded-full border bg-background pl-9 pr-3 text-sm outline-none focus:ring-2 focus:ring-ring" />
                  </div>
                  {addCandidates.length === 0 ? (
                    <p className="py-4 text-center text-xs text-muted-foreground">{t("noAppsToAdd")}</p>
                  ) : (
                    <div className="grid gap-1" style={{ gridTemplateColumns: `repeat(${cols}, 1fr)` }}>
                      {addCandidates.map((app) => renderTile(app, "add"))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </ScrollArea>

      {editMode && !embedded && (
        <div className="space-y-2 border-t px-3 py-2.5">
          <div className="flex items-center justify-between">
            <span className="text-xs text-muted-foreground">{translateInterface("m53aade77cd69")}</span>
            <div className="flex items-center gap-1">
              {[3, 4, 5].map((n) => (
                <button key={n} className={`h-6 w-6 rounded text-xs font-medium transition-colors ${prefs.columns === n ? "bg-primary text-primary-foreground" : "bg-accent/60 text-foreground/60 hover:bg-accent"}`} onClick={() => persistPrefs({ ...prefs, columns: n })}>{n}</button>
              ))}
            </div>
          </div>
          <div className="flex items-center justify-between gap-3">
            <span className="text-xs text-muted-foreground">{translateInterface("ma86cafc75686")}</span>
            <input type="range" min="0.7" max="1.5" step="0.1" value={prefs.iconScale} onChange={(e) => persistPrefs({ ...prefs, iconScale: parseFloat(e.target.value) })} className="h-1.5 w-24 cursor-pointer appearance-none rounded-full bg-accent [&::-webkit-slider-thumb]:h-3 [&::-webkit-slider-thumb]:w-3 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-primary" />
          </div>
        </div>
      )}

      {onOpenLauncher && !sheet && (
        <div className="border-t p-2">
          <button type="button" onClick={() => { onOpenLauncher(); setOpen(false); }} className="flex w-full items-center justify-center gap-2 rounded-lg py-2 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"><LayoutGrid className="h-4 w-4" /> {t("allApps")}</button>
        </div>
      )}

      {openFolder && (
        <div className="absolute inset-0 z-30 grid place-items-center bg-background/70 p-4 backdrop-blur-sm" onClick={() => setOpenFolderId(null)}>
          <div className="w-[min(320px,92%)] rounded-2xl border bg-popover p-4 shadow-2xl" onClick={(event) => event.stopPropagation()}>
            <input value={openFolder.name} onChange={(event) => renameFolder(openFolder.id, event.target.value)} className="mb-3 w-full rounded-md bg-transparent text-center text-sm font-semibold outline-none focus:bg-accent/40" aria-label={translateInterface("m14d34edf50ef")} />
            <div className="grid grid-cols-3 gap-2">{openMembers.map((app) => <div key={app.id} className="relative">{renderTile(app, "open")}{editMode && <button type="button" onClick={() => removeFromFolder(app.id)} className="absolute right-0 top-0 grid h-5 w-5 place-items-center rounded-full border bg-background" aria-label={translateInterface("m0a035fc09bac", { value0: String(app.name) })}><X className="h-3 w-3" /></button>}</div>)}</div>
          </div>
        </div>
      )}
    </div>
  );

  // Lifted ghost following the cursor (portaled to body to escape the
  // popover's backdrop-filter containing block).
  const ghost = drag.ghost && draggedItem && typeof document !== "undefined"
    ? createPortal(
        <div className="pointer-events-none fixed z-[200] -translate-x-1/2 -translate-y-1/2 opacity-90" style={{ left: drag.ghost.x, top: drag.ghost.y }}>
          <div className="grid place-items-center overflow-hidden rounded-xl border bg-card shadow-2xl" style={{ width: iconPx, height: iconPx }}>
            {draggedItem.kind === "app" ? <AppIcon icon={draggedItem.app.icon} customIconUrl={draggedItem.app.custom_icon_url} name={draggedItem.app.name} size={iconPx} /> : <LayoutGrid className="h-5 w-5" />}
          </div>
        </div>,
        document.body
      )
    : null;

  if (embedded) return <div className="w-full bg-transparent">{content}{ghost}</div>;

  return (
    <Popover open={open} onOpenChange={(v) => { setOpen(v); if (!v) { setEditMode(false); setAddMode(false); setQuery(""); } }}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="icon" className="h-9 w-9" aria-label={t("title")}><DotsIcon className="h-4 w-4" /></Button>
      </PopoverTrigger>
      <PopoverContent align="end" sideOffset={8} className="w-[360px] rounded-2xl border-border/60 bg-popover/80 p-0 backdrop-blur-xl" onInteractOutside={(e) => { if (editMode) e.preventDefault(); }} onEscapeKeyDown={(e) => { if (editMode) { e.preventDefault(); setEditMode(false); } }}>
        {content}
      </PopoverContent>
      {ghost}
    </Popover>
  );
}

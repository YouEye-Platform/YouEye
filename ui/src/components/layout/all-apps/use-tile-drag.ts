/**
 * Dragging in All apps, on @youeye/motion's pointer drag (mouse and pen: press and move; touch: hold, then move).
 *
 * The icon lifts onto its own layer and follows the pointer; its place stays open in the grid. Resting between
 * places makes the others move aside; resting on the middle of another app shows a folder forming (let go: a new
 * folder); on the middle of a folder it grows (let go: the app goes in), and resting longer opens it. Out of an
 * open folder, the folder closes and the app comes back to the grid. Escape puts everything back.
 */

import { useCallback, useEffect, useRef, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import {
  animate, centreZone, createPointerDrag, Dwell, DWELL, liftLayer, reorderIndex,
  type DragEnd, type DragPoint, type LiftLayer, type PointerDrag, type RectLike,
} from "@youeye/motion";
import {
  addToFolder, isFolderKey, keyId, mergeIntoNewFolder, moveInFolder, moveInGrid, newFolderId, sameLayout, takeOutOfFolder,
  type Apps, type Arrangement,
} from "./model";
import { LIFT } from "./styles";
import type { TileZone } from "./tile";

export type DragZone = "grid" | "folder";
export interface Hover { kind: "merge" | "into"; key: string }
export interface CommitOptions { flip?: boolean; save?: boolean; overrides?: Map<string, DOMRect>; after?: () => void }

/** What the drag needs from the page; read through a ref, so it always sees the page as it is now. */
export interface DragHost {
  arr(): Arrangement;
  apps(): Apps;
  arrange(): boolean;
  hover(): Hover | null;
  openFolderId(): string | null;
  /** Icon size (px) of each zone, and the tile's top padding, to find an icon's middle. */
  iconSize(zone: DragZone): number;
  gridEl(): HTMLElement | null;
  folderGridEl(): HTMLElement | null;
  panelEl(): HTMLElement | null;
  scrollerEl(): HTMLElement | null;
  commit(next: Arrangement, options?: CommitOptions): void;
  setDrag(drag: { key: string; zone: DragZone } | null): void;
  setHover(hover: Hover | null): void;
  startArrange(): void;
  closeMenu(): void;
  /** Touch: the hold opens More (the finger has not moved yet). */
  holdMenu(key: string, zone: TileZone, tile: HTMLElement): void;
  openFolder(folderId: string): void;
  closeFolder(): void;
  /** The name of a folder made from these apps. */
  folderName(appIds: string[]): string;
  merged(folderId: string): void;
  movedInto(appId: string, folderId: string): void;
}

type Intent = { kind: "move"; to: number } | { kind: "merge" | "into"; key: string };

interface Active {
  key: string;
  zone: DragZone;
  lift: LiftLayer;
  /** In a folder that opened under the pointer: only once the pointer has been inside does leaving count. */
  inside: boolean;
  snapshot: Arrangement;
  folderAtStart: string | null;
  point: { x: number; y: number };
  intent: Intent | null;
  intentId: string | null;
}

const TILE_TOP = 8;
const LEAVE_MS = 280;
const INTO_MS = 160;

/** Where a tile is laid out (without the transform of a move in progress), so the slots do not jitter. */
function laidOut(tile: HTMLElement, zone: HTMLElement): RectLike {
  const box = zone.getBoundingClientRect();
  return { left: box.left + tile.offsetLeft, top: box.top + tile.offsetTop, width: tile.offsetWidth, height: tile.offsetHeight };
}

export function useTileDrag(host: RefObject<DragHost>) {
  const active = useRef<Active | null>(null);
  const controller = useRef<PointerDrag | null>(null);
  const dwell = useRef<Dwell<string> | null>(null);
  const springOpen = useRef<Dwell<string> | null>(null);
  const leave = useRef<Dwell<string> | null>(null);

  const evaluate = useCallback(() => {
    const a = active.current;
    const h = host.current;
    if (!a || !h) return;
    const point = a.point;
    if (a.zone === "folder") {
      const panel = h.panelEl();
      const settled = panel && !panel.getAnimations().some((each) => each.playState === "running");
      if (panel && settled) {
        const r = panel.getBoundingClientRect();
        const out = point.x < r.left - 4 || point.x > r.right + 4 || point.y < r.top - 4 || point.y > r.bottom + 4;
        if (!out) a.inside = true;
        leave.current?.update(out && a.inside ? "out" : null);
      }
    }
    const zoneEl = a.zone === "grid" ? h.gridEl() : h.folderGridEl();
    if (!zoneEl) return;
    const tiles = [...zoneEl.querySelectorAll<HTMLElement>(":scope > [data-flip-key]")];
    const keys = tiles.map((tile) => tile.getAttribute("data-flip-key") ?? "");
    const rects = tiles.map((tile) => laidOut(tile, zoneEl));
    const from = keys.indexOf(a.key);
    let intent: Intent | null = null;
    if (a.zone === "grid" && !isFolderKey(a.key)) {
      const size = h.iconSize("grid");
      keys.forEach((key, index) => {
        if (intent || key === a.key) return;
        const r = rects[index];
        const icon = { left: r.left + r.width / 2 - size / 2, top: r.top + TILE_TOP, width: size, height: size };
        if (centreZone(icon, point, 0.6)) intent = { kind: isFolderKey(key) ? "into" : "merge", key };
      });
    }
    if (!intent && from >= 0) {
      const to = reorderIndex(rects, point, from, { reach: 1.25 });
      if (to !== from) intent = { kind: "move", to };
    }
    const found = intent as Intent | null;
    const id = !found ? null : found.kind === "move" ? `move:${found.to}` : `${found.kind}:${found.key}`;
    if (id !== a.intentId) {
      a.intentId = id;
      a.intent = found;
      const hover = h.hover();
      if (hover && (!found || found.kind === "move" || found.key !== hover.key)) h.setHover(null);
    }
    dwell.current?.update(id, !found ? 0 : found.kind === "move" ? DWELL.reorder : found.kind === "merge" ? DWELL.folder : INTO_MS);
    springOpen.current?.update(found && found.kind === "into" ? found.key : null);
  }, [host]);

  useEffect(() => {
    dwell.current = new Dwell<string>({
      delay: DWELL.reorder,
      onFire: (id) => {
        const a = active.current, h = host.current;
        if (!a || !h || a.intentId !== id || !a.intent) return;
        const intent = a.intent;
        if (intent.kind === "move") {
          const arr = h.arr(), apps = h.apps();
          const folderId = h.openFolderId();
          const next = a.zone === "grid" ? moveInGrid(arr, apps, a.key, intent.to)
            : folderId ? moveInFolder(arr, apps, folderId, keyId(a.key), intent.to) : arr;
          a.intentId = null;
          a.intent = null;
          dwell.current?.cancel();
          h.commit(next, { flip: true });
        } else {
          h.setHover({ kind: intent.kind, key: intent.key });
        }
      },
    });
    springOpen.current = new Dwell<string>({
      delay: DWELL.springOpen,
      onFire: (key) => {
        const a = active.current, h = host.current;
        if (!a || !h || a.zone !== "grid" || a.intent?.kind !== "into" || a.intent.key !== key) return;
        const folderId = keyId(key);
        const next = addToFolder(h.arr(), keyId(a.key), folderId);
        a.zone = "folder";
        a.inside = false;
        a.intent = null;
        a.intentId = null;
        dwell.current?.cancel();
        h.setHover(null);
        h.openFolder(folderId);
        h.setDrag({ key: a.key, zone: "folder" });
        h.commit(next, { flip: false });
      },
    });
    leave.current = new Dwell<string>({
      delay: LEAVE_MS,
      onFire: () => {
        const a = active.current, h = host.current;
        if (!a || !h || a.zone !== "folder") return;
        const next = takeOutOfFolder(h.arr(), keyId(a.key));
        a.zone = "grid";
        a.inside = false;
        a.intent = null;
        a.intentId = null;
        dwell.current?.cancel();
        h.closeFolder();
        h.setDrag({ key: a.key, zone: "grid" });
        h.commit(next, { flip: true });
      },
    });
    return () => {
      dwell.current?.cancel();
      springOpen.current?.cancel();
      leave.current?.cancel();
      active.current?.lift.remove(); // the page goes away mid-drag: no lifted copy left behind
      active.current = null;
      controller.current?.cancel();
    };
  }, [host]);

  const start = useCallback((key: string, zone: DragZone, tile: HTMLElement, point: DragPoint) => {
    const h = host.current;
    const plate = tile.querySelector<HTMLElement>("[data-plate]");
    if (!h || !plate) return;
    const lift = liftLayer(plate, { x: point.startX, y: point.startY, scale: 1.12, className: LIFT });
    lift.move(point.x, point.y);
    active.current = {
      key, zone, lift, inside: zone === "folder", snapshot: h.arr(), folderAtStart: h.openFolderId(),
      point: { x: point.x, y: point.y }, intent: null, intentId: null,
    };
    h.closeMenu();
    h.startArrange();
    h.setDrag({ key, zone });
  }, [host]);

  const move = useCallback((point: DragPoint) => {
    const a = active.current;
    if (!a) return;
    a.lift.move(point.x, point.y);
    a.point = { x: point.x, y: point.y };
    evaluate();
  }, [evaluate]);

  const finish = useCallback((end: DragEnd) => {
    const a = active.current, h = host.current;
    active.current = null;
    dwell.current?.cancel();
    springOpen.current?.cancel();
    leave.current?.cancel();
    if (!a || !h) return;
    const liftRect = a.lift.rect();
    const removeLift = () => a.lift.remove();
    const appId = keyId(a.key);
    const hover = h.hover();
    h.setDrag(null);
    h.setHover(null);
    if (end.cancelled) {
      if (h.openFolderId() && h.openFolderId() !== a.folderAtStart) h.closeFolder();
      h.commit(a.snapshot, { flip: true, overrides: new Map([[a.key, liftRect]]), after: removeLift });
      return;
    }
    if (a.zone === "grid" && hover?.kind === "merge" && !isFolderKey(a.key)) {
      const targetId = keyId(hover.key);
      const folder = { id: newFolderId(), name: h.folderName([targetId, appId]) };
      const next = mergeIntoNewFolder(h.arr(), targetId, appId, folder);
      h.commit(next, { flip: true, save: true, overrides: new Map([[`m:${appId}`, liftRect]]), after: removeLift });
      h.merged(folder.id);
      return;
    }
    if (a.zone === "grid" && hover?.kind === "into" && !isFolderKey(a.key)) {
      const folderId = keyId(hover.key);
      const next = addToFolder(h.arr(), appId, folderId);
      h.commit(next, {
        flip: true, save: true, overrides: new Map([[`m:${appId}`, liftRect]]),
        after: () => {
          removeLift();
          const plate = h.gridEl()?.querySelector(`[data-flip-key="${CSS.escape(hover.key)}"] [data-plate]`);
          animate(plate, [{ transform: "scale(1.14)" }, { transform: "none" }], "lift");
        },
      });
      h.movedInto(appId, folderId);
      return;
    }
    h.commit(h.arr(), { flip: true, save: !sameLayout(a.snapshot, h.arr()), overrides: new Map([[a.key, liftRect]]), after: removeLift });
  }, [host]);

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLLIElement>, key: string, zone: TileZone) => {
    const h = host.current;
    if (!h || zone === "search" || event.button !== 0) return;
    if (controller.current && controller.current.state !== "ended") return; // one drag at a time
    if ((event.target as Element).closest("[data-more]")) return;
    const tile = event.currentTarget;
    const arranging = h.arrange();
    controller.current = createPointerDrag(event.nativeEvent, {
      holdMs: arranging ? 150 : 420,
      scroller: () => (active.current?.zone === "folder" ? h.panelEl() : h.scrollerEl()),
      onHold: () => { if (!h.arrange()) h.holdMenu(key, zone, tile); },
      onStart: (point) => start(key, zone, tile, point),
      onMove: move,
      onEnd: finish,
    });
  }, [finish, host, move, start]);

  return { onPointerDown, dragging: () => Boolean(active.current) };
}

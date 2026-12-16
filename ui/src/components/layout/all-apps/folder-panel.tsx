"use client";

/**
 * An open folder: it grows out of its tile over the blurred grid (the window, or All apps' box), shows its name
 * (click to rename), its apps (drag to reorder, or out to take one out), Pin folder to drawer and close; closing
 * shrinks it back into the tile.
 */

import { useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { X, Pin } from "lucide-react";
import { animate, fade, finished } from "@youeye/motion";
import { FLOAT_SHADOW, FOCUS, HOVER_FILL, MATERIAL, PILL, PILL_ON, ROUND } from "./styles";

const tilePlate = (folderId: string) =>
  document.querySelector(`[data-zone="grid"][data-flip-key="f:${CSS.escape(folderId)}"] [data-plate]`);

/** The transform that draws `from` (the panel) over `to` (the tile's icon). */
function onto(from: DOMRect, to: DOMRect): string {
  return `translate(${to.left - from.left}px, ${to.top - from.top}px) scale(${to.width / from.width}, ${to.height / from.height})`;
}

/**
 * Closes an open folder with its movement: a copy of the layer shrinks back into the folder's tile (or fades when
 * the tile is gone) while the real one is taken away at once, so the page underneath can change freely.
 */
export function closeFolderLayer(layer: HTMLElement | null, folderId: string) {
  if (!layer?.isConnected) return;
  const copy = layer.cloneNode(true) as HTMLElement;
  copy.removeAttribute("id");
  for (const el of copy.querySelectorAll("[id], [data-flip-key], [data-key]")) {
    el.removeAttribute("id");
    el.removeAttribute("data-flip-key");
    el.removeAttribute("data-key");
  }
  copy.setAttribute("aria-hidden", "true");
  copy.inert = true;
  copy.style.pointerEvents = "none";
  layer.parentElement?.appendChild(copy);
  const panel = copy.querySelector<HTMLElement>("[data-folder-panel]");
  const scrim = copy.querySelector<HTMLElement>("[data-folder-scrim]");
  const content = copy.querySelector<HTMLElement>("[data-folder-content]");
  // The copy is only a picture of the folder going away: nothing looks for it as the open folder.
  for (const el of [panel, scrim, content]) {
    el?.removeAttribute("data-folder-panel");
    el?.removeAttribute("data-folder-scrim");
    el?.removeAttribute("data-folder-content");
  }
  copy.setAttribute("data-folder-closing", "");
  const plate = tilePlate(folderId);
  let moving: Animation | null = null;
  if (panel && plate) {
    panel.style.transformOrigin = "0 0";
    animate(content, [{ opacity: 1 }, { opacity: 0 }], "lift");
    moving = animate(panel, [{ transform: "none", opacity: 1 }, { transform: onto(panel.getBoundingClientRect(), plate.getBoundingClientRect()), opacity: 0.5 }], "sheet", { fill: "forwards" });
  } else if (panel) {
    moving = animate(panel, [{ transform: "none", opacity: 1 }, { transform: "scale(.94)", opacity: 0 }], "lift", { fill: "forwards" });
  }
  fade(scrim, 1, 0, { fill: "forwards" });
  finished(moving, () => copy.remove());
}

export function FolderPanel(props: {
  folderId: string;
  name: string;
  subtitle: string;
  renaming: boolean;
  pinned: boolean;
  phone: boolean;
  /** Inside All apps' box (an overlay): the scrim and the panel cover the box only, not the window. */
  contained?: boolean;
  labels: { close: string; rename: string; folderName: string; pin: string; inDrawer: string };
  layerRef: RefObject<HTMLDivElement | null>;
  panelRef: RefObject<HTMLDivElement | null>;
  onStartRename: () => void;
  /** The new name, or null to keep the old one. */
  onRename: (name: string | null) => void;
  onTogglePin: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const { folderId, name, subtitle, renaming, pinned, phone, contained, labels, layerRef, panelRef } = props;
  const inputRef = useRef<HTMLInputElement | null>(null);
  const done = useRef(false);

  // Opens out of the folder's tile.
  useLayoutEffect(() => {
    const panel = panelRef.current, layer = layerRef.current;
    if (!panel || !layer) return;
    fade(layer.querySelector("[data-folder-scrim]"), 0, 1);
    const plate = tilePlate(folderId);
    if (plate) {
      panel.style.transformOrigin = "0 0";
      animate(panel, [{ transform: onto(panel.getBoundingClientRect(), plate.getBoundingClientRect()), opacity: 0.5 }, { transform: "none", opacity: 1 }], "sheet");
      animate(layer.querySelector("[data-folder-content]"), [{ opacity: 0 }, { opacity: 0, offset: 0.25 }, { opacity: 1 }], "sheet");
    } else {
      animate(panel, [{ transform: "scale(.94)", opacity: 0 }, { transform: "none", opacity: 1 }], "sheet");
    }
    if (!panel.contains(document.activeElement)) {
      panel.querySelector<HTMLElement>("[data-tile-button][tabindex='0'], [data-tile-button]")?.focus({ preventScroll: true });
    }
    // Only when it opens: the same folder re-rendering must not grow again.
  }, [folderId, layerRef, panelRef]);

  // Renaming ended with Enter or Escape: the field is gone, so the focus goes to the name.
  const wasRenaming = useRef(renaming);
  useLayoutEffect(() => {
    const ended = wasRenaming.current && !renaming;
    wasRenaming.current = renaming;
    if (ended && (!document.activeElement || document.activeElement === document.body)) {
      panelRef.current?.querySelector<HTMLElement>("[data-folder-name]")?.focus({ preventScroll: true });
    }
  }, [panelRef, renaming]);

  useLayoutEffect(() => {
    if (!renaming) return;
    done.current = false;
    inputRef.current?.focus({ preventScroll: true });
    inputRef.current?.select();
  }, [renaming]);

  const finish = (value: string | null) => {
    if (done.current) return;
    done.current = true;
    props.onRename(value);
  };

  return (
    <div ref={layerRef} className={`${contained ? "absolute" : "fixed"} inset-0 z-40 flex items-center justify-center p-4`}>
      <div data-folder-scrim="" aria-hidden="true" className="absolute inset-0 bg-[color-mix(in_srgb,var(--background)_22%,transparent)] backdrop-blur-[14px]" onClick={props.onClose} />
      <div
        ref={panelRef}
        data-folder-panel=""
        role="dialog"
        aria-modal="true"
        aria-label={name}
        className={`relative ${contained ? "max-h-full" : "max-h-[calc(100vh-120px)]"} w-[min(600px,100%)] overflow-auto text-foreground ${phone ? "rounded-[30px] px-2.5 pb-3 pt-[18px]" : "rounded-[32px] px-[22px] pb-4 pt-[22px]"} ${MATERIAL} ${FLOAT_SHADOW}`}
      >
        <div data-folder-content="">
          <div className="mx-10 mb-2.5 flex justify-center">
            {renaming ? (
              <input
                ref={inputRef}
                data-folder-name-input=""
                defaultValue={name}
                maxLength={80}
                aria-label={labels.folderName}
                onKeyDown={(event) => {
                  if (event.key === "Enter") { event.preventDefault(); finish(event.currentTarget.value); }
                  else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); finish(null); }
                }}
                onBlur={(event) => finish(event.currentTarget.value)}
                className="w-[min(340px,100%)] rounded-[10px] bg-[color-mix(in_srgb,var(--foreground)_6%,transparent)] px-3 py-1 text-center text-[22px] font-semibold text-foreground outline-[3px] outline-ring [outline-style:solid]"
              />
            ) : (
              <button
                type="button"
                data-folder-name=""
                aria-label={labels.rename}
                title={labels.rename}
                onClick={props.onStartRename}
                className={`max-w-full truncate rounded-[10px] px-3 py-1 text-[22px] font-semibold ${HOVER_FILL} ${FOCUS}`}
              >
                {name}
              </button>
            )}
          </div>
          {props.children}
          <div className="mx-2 mt-2 flex flex-wrap items-center gap-2.5 text-[12.5px] text-muted-foreground">
            <span>{subtitle}</span>
            <span className="flex-1" />
            <button type="button" data-folder-pin="" aria-pressed={pinned} onClick={props.onTogglePin} className={pinned ? PILL_ON : PILL}>
              <Pin className="h-4 w-4" aria-hidden="true" />
              {pinned ? labels.inDrawer : labels.pin}
            </button>
          </div>
        </div>
        <button type="button" data-folder-close="" aria-label={labels.close} title={labels.close} onClick={props.onClose} className={`absolute right-3.5 top-3.5 ${ROUND}`}>
          <X className="h-[17px] w-[17px]" />
        </button>
      </div>
    </div>
  );
}

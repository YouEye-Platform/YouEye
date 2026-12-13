"use client";

/**
 * A small floating menu (More on an app or a folder, and Tidy up): opens at the button, the pointer or the
 * pressed item, keeps inside the window, and works from the keyboard (arrows, Home, End, Enter, Escape, Tab).
 */

import { useLayoutEffect, useRef, type ReactNode } from "react";
import { animate } from "@youeye/motion";
import { FLOAT_SHADOW, MATERIAL } from "./styles";

export type MenuEntry =
  | { kind: "item"; id: string; label: string; icon?: ReactNode; onSelect: () => void }
  | { kind: "label"; id: string; text: string }
  | { kind: "separator"; id: string };

export interface MenuAnchor {
  /** The element the menu belongs to (it opens below it, or above when there is no room). */
  rect?: DOMRect;
  /** Where the pointer was (right-click). */
  at?: { x: number; y: number };
}

const WIDTH = 248;
const GAP = 6;
const EDGE = 8;

export function Menu({ entries, anchor, label, onClose }: {
  entries: MenuEntry[];
  anchor: MenuAnchor;
  label: string;
  /** `restoreFocus`: the menu was left with the keyboard (Escape, Tab) or an item was chosen. */
  onClose: (restoreFocus: boolean) => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const menu = ref.current;
    if (!menu) return;
    const height = menu.offsetHeight;
    const width = Math.min(WIDTH, innerWidth - EDGE * 2);
    let x: number, y: number, originX = "left", originY = "top";
    if (anchor.at) { x = anchor.at.x; y = anchor.at.y; }
    else if (anchor.rect) { x = anchor.rect.left; y = anchor.rect.bottom + GAP; }
    else { x = (innerWidth - width) / 2; y = (innerHeight - height) / 2; }
    if (x + width > innerWidth - EDGE) { x = (anchor.at ? anchor.at.x : anchor.rect ? anchor.rect.right : innerWidth) - width; originX = "right"; }
    if (y + height > innerHeight - EDGE) {
      y = (anchor.at ? anchor.at.y : anchor.rect ? anchor.rect.top - GAP : innerHeight) - height;
      originY = "bottom";
    }
    menu.style.left = `${Math.max(EDGE, Math.min(x, innerWidth - width - EDGE))}px`;
    menu.style.top = `${Math.max(EDGE, y)}px`;
    menu.style.width = `${width}px`;
    menu.style.transformOrigin = `${originY} ${originX}`;
    menu.style.visibility = "visible";
    animate(menu, [{ opacity: 0, transform: "scale(.94)" }, { opacity: 1, transform: "none" }], "lift");
    menu.querySelector<HTMLElement>("[role=menuitem]")?.focus({ preventScroll: true });
    // Opened once per anchor; the entries may change while it is open (a pin saved) without moving it.
  }, [anchor]);

  const items = () => [...(ref.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
  const move = (step: number | "first" | "last") => {
    const list = items();
    if (!list.length) return;
    const at = list.indexOf(document.activeElement as HTMLElement);
    const next = step === "first" ? 0 : step === "last" ? list.length - 1 : (at + step + list.length) % list.length;
    list[next].focus();
  };

  return (
    <>
      <div className="fixed inset-0 z-[60]" aria-hidden="true" onPointerDown={(event) => { event.preventDefault(); onClose(false); }} onContextMenu={(event) => { event.preventDefault(); onClose(false); }} />
      <div
        ref={ref}
        role="menu"
        aria-label={label}
        className={`fixed z-[61] max-h-[calc(100vh-16px)] overflow-auto rounded-[14px] p-[5px] text-foreground ${MATERIAL} ${FLOAT_SHADOW}`}
        style={{ left: 0, top: 0, width: WIDTH, visibility: "hidden" }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") { event.preventDefault(); move(1); }
          else if (event.key === "ArrowUp") { event.preventDefault(); move(-1); }
          else if (event.key === "Home") { event.preventDefault(); move("first"); }
          else if (event.key === "End") { event.preventDefault(); move("last"); }
          else if (event.key === "Escape" || event.key === "Tab") { event.preventDefault(); event.stopPropagation(); onClose(true); }
          else if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) { event.preventDefault(); event.stopPropagation(); }
        }}
      >
        {entries.map((entry) => {
          if (entry.kind === "separator") return <div key={entry.id} role="separator" className="mx-2 my-[5px] border-t-[0.5px] border-[color-mix(in_srgb,var(--foreground)_14%,transparent)]" />;
          if (entry.kind === "label") return <div key={entry.id} role="presentation" className="px-[9px] pb-[3px] pt-1.5 text-[11.5px] font-semibold text-muted-foreground">{entry.text}</div>;
          return (
            <button
              key={entry.id}
              type="button"
              role="menuitem"
              tabIndex={-1}
              data-menu-item={entry.id}
              onClick={() => { onClose(true); entry.onSelect(); }}
              onPointerMove={(event) => { if (document.activeElement !== event.currentTarget) event.currentTarget.focus({ preventScroll: true }); }}
              className="flex w-full items-center gap-2.5 rounded-lg px-[9px] py-1.5 text-left text-[13.5px] outline-none hover:bg-primary hover:text-primary-foreground focus-visible:bg-primary focus-visible:text-primary-foreground [&>svg]:h-4 [&>svg]:w-4 [&>svg]:flex-none"
            >
              {entry.icon}
              <span className="min-w-0 flex-1 truncate">{entry.label}</span>
            </button>
          );
        })}
      </div>
    </>
  );
}

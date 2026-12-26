"use client";

/**
 * BottomSheet — the phone's sheet for bounded tasks (YouEye's sheet, the apps): it floats above the
 * page's bottom edge with rounded corners, like the bar it opens from.
 * One scrolling area (no nested scroll traps), the title and Close always in
 * view, Escape and the backdrop close it, focus goes to the sheet (not to a
 * field, so no keyboard jumps up) and back to the opener afterwards.
 * It moves with `useSheetMotion`: it rises with the sheet spring, follows a drag
 * down from its handle or title (or from its list at the top) and closes past a
 * third or on a flick; the backdrop's dimming follows it.
 */

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { useSheetMotion } from "@youeye/motion/react";

export function BottomSheet({
  open,
  onClose,
  title,
  closeLabel,
  tall = false,
  height,
  dim = true,
  headerAction,
  footer,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  closeLabel: string;
  /** Full height (the app list); otherwise as tall as its content. */
  tall?: boolean;
  /** A fixed share of the screen (the home's galleries: "58dvh", "86dvh"); it rises with the sheet spring. */
  height?: string;
  /** Darken what is behind (off for the wallpaper gallery, so the home shows the wallpaper picked). */
  dim?: boolean;
  headerAction?: ReactNode;
  /** Kept in view under the scrolling area (the wallpaper gallery's colours and switches). */
  footer?: ReactNode;
  children: ReactNode;
}) {
  const titleId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const backdrop = useRef<HTMLButtonElement>(null);
  const grab = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = useState(false);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => setMounted(true), []);

  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement as HTMLElement | null;
    panel.current?.focus({ preventScroll: true });
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onCloseRef.current();
    };
    window.addEventListener("keydown", onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
      opener?.focus?.({ preventScroll: true });
    };
  }, [open]);

  // Rendered while open and while it slides away after closing.
  const { present } = useSheetMotion({ open: open && mounted, onClose, panelRef: panel, backdropRef: backdrop, grabRef: grab, listRef: list });

  // While it slides away it shows what it showed when it closed (an owner may drop its content as it closes, as the
  // wallpaper gallery does).
  const shown = useRef({ title, headerAction, footer, children });
  useLayoutEffect(() => {
    if (open) shown.current = { title, headerAction, footer, children };
  });
  // eslint-disable-next-line react-hooks/refs -- read only while closed, after the last open render stored it
  const content = open ? { title, headerAction, footer, children } : shown.current;

  if (!present || !mounted) return null;

  return createPortal(
    // While it slides away, taps reach what is behind it.
    <div className={`fixed inset-0 z-[100] text-foreground ${open ? "" : "pointer-events-none"}`}>
      <button
        ref={backdrop}
        type="button"
        tabIndex={-1}
        aria-label={closeLabel}
        className={dim ? "absolute inset-0 bg-black/35" : "absolute inset-0 bg-transparent"}
        onClick={onClose}
      />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={`absolute inset-x-2 bottom-[calc(8px+env(safe-area-inset-bottom))] flex flex-col rounded-[28px] border border-border bg-background shadow-[0_20px_60px_rgba(0,0,0,0.25)] outline-none ${
          tall ? "top-[max(env(safe-area-inset-top),12px)]" : "max-h-[calc(100dvh-56px)]"
        }`}
        style={height ? { height } : undefined}
      >
        {/* The handle and the title: a drag here moves the sheet. */}
        <div ref={grab} data-sheet-grab="" className="shrink-0 select-none">
          <div aria-hidden="true" className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-border" />
          <div className="flex shrink-0 items-center gap-2 px-4 pb-2 pt-1.5">
            <h2 id={titleId} className="min-w-0 flex-1 truncate text-[17px] font-semibold leading-tight">
              {content.title}
            </h2>
            {content.headerAction}
            <button
              type="button"
              onClick={onClose}
              aria-label={closeLabel}
              className="-mr-1.5 grid size-11 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
              <X className="size-5" />
            </button>
          </div>
        </div>
        <div ref={list} data-sheet-list="" className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-4 last:rounded-b-[27px]">
          {content.children}
        </div>
        {content.footer ? <div className="shrink-0 border-t border-border px-4 pb-3 pt-2.5">{content.footer}</div> : null}
      </div>
    </div>,
    document.body,
  );
}

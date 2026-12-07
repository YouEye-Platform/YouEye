"use client";

/**
 * BottomSheet — the phone's sheet for bounded tasks (YouEye's sheet, the apps), as on the dashboard: it
 * floats above the page's bottom edge with rounded corners, like the bar it opens from.
 * One scrolling area (no nested scroll traps), the title and Close always in view, Escape and the
 * backdrop close it, focus goes to the sheet (not to a field, so no keyboard jumps up) and back to
 * the opener afterwards. `flush` hands the whole body to one child (the app list's frame).
 */

import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";

export function BottomSheet({
  open,
  onClose,
  title,
  closeLabel,
  tall = false,
  flush = false,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  closeLabel: string;
  /** Full height (the app list); otherwise as tall as its content. */
  tall?: boolean;
  /** The body has no padding and does not scroll itself (its child, e.g. an iframe, fills it). */
  flush?: boolean;
  children: ReactNode;
}) {
  const titleId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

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

  // Opens only after a tap or click, so never during the server render.
  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div className="ye-shell fixed inset-0 z-[100] text-foreground">
      <button
        type="button"
        tabIndex={-1}
        aria-label={closeLabel}
        className="absolute inset-0 bg-black/35 animate-in fade-in-0 duration-150 motion-reduce:animate-none"
        onClick={onClose}
      />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={`absolute inset-x-2 bottom-[calc(8px+env(safe-area-inset-bottom))] flex flex-col rounded-[28px] border border-border bg-background shadow-[0_20px_60px_rgba(0,0,0,0.25)] outline-none animate-in slide-in-from-bottom-6 fade-in-0 duration-200 motion-reduce:animate-none ${
          tall ? "top-[max(env(safe-area-inset-top),12px)]" : "max-h-[calc(100dvh-56px)]"
        }`}
      >
        <div aria-hidden="true" className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-border" />
        <div className="flex shrink-0 items-center gap-2 px-4 pb-2 pt-1.5">
          <h2 id={titleId} className="min-w-0 flex-1 truncate text-[17px] font-semibold leading-tight">
            {title}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={closeLabel}
            className="-mr-1.5 grid size-11 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          >
            <X className="size-5" />
          </button>
        </div>
        <div
          className={
            flush
              ? "flex min-h-0 flex-1 flex-col"
              : "min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-4"
          }
        >
          {children}
        </div>
      </div>
    </div>,
    document.body,
  );
}

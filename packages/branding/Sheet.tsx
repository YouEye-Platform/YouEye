"use client";

import { useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import "./sheet.css";

/**
 * A choice opened from a page: a sheet from the bottom on a phone, a dialog on a wider screen. The browser's own
 * modal dialog: what is behind it is out of reach, Escape closes it, and focus goes back to what opened it. Without a
 * footer it has a close button (`closeLabel`).
 */
export function Sheet({ title, closeLabel, footer, tall = false, onClose, children }: {
  title: string;
  closeLabel?: string;
  footer?: ReactNode;
  /** As high as there is room for, so the page inside keeps its place while its content changes. */
  tall?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const pressed = useRef<EventTarget | null>(null);
  const titleId = useId();
  // A layout effect: its clean-up runs while the dialog is still in the page, so closing it gives the focus back.
  useLayoutEffect(() => {
    const el = dialog.current!;
    if (!el.open) el.showModal();
    el.querySelector<HTMLElement>("h2")?.focus({ preventScroll: true });
    // Escape is the sheet's alone while it is open (the browser turns it into `cancel` below): a page or dialog around
    // it stays. On the window, because a dialog around it may already listen on the document as the key goes down.
    const keep = (e: KeyboardEvent) => { if (e.key === "Escape") e.stopPropagation(); };
    window.addEventListener("keydown", keep, true);
    return () => { window.removeEventListener("keydown", keep, true); el.close(); };
  }, []);
  return (
    <dialog
      ref={dialog}
      className="ye-sheet"
      data-tall={tall || undefined}
      aria-labelledby={titleId}
      onCancel={(e) => {
        // A file chooser inside it that is cancelled says "cancel" too.
        if (e.target !== e.currentTarget) return;
        e.preventDefault();
        onClose();
      }}
      onPointerDown={(e) => { pressed.current = e.target; }}
      // The dimmed part around it: a press that began there, not a selection dragged out of a field.
      onClick={(e) => { if (e.target === e.currentTarget && pressed.current === e.currentTarget) onClose(); }}
    >
      <div className="ye-sheet-in">
        <header>
          <h2 id={titleId} tabIndex={-1}>{title}</h2>
          {closeLabel && <button type="button" className="ye-sheet-close" aria-label={closeLabel} onClick={onClose}><X size={20} aria-hidden="true" /></button>}
        </header>
        <div className="ye-sheet-body">{children}</div>
        {footer && <footer>{footer}</footer>}
      </div>
    </dialog>
  );
}

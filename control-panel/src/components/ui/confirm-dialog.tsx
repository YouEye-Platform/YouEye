"use client";

import { useEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";

/**
 * ConfirmDialog — minimal dependency-free confirm modal (CP has no Dialog
 * primitive). Overlay + centered panel, Cancel / Confirm, optional checkbox
 * children. Used for guarded actions like system-app updates. The keyboard stays inside it and Escape is Cancel; it
 * opens on Cancel and gives the focus back where it was.
 */
interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description?: string;
  /** Both labels default to the common Confirm and Cancel, in the box's language. */
  confirmLabel?: string;
  cancelLabel?: string;
  confirmDisabled?: boolean;
  destructive?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  children?: ReactNode;
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel,
  confirmDisabled,
  destructive = false,
  onConfirm,
  onCancel,
  children,
}: ConfirmDialogProps) {
  const t = useTranslations("common");
  const panel = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const before = document.activeElement;
    // A dialog that asks for something first (a name, a tick) focuses that itself.
    if (!panel.current?.contains(before)) cancel.current?.focus();
    return () => { if (before instanceof HTMLElement && before.isConnected) before.focus({ preventScroll: true }); };
  }, [open]);
  if (!open) return null;

  const keys = (event: KeyboardEvent) => {
    if (event.key === "Escape" && !event.defaultPrevented) {
      event.stopPropagation();
      onCancel();
    }
    if (event.key !== "Tab") return;
    const stops = [...panel.current?.querySelectorAll<HTMLElement>('a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]') ?? []]
      .filter((element) => element.getClientRects().length > 0);
    const [first, last] = [stops[0], stops[stops.length - 1]];
    if (!first || (event.shiftKey ? document.activeElement !== first : document.activeElement !== last)) return;
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  };
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/50" onClick={onCancel} aria-hidden />
      <div
        ref={panel}
        onKeyDown={keys}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="relative z-10 w-full max-w-md rounded-xl border bg-card p-5 shadow-lg"
      >
        <h2 className="text-[15px] font-semibold">{title}</h2>
        {description && <p className="mt-1.5 text-[13px] leading-relaxed text-muted-foreground">{description}</p>}
        {children && <div className="mt-4 space-y-2.5">{children}</div>}
        <div className="mt-5 flex justify-end gap-2">
          <Button ref={cancel} variant="ghost" size="sm" onClick={onCancel}>
            {cancelLabel ?? t("cancel")}
          </Button>
          <Button variant={destructive ? "destructive" : "default"} size="sm" disabled={confirmDisabled} onClick={onConfirm}>
            {confirmLabel ?? t("confirm")}
          </Button>
        </div>
      </div>
    </div>
  );
}

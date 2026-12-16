"use client";

/**
 * The app list in a full-height sheet on a phone, as on the dashboard: the dashboard's own list
 * (`/embed/drawer?surface=sheet`) in one frame. The bar's Search and All apps and the Apps tile in
 * YouEye's sheet all open this one sheet; Search opens it with the cursor in the list's search
 * (`&focus=search`). Opening an app or a place from the list closes it (`youeye:close`).
 */

import { useEffect, useRef } from "react";
import { useTranslations } from "next-intl";
import { BottomSheet } from "./bottom-sheet";

const SANDBOX = "allow-scripts allow-same-origin allow-forms allow-popups allow-top-navigation-by-user-activation";

export type AppsSheetKind = "browse" | "search";

/** The list's address in the dashboard; empty when the dashboard is not known. */
export function appsSheetSrc(uiBaseUrl: string, opts: { mode: "light" | "dark"; isAdmin: boolean; search: boolean }) {
  const base = uiBaseUrl.replace(/\/$/, "");
  if (!base) return "";
  const params = new URLSearchParams({ surface: "sheet", mode: opts.mode });
  if (opts.isAdmin) params.set("admin", "true");
  if (opts.search) params.set("focus", "search");
  return `${base}/embed/drawer?${params.toString()}`;
}

export function AppsSheet({
  open,
  onClose,
  uiBaseUrl,
  uiBaseOrigin,
  mode,
  isAdmin,
}: {
  /** Closed, or open to browse or to search. */
  open: AppsSheetKind | null;
  onClose: () => void;
  uiBaseUrl: string;
  uiBaseOrigin: string;
  mode: "light" | "dark";
  isAdmin: boolean;
}) {
  const t = useTranslations("shell");
  const frame = useRef<HTMLIFrameElement | null>(null);

  // Only the list's own frame: the header's drawer on the same page sends the same messages.
  useEffect(() => {
    if (!open || !uiBaseOrigin) return;
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== uiBaseOrigin || !frame.current || event.source !== frame.current.contentWindow) return;
      if (event.data?.type === "youeye:close") onClose();
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [open, onClose, uiBaseOrigin]);

  const src = appsSheetSrc(uiBaseUrl, { mode, isAdmin, search: open === "search" });

  return (
    <BottomSheet open={open !== null} onClose={onClose} title={t("apps")} closeLabel={t("close")} tall flush>
      {src ? (
        <iframe
          ref={frame}
          key={src}
          title={t("appList")}
          src={src}
          className="min-h-0 w-full flex-1 rounded-b-[28px] border-0 bg-background"
          style={{ colorScheme: mode }}
          sandbox={SANDBOX}
          allow="clipboard-read; clipboard-write"
        />
      ) : (
        <p className="px-4 py-6 text-[15px] text-muted-foreground">{t("appListUnavailable")}</p>
      )}
    </BottomSheet>
  );
}

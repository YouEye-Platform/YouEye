"use client";
import { useTranslations as useInterfaceTranslations } from "next-intl";


import { type ReactNode, useEffect } from "react";

export function postOverlayClose() {
  if (typeof window !== "undefined" && window.parent !== window) {
    window.parent.postMessage({ type: "youeye:close" }, "*");
  }
}

export function postOpenLauncher() {
  if (typeof window !== "undefined" && window.parent !== window) {
    window.parent.postMessage({ type: "youeye:overlay-command", command: "open-launcher" }, "*");
  }
}

/**
 * Ctrl+K / Cmd+K pressed inside an overlay (the keys reach the iframe, not its host): asks the host to open the
 * drawer with the cursor in its search. The drawer itself just focuses its search.
 */
export function postOpenDrawerSearch() {
  if (typeof window !== "undefined" && window.parent !== window) {
    window.parent.postMessage({ type: "youeye:overlay-command", command: "open-drawer", focus: "search" }, "*");
  }
}

/** Ctrl+K on Windows and Linux, Cmd+K on a Mac: open the drawer's search. */
export { isDrawerSearchShortcut } from "../../../../shared/drawer-shortcut";

export function postUnreadCount(count: number) {
  if (typeof window !== "undefined" && window.parent !== window) {
    window.parent.postMessage({ type: "youeye:notifications", unread_count: count }, "*");
  }
}

export function EmbedOverlayShell({
  children,
  panelClassName,
  onClose = postOverlayClose,
}: {
  children: ReactNode;
  panelClassName: string;
  onClose?: () => void;
}) {
  const translateInterface = useInterfaceTranslations("interface");

  useEffect(() => {
    document.documentElement.dataset.youeyeOverlayEmbed = "true";
    document.body.dataset.youeyeOverlayEmbed = "true";
    return () => {
      delete document.documentElement.dataset.youeyeOverlayEmbed;
      delete document.body.dataset.youeyeOverlayEmbed;
    };
  }, []);

  return (
    <div data-youeye-overlay-embed className="fixed inset-0 bg-transparent text-foreground">
      <button
        type="button"
        aria-label={translateInterface("m7fe936c30723")}
        // A click outside the panel closes it; keyboards and screen readers close with Escape or the panel's own button.
        tabIndex={-1}
        aria-hidden="true"
        className="absolute inset-0 block h-full w-full cursor-default bg-transparent"
        onClick={onClose}
      />
      <div
        className={panelClassName}
        onClick={(event) => event.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );
}

/**
 * DrawerAndLauncher.
 *
 * The dashboard header's app affordance. The trigger stays local, but the
 * drawer and launcher surfaces are the same UI-owned /embed/* overlays that
 * Control Panel and native apps host.
 */

"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { useTranslations } from "next-intl";
import { DotsIcon } from "./app-drawer";
import { isDrawerSearchShortcut } from "./embed-overlay-shell";
import {
  getCurrentThemeMode,
  PlatformOverlayFrame,
  type PlatformOverlayKind,
} from "./platform-overlay-frame";

export function DrawerAndLauncher({ isAdmin = false }: { isAdmin?: boolean }) {
  const [overlay, setOverlay] = useState<PlatformOverlayKind | null>(null);
  const [mode, setMode] = useState<"light" | "dark">("light");
  const [prewarm, setPrewarm] = useState(false);
  const [focusSearch, setFocusSearch] = useState(false);
  const t = useTranslations("appDrawer");

  const warmOverlays = useCallback(() => {
    setMode(getCurrentThemeMode());
    setPrewarm(true);
  }, []);

  useEffect(() => {
    setMode(getCurrentThemeMode());
    const idleWindow = window as Window & {
      requestIdleCallback?: (callback: () => void, options?: { timeout?: number }) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    if (idleWindow.requestIdleCallback && idleWindow.cancelIdleCallback) {
      const id = idleWindow.requestIdleCallback(warmOverlays, { timeout: 2000 });
      return () => idleWindow.cancelIdleCallback?.(id);
    }
    const id = window.setTimeout(warmOverlays, 1000);
    return () => window.clearTimeout(id);
  }, [warmOverlays]);

  const openOverlay = useCallback((nextOverlay: PlatformOverlayKind, search = false) => {
    warmOverlays();
    setFocusSearch(search);
    setOverlay(nextOverlay);
  }, [warmOverlays]);

  // Ctrl+K (Cmd+K on a Mac) anywhere on the page opens the drawer with the cursor in its search.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!isDrawerSearchShortcut(event)) return;
      event.preventDefault();
      openOverlay("drawer", true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openOverlay]);

  return (
    <>
      <Button
        variant="ghost"
        size="icon"
        className="h-9 w-9"
        aria-label={t("title")}
        onPointerEnter={warmOverlays}
        onFocus={warmOverlays}
        aria-keyshortcuts="Control+K Meta+K"
        onClick={() => openOverlay("drawer")}
      >
        <DotsIcon className="h-4 w-4" />
      </Button>

      <PlatformOverlayFrame
        kind="drawer"
        active={overlay === "drawer"}
        preload={prewarm}
        mode={mode}
        isAdmin={isAdmin}
        focus={focusSearch ? "search" : undefined}
        onClose={() => setOverlay(null)}
        onOpenLauncher={() => setOverlay("launcher")}
        onOpenDrawerSearch={() => openOverlay("drawer", true)}
      />
      <PlatformOverlayFrame
        kind="launcher"
        active={overlay === "launcher"}
        preload={prewarm}
        mode={mode}
        isAdmin={isAdmin}
        onClose={() => setOverlay(null)}
        onOpenDrawerSearch={() => openOverlay("drawer", true)}
      />
    </>
  );
}

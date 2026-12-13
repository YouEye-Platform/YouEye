/**
 * /embed/drawer.
 *
 * The app drawer served by the dashboard: the person's pins, search with Pin, Edit.
 * Platform hosts mount this as a fullscreen transparent iframe and tell it when it is shown
 * (`youeye:overlay-visibility`); the drawer draws its own panel, sizes it to its content and
 * animates it. A click outside closes it. `?surface=sheet`: the same drawer, full height, for
 * a phone's sheet (the Control Panel's and the native apps'); its All apps opens in the same sheet,
 * with Back to the drawer, so those hosts need nothing of their own for it. `&focus=search` puts the
 * cursor in its search, for the bar's Search.
 */

"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { AppDrawer } from "@/components/layout/app-drawer";
import { Launcher } from "@/components/layout/launcher";
import { EmbedOverlayShell, postOpenLauncher, postOverlayClose } from "@/components/layout/embed-overlay-shell";
import { DRAWER_PANEL_CLASS } from "@/components/layout/drawer/overlay";

function DrawerEmbedInner() {
  const params = useSearchParams();
  const mode = params?.get("mode");
  const isAdmin = params?.get("admin") === "true";
  const surface = params?.get("surface");
  const focusSearch = params?.get("focus") === "search";

  useEffect(() => {
    if (mode === "dark") document.documentElement.classList.add("dark");
    else if (mode === "light") document.documentElement.classList.remove("dark");
  }, [mode]);

  const [allApps, setAllApps] = useState(false);
  // Where the focus goes when the sheet changes between the drawer and All apps: nothing that had it is left.
  const focusNext = useRef<"all-apps" | "drawer-button" | "drawer-search" | null>(null);
  useEffect(() => {
    const target = focusNext.current;
    if (!target) return;
    focusNext.current = null;
    let tries = 0;
    const find = () => document.querySelector<HTMLElement>(
      target === "all-apps" ? "[data-all-apps] h1" : target === "drawer-button" ? "[data-drawer-all-apps]" : "[data-app-drawer] input[type=search]");
    const place = () => {
      const el = find();
      if (el) el.focus({ preventScroll: target !== "all-apps" });
      else if (tries++ < 20) requestAnimationFrame(place); // the drawer reads its apps first
    };
    place();
  }, [allApps]);
  const showAllApps = () => { focusNext.current = "all-apps"; setAllApps(true); };
  const showDrawer = (focus: "drawer-button" | "drawer-search") => { focusNext.current = focus; setAllApps(false); };

  // In a host's sheet the keys go to this frame once its search has the cursor, so Escape closes the
  // sheet from here, as it does from the host's page; an Escape the drawer took (its search, an open
  // folder, editing) or one that ends typing in another script does not. All apps in the sheet takes
  // Escape itself, back to the drawer.
  useEffect(() => {
    if (surface !== "sheet" || allApps) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing) postOverlayClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [surface, allApps]);

  if (surface === "sheet") {
    if (allApps) {
      return (
        <div className="h-dvh w-full bg-background text-foreground">
          <Launcher embedded surface="sheet" onClose={() => showDrawer("drawer-button")} onDrawerSearch={() => showDrawer("drawer-search")} />
        </div>
      );
    }
    return (
      <div className="min-h-full w-full bg-background px-4 text-foreground">
        <AppDrawer embedded layout="sheet" isAdmin={isAdmin} onOpenLauncher={showAllApps} focusSearch={focusSearch} />
      </div>
    );
  }

  return (
    <EmbedOverlayShell panelClassName={DRAWER_PANEL_CLASS}>
      <AppDrawer embedded isAdmin={isAdmin} onOpenLauncher={postOpenLauncher} />
    </EmbedOverlayShell>
  );
}

export default function DrawerEmbedPage() {
  return (
    <Suspense fallback={null}>
      <DrawerEmbedInner />
    </Suspense>
  );
}

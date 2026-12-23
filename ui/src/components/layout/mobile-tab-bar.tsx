"use client";

/**
 * MobileTabBar — the dashboard's floating bar on a phone (≤ 640 px or the installed app).
 *
 * Home's own places, icons only: Home, Search, All apps and Timeline, then YouEye's one button (your
 * picture). Search opens the app drawer as a full-height sheet with its field ready to type in; All apps opens
 * as a floating box over the page (the same `/embed/launcher` the computer shows). Native apps put their own places
 * in the same bar; see each app's header.
 */

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { animate } from "@youeye/motion";
import { watchReturn } from "@/lib/app-launch";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { Clock, Home, LayoutGrid, Search } from "lucide-react";
import { AppDrawer } from "./app-drawer";
import { BottomSheet } from "./bottom-sheet";
import { getCurrentThemeMode, PlatformOverlayFrame } from "./platform-overlay-frame";
import { YouEyeButton } from "./youeye-button";
import { BarTab, FLOATING_BAR_CLASS } from "./tab-parts";

/** The home screen listens for this to enter Edit home (YouEye's sheet offers it). */
export const EDIT_HOME_EVENT = "youeye:edit-home";
/** The home screen says whether it is being edited; the bar steps aside for its own Add and Done. */
export const HOME_EDITING_EVENT = "youeye:home-editing";

export function MobileTabBar({ username, email, isAdmin }: { username: string; email: string; isAdmin: boolean }) {
  const pathname = usePathname() ?? "/";
  const t = useTranslations("shell");
  // The drawer sheet ("drawer", or "search" with its field ready) or the All apps page ("all").
  const [apps, setApps] = useState<null | "drawer" | "search" | "all">(null);
  const [mode, setMode] = useState<"light" | "dark">("light");
  const [homeEditing, setHomeEditing] = useState(false);
  const onHome = pathname === "/";
  // Back from an app opened here (Timeline): the screen fades in. The home plays its own way back.
  useEffect(() => {
    if (onHome) return;
    return watchReturn(() => null);
  }, [onHome]);
  // The bar steps aside while Home is edited and comes back with the push spring.
  const bar = useRef<HTMLElement>(null);
  const wasEditing = useRef(false);
  useLayoutEffect(() => {
    const back = wasEditing.current && !homeEditing;
    wasEditing.current = homeEditing;
    if (back) animate(bar.current, [{ opacity: 0, transform: "translateY(24px)" }, { opacity: 1, transform: "none" }], "push");
  }, [homeEditing]);

  useEffect(() => {
    const onState = (event: Event) => setHomeEditing(Boolean((event as CustomEvent).detail?.editing));
    window.addEventListener(HOME_EDITING_EVENT, onState);
    return () => window.removeEventListener(HOME_EDITING_EVENT, onState);
  }, []);

  const [guiding, setGuiding] = useState(false);
  useEffect(() => {
    const onLayer = (event: Event) => {
      const open = (event as CustomEvent).detail.layer === "apps" && !!bar.current?.offsetWidth;
      setGuiding(open);
      setApps(open ? "drawer" : null);
    };
    window.addEventListener("youeye:walkthrough-layer", onLayer);
    return () => window.removeEventListener("youeye:walkthrough-layer", onLayer);
  }, []);

  const openAllApps = () => {
    setMode(getCurrentThemeMode());
    setApps("all");
  };

  if (onHome && homeEditing) return null;

  return (
    <nav ref={bar} aria-label={t("navLabel")} className={FLOATING_BAR_CLASS}>
      <BarTab href="/" active={onHome && !apps} label={t("home")} Icon={Home} />
      <BarTab walkthrough="search" onClick={() => setApps("search")} expanded={apps === "search"} active={apps === "search"} label={t("search")} Icon={Search} />
      <BarTab walkthrough="all" onClick={openAllApps} expanded={apps === "all"} active={apps === "all"} label={t("allApps")} Icon={LayoutGrid} />
      <BarTab href="/timeline" active={pathname.startsWith("/timeline") && !apps} label={t("timeline")} Icon={Clock} />
      <YouEyeButton
        username={username}
        email={email}
        isAdmin={isAdmin}
        onOpenApps={() => setApps("drawer")}
        onEditHome={onHome ? () => window.dispatchEvent(new CustomEvent(EDIT_HOME_EVENT)) : undefined}
      />

      <BottomSheet dim={!guiding} open={apps === "drawer" || apps === "search"} onClose={() => setApps(null)} title={t("apps")} closeLabel={t("close")} tall>
        <AppDrawer
          embedded
          layout="sheet"
          isAdmin={isAdmin}
          focusSearch={apps === "search"}
          onNavigate={() => setApps(null)}
          onOpenLauncher={openAllApps}
        />
      </BottomSheet>
      <PlatformOverlayFrame
        kind="launcher"
        active={apps === "all"}
        mode={mode}
        isAdmin={isAdmin}
        onClose={() => setApps(null)}
        onOpenDrawerSearch={() => setApps("search")}
      />
    </nav>
  );
}

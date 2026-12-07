"use client";

/**
 * MobileTabBar — the dashboard's floating bar on a phone (≤ 640 px or the installed app).
 *
 * Home's own places, icons only: Home, Search, All apps and Timeline, then YouEye's one button (your
 * picture). Search and All apps open the app list as a full-height sheet (Search with its field ready to
 * type in). Native apps put their own places in the same bar; see each app's header.
 */

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { Clock, Home, LayoutGrid, Search } from "lucide-react";
import { AppDrawer } from "./app-drawer";
import { BottomSheet } from "./bottom-sheet";
import { YouEyeButton } from "./youeye-button";
import { BarTab, FLOATING_BAR_CLASS } from "./tab-parts";

/** The home screen listens for this to enter Edit home (YouEye's sheet offers it). */
export const EDIT_HOME_EVENT = "youeye:edit-home";
/** The home screen says whether it is being edited; the bar steps aside for its own Add and Done. */
export const HOME_EDITING_EVENT = "youeye:home-editing";

export function MobileTabBar({ username, email, isAdmin }: { username: string; email: string; isAdmin: boolean }) {
  const pathname = usePathname() ?? "/";
  const t = useTranslations("shell");
  const [apps, setApps] = useState<null | "browse" | "search">(null);
  const [homeEditing, setHomeEditing] = useState(false);
  const onHome = pathname === "/";

  useEffect(() => {
    const onState = (event: Event) => setHomeEditing(Boolean((event as CustomEvent).detail?.editing));
    window.addEventListener(HOME_EDITING_EVENT, onState);
    return () => window.removeEventListener(HOME_EDITING_EVENT, onState);
  }, []);

  if (onHome && homeEditing) return null;

  return (
    <nav aria-label={t("navLabel")} className={FLOATING_BAR_CLASS}>
      <BarTab href="/" active={onHome && !apps} label={t("home")} Icon={Home} />
      <BarTab onClick={() => setApps("search")} expanded={apps === "search"} active={apps === "search"} label={t("search")} Icon={Search} />
      <BarTab onClick={() => setApps("browse")} expanded={apps === "browse"} active={apps === "browse"} label={t("allApps")} Icon={LayoutGrid} />
      <BarTab href="/timeline" active={pathname.startsWith("/timeline") && !apps} label={t("timeline")} Icon={Clock} />
      <YouEyeButton
        username={username}
        email={email}
        isAdmin={isAdmin}
        onOpenApps={() => setApps("browse")}
        onEditHome={onHome ? () => window.dispatchEvent(new CustomEvent(EDIT_HOME_EVENT)) : undefined}
      />

      <BottomSheet open={apps !== null} onClose={() => setApps(null)} title={t("apps")} closeLabel={t("close")} tall>
        <AppDrawer embedded layout="sheet" isAdmin={isAdmin} focusSearch={apps === "search"} onNavigate={() => setApps(null)} />
      </BottomSheet>
    </nav>
  );
}

"use client";

/**
 * The account menu under your picture at the top right: the shared panel of `@youeye/account` (your
 * email, big picture, "Hi, name", Timeline, Settings, Appearance, Sign out), the same one Settings, the
 * Market and the native apps show. A popover, so Tab reaches every row, Escape and a click outside close
 * it and the focus goes back to the picture.
 */

import { useState, useEffect } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { useLocale } from "next-intl";
import { useTheme } from "next-themes";
import * as PopoverPrimitive from "@radix-ui/react-popover";
import {
  ACCOUNT_PANEL_CLASS,
  ACCOUNT_PANEL_OFFSET,
  AccountLocaleProvider,
  AccountPanel,
  AccountTrigger,
  accountItems,
  type ThemeMode,
} from "@youeye/account";

/** Handle plain clicks on Home locally. Elsewhere the link opens Home in the usual way. */
export function startWalkthrough(event: React.MouseEvent) {
  if (window.location.pathname !== "/" || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
  event.preventDefault();
  window.dispatchEvent(new Event("youeye:walkthrough-start"));
}

interface UserMenuProps {
  username: string;
  email: string;
  isAdmin: boolean;
}

// A short window (or a big zoom): the panel keeps 12 px from the window's bottom and scrolls inside itself, so Sign out
// stays reachable.
const POPOVER_PANEL_CLASS = ACCOUNT_PANEL_CLASS.replace("overflow-hidden", "overflow-x-hidden overflow-y-auto");

/** Saves the mode for the person, so Settings, the Market and the native apps follow it. */
export function saveThemeMode(mode: ThemeMode) {
  fetch("/api/v1/themes/active", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mode }),
  }).catch(() => {});
}

/** Signs out of the dashboard and YouEye ID, then to the sign-in page. */
export async function signOutOfDashboard(router: { push: (href: string) => void }) {
  const response = await fetch("/api/auth/logout", { method: "POST" }).catch(() => null);
  const result = response?.ok ? await response.json().catch(() => null) : null;
  if (result?.logoutUrl) window.location.assign(result.logoutUrl);
  else router.push("/login");
}

/** The picture and name from the profile, kept current when the profile page changes them. */
export function useAccountProfile(username: string) {
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const [displayName, setDisplayName] = useState(username);

  useEffect(() => {
    fetch("/api/v1/user/profile")
      .then((r) => r.json())
      .then((data) => {
        if (data.image) setAvatarUrl(data.image);
        if (data.name) setDisplayName(data.name);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    const onAvatar = (e: Event) => setAvatarUrl((e as CustomEvent).detail?.url || null);
    const onName = (e: Event) => {
      const name = (e as CustomEvent).detail?.name;
      if (name) setDisplayName(name);
    };
    window.addEventListener("avatar-updated", onAvatar);
    window.addEventListener("name-updated", onName);
    return () => {
      window.removeEventListener("avatar-updated", onAvatar);
      window.removeEventListener("name-updated", onName);
    };
  }, []);

  return { avatarUrl, displayName };
}

export function UserMenu({ username, email, isAdmin }: UserMenuProps) {
  const router = useRouter();
  const locale = useLocale();
  const { theme, setTheme } = useTheme();
  const { avatarUrl, displayName } = useAccountProfile(username);
  const [open, setOpen] = useState(false);

  function applyTheme(mode: ThemeMode) {
    setTheme(mode);
    saveThemeMode(mode);
  }

  return (
    <AccountLocaleProvider locale={locale}>
      <PopoverPrimitive.Root open={open} onOpenChange={setOpen}>
        {/* While the menu is open the page behind stays still, as it does under the Apps and
            Notifications panels (their frames cover the page): the animated backgrounds take
            pointer events themselves, so they would otherwise keep following the mouse. In a
            portal, because the header's backdrop blur would hold a fixed cover inside it. */}
        {open && createPortal(<div aria-hidden="true" className="fixed inset-0 z-40" style={{ pointerEvents: "auto" }} />, document.body)}
        <PopoverPrimitive.Trigger asChild>
          <AccountTrigger data-walkthrough="picture" name={displayName} avatarUrl={avatarUrl} />
        </PopoverPrimitive.Trigger>
        <PopoverPrimitive.Portal>
          <PopoverPrimitive.Content
            align="end"
            sideOffset={ACCOUNT_PANEL_OFFSET}
            collisionPadding={{ bottom: 12 }}
            className={`z-50 max-h-[var(--radix-popover-content-available-height)] outline-none data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 ${POPOVER_PANEL_CLASS}`}
          >
            <AccountPanel
              user={{ name: displayName, email, avatarUrl, isAdmin }}
              items={accountItems()}
              themeMode={theme ?? "system"}
              onThemeChange={applyTheme}
              onSignOut={() => void signOutOfDashboard(router)}
              onNavigate={(item, event) => {
                // Timeline is the dashboard's own page; Settings is another app on this address, so its link loads it.
                setOpen(false);
                if (item.key === "walkthrough") return startWalkthrough(event);
                if (item.key !== "timeline" || event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
                event.preventDefault();
                router.push(item.href);
              }}
            />
          </PopoverPrimitive.Content>
        </PopoverPrimitive.Portal>
      </PopoverPrimitive.Root>
    </AccountLocaleProvider>
  );
}

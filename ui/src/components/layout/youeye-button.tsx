"use client";

/**
 * YouEye's one button on a phone: your picture at the end of the floating bar, with a dot when something
 * waits. It stands for the desktop header's Home, Apps, bell and account menu together, and opens
 * YouEye's sheet, the shared one of `@youeye/account`: who you are; Home, Apps, Timeline and Settings;
 * your notifications; Edit home (on the home screen); appearance; sign out.
 */

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useTheme } from "next-themes";
import { AccountLocaleProvider, AccountSheet, accountInitials, accountItems, type ThemeMode } from "@youeye/account";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { NotificationBell } from "./notification-bell";
import { BottomSheet } from "./bottom-sheet";
import { SLOT_CLASS } from "./tab-parts";
import { saveThemeMode, signOutOfDashboard, startWalkthrough, useAccountProfile } from "./user-menu";

interface YouEyeButtonProps {
  username: string;
  email: string;
  isAdmin: boolean;
  /** Opens the app list (the bar keeps it, so its own Apps and Search tabs open the same sheet). */
  onOpenApps: () => void;
  /** On the home screen: Edit home. */
  onEditHome?: () => void;
}

export function YouEyeButton({ username, email, isAdmin, onOpenApps, onEditHome }: YouEyeButtonProps) {
  const router = useRouter();
  const locale = useLocale();
  const shell = useTranslations("shell");
  const { theme, setTheme } = useTheme();
  const [open, setOpen] = useState(false);
  const { avatarUrl, displayName } = useAccountProfile(username);
  const [unreadCount, setUnreadCount] = useState(0);

  useEffect(() => {
    fetch("/api/v1/notifications?limit=1")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (typeof data?.unread_count === "number") setUnreadCount(data.unread_count);
      })
      .catch(() => {});
  }, []);

  const fallback = useMemo(() => accountInitials(displayName), [displayName]);

  function applyTheme(mode: ThemeMode) {
    setTheme(mode);
    saveThemeMode(mode);
  }

  const sheet = (
    <BottomSheet open={open} onClose={() => setOpen(false)} title={shell("you")} closeLabel={shell("close")}>
      <AccountLocaleProvider locale={locale}>
        <AccountSheet
          user={{ name: displayName, email, avatarUrl, isAdmin }}
          items={accountItems({ surface: "sheet", apps: true, notifications: true, editHome: !!onEditHome })}
          themeMode={theme ?? "system"}
          onThemeChange={applyTheme}
          onSignOut={() => void signOutOfDashboard(router)}
          onNavigate={(item, event) => {
            setOpen(false);
            if (item.key === "walkthrough") return startWalkthrough(event);
            // Home and Timeline are the dashboard's own pages; Settings is another app on this address.
            if (item.key === "settings" || event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
            event.preventDefault();
            router.push(item.href);
          }}
          onOpenApps={() => { setOpen(false); onOpenApps(); }}
          onEditHome={onEditHome ? () => { setOpen(false); onEditHome(); } : undefined}
          notificationsBadge={unreadCount > 0 ? (
            <span className="rounded-full bg-primary px-1.5 py-px text-[11px] font-semibold leading-4 text-primary-foreground">{unreadCount > 99 ? "99+" : unreadCount}</span>
          ) : null}
          notifications={<NotificationBell embedded inSheet onUnreadCountChange={setUnreadCount} />}
        />
      </AccountLocaleProvider>
    </BottomSheet>
  );

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        data-walkthrough="you"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={unreadCount > 0 ? shell("youWithUnread", { count: unreadCount }) : shell("you")}
        title={shell("you")}
        className={SLOT_CLASS}
      >
        <span className="relative grid size-12 place-items-center rounded-full">
          <Avatar className="size-[34px] ring-2 ring-background shadow-[0_0_0_3px_var(--border)]">
            {avatarUrl && <AvatarImage src={avatarUrl} alt="" />}
            <AvatarFallback className="bg-[#f9ece6] text-[12px] font-semibold text-[#955039] dark:bg-[#43312a] dark:text-[#efb69e]">{fallback}</AvatarFallback>
          </Avatar>
          {unreadCount > 0 && (
            <span aria-hidden="true" className="absolute right-1.5 top-1.5 size-[11px] rounded-full bg-destructive ring-2 ring-background" />
          )}
        </span>
      </button>
      {sheet}
    </>
  );
}

"use client";

/**
 * YouEye's one button on a phone in Settings and the Market, as on the dashboard: your picture at the end
 * of Home's bar (in the corner for a sign-in without a dashboard), with a dot when something waits. It
 * opens YouEye's sheet, the shared one of `@youeye/account`: who you are; Home, Apps, Timeline and Settings; your notifications (the
 * dashboard's own list); appearance; sign out. Apps asks the header to open the app list (`onOpenApps`),
 * the same sheet as the bar's All apps.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { AccountLocaleProvider, AccountSheet, accountInitials, accountItems } from "@youeye/account";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import type { ThemeMode } from "@/lib/theme";
import { BottomSheet } from "./bottom-sheet";
import { SLOT_CLASS } from "./tab-parts";

interface YouEyeButtonProps {
  displayName: string;
  email: string;
  isAdmin: boolean;
  hasUserContext: boolean;
  avatarUrl?: string | null;
  unreadCount: number;
  uiBaseUrl: string;
  uiBaseOrigin: string;
  themeMode: string;
  /** Light or dark as the page shows it now (for the dashboard's notification list). */
  resolveMode: () => "light" | "dark";
  onThemeChange: (mode: ThemeMode) => void;
  onLogout: () => void;
  /** Opens the app list (the header's one apps sheet). */
  onOpenApps?: () => void;
}

const SANDBOX = "allow-scripts allow-same-origin allow-forms allow-popups allow-top-navigation-by-user-activation";

export function YouEyeButton({
  displayName,
  email,
  isAdmin,
  hasUserContext,
  avatarUrl,
  unreadCount,
  uiBaseUrl,
  uiBaseOrigin,
  themeMode,
  resolveMode,
  onThemeChange,
  onLogout,
  onOpenApps,
}: YouEyeButtonProps) {
  const t = useTranslations("shell");

  const [open, setOpen] = useState(false);
  // The count the list last told, kept only while the server's count it answered is still the one shown.
  const [told, setTold] = useState<{ from: number; count: number } | null>(null);
  const localUnread = told && told.from === unreadCount ? told.count : unreadCount;
  const [mode, setMode] = useState<"light" | "dark">("light");
  // The list's height, as the dashboard's frame tells it (it grows with the notifications it shows).
  const [listHeight, setListHeight] = useState<number | null>(null);
  const listFrame = useRef<HTMLIFrameElement | null>(null);

  useEffect(() => {
    if (!uiBaseOrigin) return;
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== uiBaseOrigin) return;
      // Only the sheet's own list: the header's frames on the same page send the same messages.
      if (!listFrame.current || event.source !== listFrame.current.contentWindow) return;
      if (event.data?.type === "youeye:notifications" && typeof event.data.unread_count === "number") {
        setTold({ from: unreadCount, count: event.data.unread_count });
      }
      if (event.data?.type === "youeye:resize" && typeof event.data.height === "number" && Number.isFinite(event.data.height)) {
        setListHeight(Math.max(0, Math.ceil(event.data.height)));
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [uiBaseOrigin, unreadCount]);

  const locale = useLocale();
  const fallback = useMemo(() => accountInitials(displayName), [displayName]);
  const base = uiBaseUrl.replace(/\/$/, "");
  const notificationsSrc = base
    ? `${base}/embed/notifications?${new URLSearchParams({ mode, surface: "sheet" }).toString()}`
    : "";

  return (
    <>
      <button
        type="button"
        onClick={() => {
          setMode(resolveMode());
          setOpen(true);
        }}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={localUnread > 0 ? t("youWithUnread", { count: localUnread }) : t("you")}
        title={t("you")}
        className={SLOT_CLASS}
      >
        <span className="relative grid size-12 place-items-center rounded-full">
          <Avatar className="size-[34px] ring-2 ring-background shadow-[0_0_0_3px_var(--border)]">
            {avatarUrl && <AvatarImage src={avatarUrl} alt="" />}
            <AvatarFallback className="bg-[#f9ece6] text-[12px] font-semibold text-[#955039] dark:bg-[#43312a] dark:text-[#efb69e]">{fallback}</AvatarFallback>
          </Avatar>
          {localUnread > 0 && (
            <span aria-hidden="true" className="absolute right-1.5 top-1.5 size-[11px] rounded-full bg-destructive ring-2 ring-background" />
          )}
        </span>
      </button>

      <BottomSheet open={open} onClose={() => setOpen(false)} title={t("you")} closeLabel={t("close")}>
        <AccountLocaleProvider locale={locale}>
          <AccountSheet
            user={{ name: displayName, email, avatarUrl, isAdmin }}
            items={accountItems({
              surface: "sheet",
              hasUserContext,
              baseUrl: base,
              apps: !!onOpenApps,
              notifications: !!notificationsSrc,
            })}
            themeMode={themeMode}
            onThemeChange={(next) => {
              onThemeChange(next);
              // The notification list follows the page's light or dark.
              setMode(resolveMode());
            }}
            onSignOut={onLogout}
            onOpenApps={() => { setOpen(false); onOpenApps?.(); }}
            notificationsBadge={localUnread > 0 ? (
              <span className="rounded-full bg-primary px-1.5 py-px text-[11px] font-semibold leading-4 text-primary-foreground">{localUnread > 99 ? "99+" : localUnread}</span>
            ) : null}
            notifications={notificationsSrc ? (
              <iframe
                ref={listFrame}
                title={t("notifications")}
                src={notificationsSrc}
                className="block w-full border-0 bg-transparent"
                style={{ colorScheme: mode, height: listHeight ?? 340 }}
                sandbox={SANDBOX}
                allow="clipboard-read; clipboard-write"
              />
            ) : null}
          />
        </AccountLocaleProvider>
      </BottomSheet>

    </>
  );
}

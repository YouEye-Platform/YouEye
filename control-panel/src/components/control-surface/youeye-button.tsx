"use client";

/**
 * YouEye's one button on a phone in Settings and the Market, as on the dashboard: your picture in the
 * corner, with a dot when something waits. It stands for the desktop header's Home, Apps, bell and
 * account menu together, and opens YouEye's sheet: who you are; Home, Apps, Timeline and Settings; your
 * notifications (the dashboard's own list); appearance; sign out. Apps opens the dashboard's app list
 * (`/embed/drawer?surface=sheet`) in a full-height sheet.
 */

import { useEffect, useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import { Bell, Clock, Home, LayoutGrid, LogOut, Monitor, Moon, Settings, Shield, Sun } from "lucide-react";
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
}

const SANDBOX = "allow-scripts allow-same-origin allow-forms allow-popups allow-top-navigation-by-user-activation";

function initials(name: string) {
  return (
    name
      .split(/\s+/)
      .filter(Boolean)
      .map((part) => part[0])
      .join("")
      .toUpperCase()
      .slice(0, 2) || "YE"
  );
}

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
}: YouEyeButtonProps) {
  const t = useTranslations("shell");

  const [open, setOpen] = useState(false);
  const [appsOpen, setAppsOpen] = useState(false);
  const [localUnread, setLocalUnread] = useState(unreadCount);
  const [mode, setMode] = useState<"light" | "dark">("light");

  useEffect(() => setLocalUnread(unreadCount), [unreadCount]);

  useEffect(() => {
    if (!uiBaseOrigin) return;
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== uiBaseOrigin) return;
      if (event.data?.type === "youeye:notifications" && typeof event.data.unread_count === "number") {
        setLocalUnread(event.data.unread_count);
      }
      if (event.data?.type === "youeye:close") setAppsOpen(false);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [uiBaseOrigin]);

  const fallback = useMemo(() => initials(displayName), [displayName]);
  const base = uiBaseUrl.replace(/\/$/, "");
  const notificationsSrc = base
    ? `${base}/embed/notifications?${new URLSearchParams({ mode, surface: "sheet" }).toString()}`
    : "";
  const drawerSrc = base
    ? `${base}/embed/drawer?${new URLSearchParams({ surface: "sheet", mode, ...(isAdmin ? { admin: "true" } : {}) }).toString()}`
    : "";
  const settingsHref = hasUserContext ? "/settings" : "/settings/system";
  const quick: { key: string; href?: string; label: string; Icon: typeof Sun }[] = [
    { key: "home", href: base ? `${base}/` : "/", label: t("home"), Icon: Home },
    ...(hasUserContext ? [{ key: "apps", label: t("apps"), Icon: LayoutGrid }] : []),
    { key: "timeline", href: base ? `${base}/timeline` : "/timeline", label: t("timeline"), Icon: Clock },
    { key: "settings", href: settingsHref, label: t("settings"), Icon: Settings },
  ];
  const tile = "flex min-h-[68px] flex-col items-center justify-center gap-1.5 rounded-2xl bg-muted/70 px-1 text-[13px] font-medium transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring";

  const themeModes: { mode: ThemeMode; Icon: typeof Sun; label: string }[] = [
    { mode: "light", Icon: Sun, label: t("themeLight") },
    { mode: "dark", Icon: Moon, label: t("themeDark") },
    { mode: "system", Icon: Monitor, label: t("themeSystem") },
  ];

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
        <div className="flex items-center gap-3 rounded-lg border border-border bg-card px-3.5 py-3">
          <Avatar className="size-11">
            {avatarUrl && <AvatarImage src={avatarUrl} alt="" />}
            <AvatarFallback className="text-sm">{fallback}</AvatarFallback>
          </Avatar>
          <div className="min-w-0 flex-1">
            <p className="flex items-center gap-1.5 truncate text-[15px] font-semibold leading-snug">
              <span className="truncate">{displayName}</span>
              {isAdmin && <Shield className="size-3.5 shrink-0 text-primary" aria-label={t("admin")} />}
            </p>
            <p className="truncate text-[13px] text-muted-foreground">{email}</p>
          </div>
        </div>

        <nav aria-label={t("navLabel")} className={`mt-3 grid gap-2 ${quick.length === 4 ? "grid-cols-4" : "grid-cols-3"}`}>
          {quick.map(({ key, href, label, Icon }) => {
            const inner = (<><Icon className="size-[22px]" /><span className="max-w-full truncate">{label}</span></>);
            return href ? (
              <a key={key} href={href} className={tile}>{inner}</a>
            ) : (
              <button key={key} type="button" onClick={() => { setOpen(false); setAppsOpen(true); }} aria-haspopup="dialog" className={tile}>{inner}</button>
            );
          })}
        </nav>

        {hasUserContext && notificationsSrc && (
          <section aria-labelledby="ye-sheet-notifications" className="mt-4">
            <h3 id="ye-sheet-notifications" className="mb-1.5 flex items-center gap-2 px-1 text-[13px] font-semibold text-muted-foreground">
              <Bell className="size-4" />
              {t("notifications")}
              {localUnread > 0 && (
                <span className="rounded-full bg-primary px-1.5 py-px text-[11px] font-semibold leading-4 text-primary-foreground">{localUnread > 99 ? "99+" : localUnread}</span>
              )}
            </h3>
            <div className="overflow-hidden rounded-lg border border-border bg-card">
              <iframe
                title={t("notifications")}
                src={notificationsSrc}
                className="block h-[340px] w-full border-0 bg-transparent"
                style={{ colorScheme: mode }}
                sandbox={SANDBOX}
                allow="clipboard-read; clipboard-write"
              />
            </div>
          </section>
        )}

        {hasUserContext && <div className="mt-4 overflow-hidden rounded-lg border border-border bg-card">
          {hasUserContext && (
            <div className="px-3.5 py-3">
              <p id="ye-sheet-theme" className="mb-2 text-[13px] font-semibold text-muted-foreground">{t("theme")}</p>
              <div role="radiogroup" aria-labelledby="ye-sheet-theme" className="grid grid-cols-3 gap-1 rounded-lg bg-muted p-1">
                {themeModes.map(({ mode, Icon, label }) => {
                  const checked = themeMode === mode;
                  return (
                    <button
                      key={mode}
                      type="button"
                      role="radio"
                      aria-checked={checked}
                      onClick={() => {
                        onThemeChange(mode);
                        // The notification list follows the page's light or dark.
                        setMode(resolveMode());
                      }}
                      className={`flex h-11 items-center justify-center gap-1.5 rounded-md text-[13px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring ${
                        checked ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      <Icon className="size-4" />
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>}

        <button
          type="button"
          onClick={onLogout}
          className="mt-4 flex min-h-12 w-full items-center justify-center gap-2 rounded-lg border border-border text-[15px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
        >
          <LogOut className="size-[18px]" />
          {t("signOut")}
        </button>
      </BottomSheet>

      <BottomSheet open={appsOpen} onClose={() => setAppsOpen(false)} title={t("apps")} closeLabel={t("close")} tall flush>
        {drawerSrc ? (
          <iframe
            title={t("appList")}
            src={drawerSrc}
            className="min-h-0 w-full flex-1 rounded-b-[28px] border-0 bg-background"
            style={{ colorScheme: mode }}
            sandbox={SANDBOX}
            allow="clipboard-read; clipboard-write"
          />
        ) : (
          <p className="px-4 py-6 text-[15px] text-muted-foreground">{t("appListUnavailable")}</p>
        )}
      </BottomSheet>
    </>
  );
}

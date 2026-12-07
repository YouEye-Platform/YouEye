"use client";

/**
 * YouEye's one button on a phone: your picture at the end of the floating bar, with a dot when something
 * waits. It stands for the desktop header's Home, Apps, bell and account menu together, and opens
 * YouEye's sheet: who you are; Home, Apps, Timeline and Settings; your notifications; Edit home (on the
 * home screen); appearance; sign out.
 */

import { useTranslations as useInterfaceTranslations } from "next-intl";
import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useTheme } from "next-themes";
import { useTranslations } from "next-intl";
import Link from "next/link";
import {
  Bell,
  ChevronRight,
  Clock,
  Home,
  LayoutGrid,
  LogOut,
  Monitor,
  Moon,
  Paintbrush,
  Settings,
  Shield,
  Sun,
} from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { NotificationBell } from "./notification-bell";
import { BottomSheet } from "./bottom-sheet";
import { SLOT_CLASS } from "./tab-parts";

interface YouEyeButtonProps {
  username: string;
  email: string;
  isAdmin: boolean;
  /** Opens the app list (the bar keeps it, so its own Apps and Search tabs open the same sheet). */
  onOpenApps: () => void;
  /** On the home screen: Edit home. */
  onEditHome?: () => void;
}

type ThemeMode = "light" | "dark" | "system";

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

export function YouEyeButton({ username, email, isAdmin, onOpenApps, onEditHome }: YouEyeButtonProps) {
  const translateInterface = useInterfaceTranslations("interface");

  const router = useRouter();
  const t = useTranslations("nav");
  const shell = useTranslations("shell");
  const { theme, setTheme } = useTheme();
  const [open, setOpen] = useState(false);
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const [displayName, setDisplayName] = useState(username);
  const [unreadCount, setUnreadCount] = useState(0);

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
    fetch("/api/v1/notifications?limit=1")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (typeof data?.unread_count === "number") setUnreadCount(data.unread_count);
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

  const fallback = useMemo(() => initials(displayName), [displayName]);

  function applyTheme(mode: ThemeMode) {
    setTheme(mode);
    fetch("/api/v1/themes/active", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode }),
    }).catch(() => {});
  }

  async function handleLogout() {
    const response = await fetch("/api/auth/logout", { method: "POST" }).catch(() => null);
    const result = response?.ok ? await response.json() : null;
    if (result?.logoutUrl) window.location.assign(result.logoutUrl);
    else router.push("/login");
  }

  const THEMES: { mode: ThemeMode; Icon: typeof Sun; label: string }[] = [
    { mode: "light", Icon: Sun, label: t("themeLight") },
    { mode: "dark", Icon: Moon, label: t("themeDark") },
    { mode: "system", Icon: Monitor, label: t("themeSystem") },
  ];

  const sheet = (
    <BottomSheet open={open} onClose={() => setOpen(false)} title={shell("you")} closeLabel={shell("close")}>
      <div className="flex items-center gap-3 rounded-lg border border-border bg-card px-3.5 py-3">
        <Avatar className="size-11">
          {avatarUrl && <AvatarImage src={avatarUrl} alt="" />}
          <AvatarFallback className="text-sm">{fallback}</AvatarFallback>
        </Avatar>
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-1.5 truncate text-[15px] font-semibold leading-snug">
            <span className="truncate">{displayName}</span>
            {isAdmin && <Shield className="size-3.5 shrink-0 text-primary" aria-label={shell("admin")} />}
          </p>
          <p className="truncate text-[13px] text-muted-foreground">{email}</p>
        </div>
      </div>

      <nav aria-label={shell("navLabel")} className="mt-3 grid grid-cols-4 gap-2">
        {[
          { key: "home", href: "/", label: shell("home"), Icon: Home },
          { key: "apps", label: shell("apps"), Icon: LayoutGrid },
          { key: "timeline", href: "/timeline", label: shell("timeline"), Icon: Clock },
          { key: "settings", href: "/settings", label: shell("settings"), Icon: Settings },
        ].map(({ key, href, label, Icon }) => {
          const look = "flex min-h-[68px] flex-col items-center justify-center gap-1.5 rounded-2xl bg-muted/70 px-1 text-[13px] font-medium transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring";
          const inner = (<><Icon className="size-[22px]" /><span className="max-w-full truncate">{label}</span></>);
          return href ? (
            <Link key={key} href={href} onClick={() => setOpen(false)} className={look}>{inner}</Link>
          ) : (
            <button key={key} type="button" onClick={() => { setOpen(false); onOpenApps(); }} className={look}>{inner}</button>
          );
        })}
      </nav>

      <section aria-labelledby="ye-sheet-notifications" className="mt-4">
        <h3 id="ye-sheet-notifications" className="mb-1.5 flex items-center gap-2 px-1 text-[13px] font-semibold text-muted-foreground">
          <Bell className="size-4" />
          {translateInterface("m788011833a5a")}
          {unreadCount > 0 && (
            <span className="rounded-full bg-primary px-1.5 py-px text-[11px] font-semibold leading-4 text-primary-foreground">{unreadCount > 99 ? "99+" : unreadCount}</span>
          )}
        </h3>
        <div className="overflow-hidden rounded-lg border border-border bg-card">
          <NotificationBell embedded inSheet onUnreadCountChange={setUnreadCount} />
        </div>
      </section>

      <div className="mt-4 overflow-hidden rounded-lg border border-border bg-card">
        {onEditHome && (
          <button
            type="button"
            onClick={() => { setOpen(false); onEditHome(); }}
            className="flex min-h-12 w-full items-center gap-3 px-3.5 text-left text-[15px] transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring"
          >
            <Paintbrush className="size-[18px] text-muted-foreground" />
            <span className="flex-1">
              {shell("editHome")}
              <span className="block text-[13px] text-muted-foreground">{shell("editHomeHint")}</span>
            </span>
            <ChevronRight className="size-4 text-muted-foreground" />
          </button>
        )}
        <div className={`px-3.5 py-3 ${onEditHome ? "border-t border-border" : ""}`}>
          <p id="ye-sheet-theme" className="mb-2 text-[13px] font-semibold text-muted-foreground">{translateInterface("mefb52e7172b7")}</p>
          <div role="radiogroup" aria-labelledby="ye-sheet-theme" className="grid grid-cols-3 gap-1 rounded-lg bg-muted p-1">
            {THEMES.map(({ mode, Icon, label }) => {
              const active = (theme ?? "system") === mode;
              return (
                <button
                  key={mode}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => applyTheme(mode)}
                  className={`flex h-10 items-center justify-center gap-1.5 rounded-md text-[13px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring ${
                    active ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <Icon className="size-4" />
                  {label}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <button
        type="button"
        onClick={handleLogout}
        className="mt-4 flex min-h-12 w-full items-center justify-center gap-2 rounded-lg border border-border text-[15px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
      >
        <LogOut className="size-[18px]" />
        {t("signOut")}
      </button>
    </BottomSheet>
  );

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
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

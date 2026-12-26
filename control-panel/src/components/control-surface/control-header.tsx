"use client";




import { useLocale, useTranslations as useInterfaceTranslations, useTranslations } from "next-intl";
import Link from "next/link";
import { createPortal } from "react-dom";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type MutableRefObject } from "react";
import { Bell, Clock, Home, LayoutGrid, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ControlAccountMenu } from "@/components/control-surface/account-menu";
import { SiteName } from "@/components/control-surface/site-name";
import { YouEyeButton } from "@/components/control-surface/youeye-button";
import { BarTab, CORNER_BUTTON_CLASS, FLOATING_BAR_CLASS } from "@/components/control-surface/tab-parts";
import { AppsSheet, type AppsSheetKind } from "@/components/control-surface/apps-sheet";
import { applyThemeMode, THEME_MODE_EVENT, type ThemeMode } from "@/lib/theme";
import type { HeaderBranding } from "@/lib/ui/header-title";
import { headerTitle } from "@youeye/branding/page-title";
import { subscribeAppearanceChanges } from "@youeye/branding/appearance-events";
import { isDrawerSearchShortcut } from "../../../../shared/drawer-shortcut";

interface ControlHeaderProps {
  username: string;
  isAdmin: boolean;
  hasUserContext?: boolean;
  /** What the page is, shown on a box nobody named; Settings when not given. */
  page?: string;
  /** The title as the page was made (`headerBranding`), until the header's config has come; null when it wasn't there in time. */
  initial?: HeaderBranding | null;
}

interface HeaderConfig {
  branding?: Partial<HeaderBranding>;
  user?: {
    name?: string | null;
    username?: string | null;
    email?: string | null;
    is_admin?: boolean;
    avatar_url?: string | null;
  };
  notifications?: {
    unread_count?: number;
  };
  theme?: {
    mode?: string;
  };
  ui_base_url?: string | null;
}

const EMBED_SANDBOX = "allow-scripts allow-same-origin allow-forms allow-popups allow-top-navigation-by-user-activation";
type PlatformOverlayKind = "drawer" | "launcher" | "notifications";

/**
 * Where the phone's bar and YouEye's button stand in for the header's buttons (the stylesheet hides them there): a
 * narrow window or the installed app. The header's overlay frames load only where its buttons show.
 */
export const PHONE_SHELL_MEDIA = "(max-width: 640px), (display-mode: standalone)";

function subscribePhoneShell(onChange: () => void) {
  const query = window.matchMedia(PHONE_SHELL_MEDIA);
  query.addEventListener?.("change", onChange);
  return () => query.removeEventListener?.("change", onChange);
}

/** Whether the header's buttons show: false on a phone's width, in the installed app, and on the server. */
function useHeaderShown(): boolean {
  return useSyncExternalStore(subscribePhoneShell, () => !window.matchMedia(PHONE_SHELL_MEDIA).matches, () => false);
}

function bridgeApi(path: string) {
  const prefix = typeof window !== "undefined" && window.location.pathname.startsWith("/market")
    ? "/market/api/ui-settings"
    : "/settings/api/ui-settings";
  return `${prefix}/${path.replace(/^\/+/, "")}`;
}

function DotsIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className}>
      {[4, 12, 20].map((cy) =>
        [4, 12, 20].map((cx) => (
          <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r="2" />
        ))
      )}
    </svg>
  );
}

function PlatformOverlayFrame({
  kind,
  frameRef,
  active,
  preload,
  uiBaseUrl,
  uiBaseOrigin,
  mode,
  isAdmin,
  focus,
}: {
  kind: PlatformOverlayKind;
  /** The frame, for the header to tell its messages from other frames'. */
  frameRef: MutableRefObject<HTMLIFrameElement | null>;
  active: boolean;
  preload: boolean;
  uiBaseUrl: string;
  uiBaseOrigin: string;
  mode: "light" | "dark";
  isAdmin: boolean;
  /** Opened with Ctrl+K / Cmd+K: the drawer puts the cursor in its search. */
  focus?: "search";
}) {
  const translateInterface = useInterfaceTranslations("interface");

  const iframeRef = frameRef;
  const [mounted, setMounted] = useState(active || preload);
  const [loaded, setLoaded] = useState(false);
  const src = useMemo(() => {
    if (!uiBaseUrl) return null;
    const params = new URLSearchParams({ mode });
    if (kind === "drawer" && isAdmin) params.set("admin", "true");
    return `${uiBaseUrl}/embed/${kind}?${params.toString()}`;
  }, [isAdmin, kind, mode, uiBaseUrl]);
  const targetOrigin = uiBaseOrigin || "*";

  useEffect(() => {
    if (active || preload) setMounted(true);
  }, [active, preload]);

  useEffect(() => {
    setLoaded(false);
  }, [src]);

  const postVisibility = useCallback(() => {
    if (!src) return;
    iframeRef.current?.contentWindow?.postMessage(
      { type: "youeye:overlay-visibility", kind, open: active, ...(active && focus ? { focus } : {}) },
      targetOrigin
    );
  }, [active, focus, iframeRef, kind, src, targetOrigin]);

  useEffect(() => {
    if (!mounted || !loaded) return;
    postVisibility();
  }, [loaded, mounted, postVisibility]);

  if (!mounted || !src || typeof document === "undefined") return null;

  return createPortal(
    <iframe
      ref={iframeRef}
      src={src}
      className={`fixed inset-0 z-[60] h-screen w-screen border-0 bg-transparent transition-opacity duration-100 ${
        active && loaded ? "pointer-events-auto" : "pointer-events-none"
      }`}
      style={{ colorScheme: mode, opacity: active && loaded ? 1 : 0 }}
      title={translateInterface("m17755da34536", { value0: kind === "drawer" ? translateInterface("m6880ed028305") : kind === "launcher" ? translateInterface("mf290ead4af85") : translateInterface("m788011833a5a") })}
      sandbox={EMBED_SANDBOX}
      allow="clipboard-read; clipboard-write"
      onLoad={() => {
        setLoaded(true);
        window.setTimeout(postVisibility, 0);
      }}
    />,
    document.body
  );
}

/**
 * The header's title: the box's own name, or what the page is on a box nobody named. Until the name is known it is an
 * empty space as high as a title (the link to Home around it keeps a name for screen readers); when the dashboard
 * can't say it (`unknown`), what the page is.
 */
export function HeaderTitle({ branding, initial, page, unknown = false }: Pick<HeaderConfig, "branding"> & Pick<ControlHeaderProps, "initial" | "page"> & { unknown?: boolean }) {
  const t = useTranslations("settings");
  const shell = useTranslations("shell");
  if (!branding && !unknown) return <span className="block h-9"><span className="sr-only">{shell("home")}</span></span>;
  const title = headerTitle(branding?.site_name, branding?.site_name_style ?? null, page ?? t("title"));
  return <SiteName name={title.name} style={title.style} drawn={[branding?.site_name_drawn, initial?.site_name_drawn]} onPage />;
}

export function ControlHeader({ username, isAdmin, hasUserContext = true, page, initial = null }: ControlHeaderProps) {
  const translateInterface = useInterfaceTranslations("interface");
  const shell = useTranslations("shell");
  const locale = useLocale();
  const [config, setConfig] = useState<HeaderConfig | null>(null);
  /** The dashboard was asked and did not answer. */
  const [unanswered, setUnanswered] = useState(false);
  /** The phone's app list sheet: the bar's Search and All apps, and Apps in YouEye's sheet. */
  const [appsSheet, setAppsSheet] = useState<AppsSheetKind | null>(null);
  const [appsSheetMode, setAppsSheetMode] = useState<"light" | "dark">("light");
  const [platformOverlay, setPlatformOverlay] = useState<PlatformOverlayKind | null>(null);
  const [prewarmOverlays, setPrewarmOverlays] = useState(false);
  const headerShown = useHeaderShown();
  const drawerFrame = useRef<HTMLIFrameElement | null>(null);
  const launcherFrame = useRef<HTMLIFrameElement | null>(null);
  const notificationsFrame = useRef<HTMLIFrameElement | null>(null);
  const [embedMode, setEmbedMode] = useState<"light" | "dark">("light");
  const [systemPref, setSystemPref] = useState<"light" | "dark">("light");
  const saveThemeTimeout = useRef<NodeJS.Timeout | null>(null);
  const configRequest = useRef(0);

  const loadConfig = useCallback(async () => {
    const request = ++configRequest.current;
    if (!hasUserContext) {
      const res = await fetch("/api/setup/config", { cache: "no-store" });
      const data = res.ok ? await res.json() : {};
      if (request !== configRequest.current) return;
      setConfig({
        branding: {
          site_name: data.site_name || "",
          site_name_style: null,
          logo_url: null,
        },
        user: {
          name: username,
          username,
          email: username,
          is_admin: isAdmin,
          avatar_url: null,
        },
        notifications: { unread_count: 0 },
        theme: { mode: "system" },
        ui_base_url: null,
      });
      return;
    }

    const res = await fetch(bridgeApi("header/config"), { cache: "no-store" });
    if (!res.ok) throw new Error(`header/config: ${res.status}`);
    const data = await res.json();
    if (request === configRequest.current) setConfig(data);
  }, [hasUserContext, isAdmin, username]);

  useEffect(() => {
    const refresh = () => { void loadConfig().catch(() => setUnanswered(true)); };
    refresh();
    const unsubscribe = subscribeAppearanceChanges(refresh);
    return () => { unsubscribe(); configRequest.current++; };
  }, [loadConfig]);

  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    setSystemPref(mq.matches ? "dark" : "light");
    const handler = (event: MediaQueryListEvent) => setSystemPref(event.matches ? "dark" : "light");
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, []);

  const uiBaseUrl = config?.ui_base_url?.replace(/\/$/, "") ?? "";
  const uiBaseOrigin = (() => {
    if (!uiBaseUrl) return "";
    try {
      return new URL(uiBaseUrl).origin;
    } catch {
      return uiBaseUrl;
    }
  })();

  const resolveEmbedMode = useCallback((): "light" | "dark" => (
    document.documentElement.classList.contains("dark") ? "dark" : "light"
  ), []);

  // Only while the header's buttons show: on a phone the frames would load for nothing.
  const warmPlatformOverlays = useCallback(() => {
    if (!uiBaseUrl || !headerShown) return;
    setEmbedMode(resolveEmbedMode());
    setPrewarmOverlays(true);
  }, [headerShown, resolveEmbedMode, uiBaseUrl]);

  const [drawerSearch, setDrawerSearch] = useState(false);
  const openPlatformOverlay = useCallback((kind: PlatformOverlayKind, search = false) => {
    warmPlatformOverlays();
    setDrawerSearch(search);
    setPlatformOverlay(kind);
  }, [warmPlatformOverlays]);

  // Ctrl+K (Cmd+K on a Mac) opens the drawer with the cursor in its search, as on the dashboard.
  useEffect(() => {
    if (!hasUserContext || !uiBaseUrl) return;
    function onKeyDown(event: KeyboardEvent) {
      if (!isDrawerSearchShortcut(event)) return;
      event.preventDefault();
      setEmbedMode(resolveEmbedMode());
      openPlatformOverlay("drawer", true);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hasUserContext, openPlatformOverlay, resolveEmbedMode, uiBaseUrl]);

  useEffect(() => {
    if (!hasUserContext || !uiBaseUrl || !headerShown) return;
    const idleWindow = window as Window & {
      requestIdleCallback?: (callback: () => void, options?: { timeout?: number }) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    if (idleWindow.requestIdleCallback) {
      const handle = idleWindow.requestIdleCallback(warmPlatformOverlays, { timeout: 1200 });
      return () => idleWindow.cancelIdleCallback?.(handle);
    }
    const handle = window.setTimeout(warmPlatformOverlays, 600);
    return () => window.clearTimeout(handle);
  }, [hasUserContext, headerShown, uiBaseUrl, warmPlatformOverlays]);

  useEffect(() => {
    if (!platformOverlay) return;
    warmPlatformOverlays();
  }, [platformOverlay, warmPlatformOverlays]);

  // On a phone the header's notifications frame is not loaded, so nothing tells the YouEye button's dot that the
  // count changed: it asks for the count itself, every 30 s while the page is seen (as the frame did) and on return.
  useEffect(() => {
    if (!hasUserContext || !uiBaseUrl || headerShown) return;
    let stopped = false;
    const refresh = async () => {
      if (document.visibilityState !== "visible") return;
      try {
        const response = await fetch(bridgeApi("notifications"), { cache: "no-store" });
        if (!response.ok) return;
        const data = await response.json();
        if (stopped || typeof data?.unread_count !== "number") return;
        setConfig((current) => current && current.notifications?.unread_count !== data.unread_count
          ? { ...current, notifications: { ...(current.notifications ?? {}), unread_count: data.unread_count } }
          : current);
      } catch {
        // The next round tries again.
      }
    };
    const timer = window.setInterval(refresh, 30_000);
    const onVisible = () => { void refresh(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [hasUserContext, headerShown, uiBaseUrl]);

  useEffect(() => {
    if (!uiBaseOrigin) return;
    function onMessage(event: MessageEvent) {
      if (event.origin !== uiBaseOrigin) return;
      // Only the header's own frames: the phone's app list and YouEye's sheet send the same messages, and the
      // drawer's All apps is the header's own.
      const own = [drawerFrame.current, launcherFrame.current, notificationsFrame.current]
        .some((frame) => !!frame && event.source === frame.contentWindow);
      if (!own) return;
      if (event.data?.type === "youeye:close") {
        setPlatformOverlay(null);
        return;
      }
      if (event.data?.type === "youeye:overlay-command" && event.data?.command === "open-launcher") {
        setEmbedMode(resolveEmbedMode());
        setPlatformOverlay("launcher");
        return;
      }
      if (event.data?.type === "youeye:overlay-command" && event.data?.command === "open-drawer") {
        setEmbedMode(resolveEmbedMode());
        setDrawerSearch(true);
        setPlatformOverlay("drawer");
        return;
      }
      if (event.data?.type === "youeye:notifications" && typeof event.data.unread_count === "number") {
        setConfig((current) => ({
          ...(current ?? {}),
          notifications: {
            ...(current?.notifications ?? {}),
            unread_count: event.data.unread_count,
          },
        }));
      }
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [resolveEmbedMode, uiBaseOrigin]);

  useEffect(() => {
    if (!platformOverlay) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setPlatformOverlay(null);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [platformOverlay]);

  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent).detail as { url?: string | null } | undefined;
      setConfig((current) => ({
        ...(current ?? {}),
        user: {
          ...(current?.user ?? {}),
          avatar_url: detail?.url ?? null,
        },
      }));
    };
    window.addEventListener("avatar-updated", handler);
    return () => window.removeEventListener("avatar-updated", handler);
  }, []);

  const displayName = config?.user?.name || username;
  const email = config?.user?.email || username;
  const avatarUrl = config?.user?.avatar_url || null;
  const headerIsAdmin = config?.user?.is_admin ?? isAdmin;
  const branding = config?.branding ?? initial ?? undefined;
  const logoUrl = branding?.logo_url ?? null;
  const unreadCount = config?.notifications?.unread_count ?? 0;
  const themeMode = config?.theme?.mode ?? "system";

  // Apply the user's saved light/dark/system mode to <html> on load and whenever
  // it changes. Source of truth is config.theme.mode (bridge → UI DB); the inline
  // boot script in app/layout.tsx handles the very first paint from the shared
  // localStorage("theme") key the dashboard's next-themes already writes.
  useEffect(() => {
    applyThemeMode(themeMode as ThemeMode);
  }, [themeMode, systemPref]);

  // Stay in sync when the Appearance page changes the mode (it broadcasts an event).
  useEffect(() => {
    const handler = (event: Event) => {
      const mode = (event as CustomEvent).detail?.mode as ThemeMode | undefined;
      if (!mode) return;
      setConfig((current) => ({ ...(current ?? {}), theme: { ...(current?.theme ?? {}), mode } }));
    };
    window.addEventListener(THEME_MODE_EVENT, handler);
    return () => window.removeEventListener(THEME_MODE_EVENT, handler);
  }, []);

  async function logout() {
    await fetch("/settings/api/auth/logout", { method: "POST" }).catch(() => {});
    window.location.href = "/";
  }

  // Direct Light/Dark/Auto setter for the segmented control.
  function applyTheme(mode: ThemeMode) {
    if (!hasUserContext) return;
    setConfig((current) => ({ ...(current ?? {}), theme: { ...(current?.theme ?? {}), mode } }));
    applyThemeMode(mode);
    if (saveThemeTimeout.current) clearTimeout(saveThemeTimeout.current);
    saveThemeTimeout.current = setTimeout(() => {
      fetch(bridgeApi("themes/active"), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode }),
      }).catch(() => {});
    }, 300);
  }

  const openAppsSheet = (kind: AppsSheetKind) => {
    setAppsSheetMode(resolveEmbedMode());
    setAppsSheet(kind);
  };
  const closeAppsSheet = useCallback(() => setAppsSheet(null), []);

  const youEyeButton = (
    <YouEyeButton
      displayName={displayName}
      email={email}
      isAdmin={headerIsAdmin}
      hasUserContext={hasUserContext}
      avatarUrl={avatarUrl}
      unreadCount={unreadCount}
      uiBaseUrl={uiBaseUrl}
      uiBaseOrigin={uiBaseOrigin}
      themeMode={themeMode}
      resolveMode={resolveEmbedMode}
      onThemeChange={applyTheme}
      onLogout={logout}
      onOpenApps={hasUserContext ? () => openAppsSheet("browse") : undefined}
    />
  );

  return (
    <>
      <header className="sticky top-0 z-50 flex h-14 items-center max-[640px]:h-12 justify-between border-b border-border/40 bg-background/95 px-4 backdrop-blur-md">
        <div className="flex items-center gap-3">
          <Link href="/" className="flex items-center gap-2 transition-opacity hover:opacity-80">
            {logoUrl && <img src={logoUrl} alt="" className="h-6 w-6 object-contain" />}
            <HeaderTitle branding={branding} initial={initial} page={page} unknown={unanswered} />
          </Link>
        </div>

        <div className="ye-mobile-shell-desktop flex items-center gap-1">
          <Button variant="ghost" size="icon" className="h-9 w-9" asChild>
            <Link href="/" title={translateInterface("m3a78695388b3")}>
              <Home className="h-4 w-4" />
            </Link>
          </Button>

          {hasUserContext && (
            <Button
              variant="ghost"
              size="icon"
              className="h-9 w-9"
              aria-label={translateInterface("m89dd748442c1")}
              disabled={!uiBaseUrl}
              onFocus={warmPlatformOverlays}
              aria-keyshortcuts="Control+K Meta+K"
              onClick={() => openPlatformOverlay("drawer")}
              onPointerEnter={warmPlatformOverlays}
            >
              <DotsIcon className="h-4 w-4" />
            </Button>
          )}

          {hasUserContext && (
            <button
              className="relative inline-flex h-9 w-9 items-center justify-center rounded-md transition-colors hover:bg-accent disabled:opacity-50"
              aria-label={translateInterface("m788011833a5a")}
              disabled={!uiBaseUrl}
              onFocus={warmPlatformOverlays}
              onClick={() => openPlatformOverlay("notifications")}
              onPointerEnter={warmPlatformOverlays}
            >
              <Bell className="h-4 w-4" />
              {unreadCount > 0 && (
                <span className="absolute right-0.5 top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-red-500 px-0.5 text-[9px] font-bold text-white">
                  {unreadCount > 99 ? "99+" : unreadCount}
                </span>
              )}
            </button>
          )}

          {hasUserContext && uiBaseUrl && (
            <>
              <PlatformOverlayFrame
                kind="drawer"
                frameRef={drawerFrame}
                active={platformOverlay === "drawer"}
                focus={drawerSearch ? "search" : undefined}
                preload={prewarmOverlays}
                uiBaseUrl={uiBaseUrl}
                uiBaseOrigin={uiBaseOrigin}
                mode={embedMode}
                isAdmin={headerIsAdmin}
              />
              <PlatformOverlayFrame
                kind="launcher"
                frameRef={launcherFrame}
                active={platformOverlay === "launcher"}
                preload={prewarmOverlays}
                uiBaseUrl={uiBaseUrl}
                uiBaseOrigin={uiBaseOrigin}
                mode={embedMode}
                isAdmin={headerIsAdmin}
              />
              <PlatformOverlayFrame
                kind="notifications"
                frameRef={notificationsFrame}
                active={platformOverlay === "notifications"}
                preload={prewarmOverlays}
                uiBaseUrl={uiBaseUrl}
                uiBaseOrigin={uiBaseOrigin}
                mode={embedMode}
                isAdmin={headerIsAdmin}
              />
            </>
          )}

          <ControlAccountMenu
            user={{ name: displayName, email, avatarUrl, isAdmin: headerIsAdmin }}
            hasUserContext={hasUserContext}
            uiBaseUrl={uiBaseUrl}
            themeMode={themeMode}
            locale={locale}
            onThemeChange={applyTheme}
            onSignOut={logout}
          />
        </div>
      </header>

      {/* On a phone: Home's bar, as on the dashboard (Home, Search, All apps, Timeline, then YouEye's button).
          No place is the current one here: Settings lives in YouEye's sheet, as on Home. A sign-in without
          a dashboard (no Home, apps or Timeline) keeps YouEye's button alone, in the corner. Home and Timeline
          are the dashboard's (its address, as YouEye's sheet links them; this origin until it is known). */}
      {hasUserContext ? (
        <nav aria-label={shell("navLabel")} className={FLOATING_BAR_CLASS}>
          <BarTab href={`${uiBaseUrl}/`} label={shell("home")} Icon={Home} />
          <BarTab onClick={() => openAppsSheet("search")} expanded={appsSheet === "search"} active={appsSheet === "search"} label={shell("search")} Icon={Search} />
          <BarTab onClick={() => openAppsSheet("browse")} expanded={appsSheet === "browse"} active={appsSheet === "browse"} label={shell("allApps")} Icon={LayoutGrid} />
          <BarTab href={`${uiBaseUrl}/timeline`} label={shell("timeline")} Icon={Clock} />
          {youEyeButton}
        </nav>
      ) : (
        <div className={CORNER_BUTTON_CLASS}>{youEyeButton}</div>
      )}
      {hasUserContext && (
        <AppsSheet
          open={appsSheet}
          onClose={closeAppsSheet}
          uiBaseUrl={uiBaseUrl}
          uiBaseOrigin={uiBaseOrigin}
          mode={appsSheetMode}
          isAdmin={headerIsAdmin}
        />
      )}
    </>
  );
}

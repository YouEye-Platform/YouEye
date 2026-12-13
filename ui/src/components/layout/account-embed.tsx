"use client";

/**
 * The account menu as the native apps and Canvas show it: the shared panel or phone sheet of
 * `@youeye/account`, served by the dashboard (`/embed/account`) so a later change ships with YouEye
 * alone. The page gives what the server knows (who, the saved appearance, the app's settings row and
 * its address); this part talks to the host page. The rules of that talk are in `lib/account-embed.ts`.
 *
 * Panel: a transparent full-window frame; the panel stands under the host's trigger, a click outside it
 * or Esc closes it, the focus goes into it when it opens. Sheet: the host's sheet holds the frame, sized
 * to this body by `youeye:resize`.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useLocale } from "next-intl";
import { useTheme } from "next-themes";
import {
  ACCOUNT_PANEL_CLASS,
  ACCOUNT_PANEL_OFFSET,
  AccountLocaleProvider,
  AccountPanel,
  AccountSheet,
  accountItems,
  useAccountTranslations,
  type AccountUser,
  type ThemeMode,
} from "@youeye/account";
import { NotificationBell } from "./notification-bell";
import { saveThemeMode } from "./user-menu";
import {
  accountMessages,
  accountPanelMaxHeight,
  accountPanelPosition,
  postAccountMessage,
  readAccountHostMessage,
  resolveAccountHostOrigin,
  type AccountAnchor,
  type AccountEmbedMessage,
} from "@/lib/account-embed";

export interface AccountEmbedProps {
  surface: "panel" | "sheet";
  /** The look the host has now ("light" | "dark"), so the first paint matches it. */
  mode: "light" | "dark" | null;
  user: AccountUser;
  themeMode: string;
  /** The app's own settings row, for a registered native app only. */
  appSettings: { name: string; href: string } | null;
  /** That app's address: the only host the menu talks to when it is known. */
  appOrigin: string | null;
}

/** The shared panel's box, scrolling inside a short window. */
const PANEL_CLASS = ACCOUNT_PANEL_CLASS.replace("overflow-hidden", "overflow-x-hidden overflow-y-auto");

function PanelTitle() {
  const t = useAccountTranslations();
  return <h2 id="account-embed-title" className="sr-only">{t("yourAccount")}</h2>;
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Tab stays inside the open panel: from its last row to its first, and back with Shift+Tab. */
function keepFocusIn(event: ReactKeyboardEvent<HTMLElement>) {
  if (event.key !== "Tab") return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((row) => row.offsetParent !== null);
  if (rows.length === 0) return;
  const first = rows[0];
  const last = rows[rows.length - 1];
  const now = document.activeElement;
  if (event.shiftKey && (now === first || now === event.currentTarget)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && now === last) {
    event.preventDefault();
    first.focus();
  }
}

/** Who the menu talks to. Never drawn, so the server's null and the browser's answer cannot mismatch. */
function useHostOrigin(appOrigin: string | null) {
  return useMemo(() => {
    if (typeof window === "undefined" || window.parent === window) return null;
    return resolveAccountHostOrigin({
      appOrigin,
      ancestorOrigin: window.location.ancestorOrigins?.[0] ?? null,
      referrer: document.referrer || null,
      dashboardOrigin: window.location.origin,
    });
  }, [appOrigin]);
}

export function AccountEmbed({ surface, mode, user, themeMode: savedMode, appSettings, appOrigin }: AccountEmbedProps) {
  const locale = useLocale();
  const { setTheme } = useTheme();
  const hostOrigin = useHostOrigin(appOrigin);
  const [themeMode, setThemeMode] = useState(savedMode);
  const [anchor, setAnchor] = useState<AccountAnchor | null>(null);
  const [viewportWidth, setViewportWidth] = useState(0);
  const [opened, setOpened] = useState(0);
  const [unread, setUnread] = useState(0);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const sheetRef = useRef<HTMLDivElement | null>(null);

  const post = useCallback(
    (message: AccountEmbedMessage) => postAccountMessage(window.parent === window ? null : window.parent, hostOrigin, message),
    [hostOrigin],
  );

  // The host's look first (no flash of the other one); the saved appearance follows from the theme provider.
  useEffect(() => {
    if (mode === "dark") document.documentElement.classList.add("dark");
    else if (mode === "light") document.documentElement.classList.remove("dark");
  }, [mode]);

  // The page behind shows through: the panel's window and the sheet's body are transparent.
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.youeyeAccountEmbed = surface;
    if (surface === "panel") {
      root.dataset.youeyeOverlayEmbed = "true";
      document.body.dataset.youeyeOverlayEmbed = "true";
    } else {
      root.style.background = "transparent";
      document.body.style.background = "transparent";
    }
    return () => {
      delete root.dataset.youeyeAccountEmbed;
      delete root.dataset.youeyeOverlayEmbed;
      delete document.body.dataset.youeyeOverlayEmbed;
      root.style.background = "";
      document.body.style.background = "";
    };
  }, [surface]);

  useEffect(() => {
    if (hostOrigin) post(accountMessages.ready());
  }, [hostOrigin, post]);

  useEffect(() => {
    const measure = () => setViewportWidth(window.innerWidth);
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const message = readAccountHostMessage(event, hostOrigin);
      if (!message) return;
      if (message.kind === "anchor") {
        setAnchor(message.rect);
        return;
      }
      if (message.open) {
        setOpened((count) => count + 1);
      } else {
        // The keys still reach a hidden frame: nothing in it keeps the focus.
        (document.activeElement as HTMLElement | null)?.blur?.();
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [hostOrigin]);

  // Opened: the focus goes into the panel (Tab then reaches every row).
  useEffect(() => {
    if (opened > 0) panelRef.current?.focus({ preventScroll: true });
  }, [opened]);

  const close = useCallback(() => {
    post(accountMessages.close());
  }, [post]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing) close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close]);

  // The sheet tells the host its height, so the host's sheet fits it (and scrolls the frame past the screen).
  useEffect(() => {
    if (surface !== "sheet" || !sheetRef.current || !hostOrigin) return;
    const node = sheetRef.current;
    const send = () => post(accountMessages.resize(node.getBoundingClientRect().height));
    send();
    const observer = new ResizeObserver(send);
    observer.observe(node);
    return () => observer.disconnect();
  }, [surface, hostOrigin, post]);

  const changeTheme = useCallback(
    (next: ThemeMode) => {
      setThemeMode(next);
      setTheme(next);
      // Saved once, here, for the person: the dashboard, Settings and every app follow it.
      saveThemeMode(next);
      post(accountMessages.theme(next));
    },
    [post, setTheme],
  );

  const signOut = useCallback(() => {
    post(accountMessages.signOut());
  }, [post]);

  const items = useMemo(
    () =>
      accountItems({
        surface,
        appSettings,
        apps: surface === "sheet",
        notifications: surface === "sheet",
      }),
    [surface, appSettings],
  );

  const onNavigate = useCallback(() => close(), [close]);

  if (surface === "sheet") {
    return (
      <AccountLocaleProvider locale={locale}>
        <div ref={sheetRef} data-account-embed="sheet" className="w-full bg-transparent text-foreground">
          <AccountSheet
            user={user}
            items={items}
            themeMode={themeMode}
            onThemeChange={changeTheme}
            onSignOut={signOut}
            onNavigate={onNavigate}
            linkTarget="_top"
            onOpenApps={() => post(accountMessages.openApps())}
            notificationsBadge={unread > 0 ? (
              <span className="rounded-full bg-primary px-1.5 py-px text-[11px] font-semibold leading-4 text-primary-foreground">{unread > 99 ? "99+" : unread}</span>
            ) : null}
            notifications={
              <NotificationBell
                embedded
                inSheet
                mode={mode ?? undefined}
                onUnreadCountChange={(count) => {
                  setUnread(count);
                  post(accountMessages.unread(count));
                }}
              />
            }
          />
        </div>
      </AccountLocaleProvider>
    );
  }

  const position = accountPanelPosition(anchor, viewportWidth, ACCOUNT_PANEL_OFFSET);
  const style: CSSProperties = { top: position.top, right: position.right, maxHeight: accountPanelMaxHeight(position.top) };
  return (
    <AccountLocaleProvider locale={locale}>
      <div data-youeye-overlay-embed data-account-embed="panel" className="fixed inset-0 bg-transparent text-foreground">
        {/* A click outside the panel closes it; keyboards close it with Escape. */}
        <button
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          className="absolute inset-0 block h-full w-full cursor-default bg-transparent"
          onClick={close}
        />
        <div
          key={opened}
          ref={panelRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby="account-embed-title"
          tabIndex={-1}
          onKeyDown={keepFocusIn}
          style={style}
          className={`absolute outline-none animate-in fade-in-0 zoom-in-95 duration-150 ${PANEL_CLASS}`}
        >
          <PanelTitle />
          <AccountPanel
            user={user}
            items={items}
            themeMode={themeMode}
            onThemeChange={changeTheme}
            onSignOut={signOut}
            onNavigate={onNavigate}
            linkTarget="_top"
          />
        </div>
      </div>
    </AccountLocaleProvider>
  );
}

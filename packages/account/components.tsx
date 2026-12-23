"use client";

/**
 * The account menu under your picture, one for every place: the dashboard and the Control Panel draw it
 * directly, the native apps show it through the dashboard's /embed/account. The look is the home's
 * (the approved home draft): a glass panel with your email, a big picture, "Hi, name", a card with
 * Timeline, Settings, an app's own settings and Appearance, then Sign out; on a phone the same in a
 * sheet, with Home and Apps, your notifications and Edit home.
 *
 * The host keeps what holds the menu (its popover or sheet), the theme, sign-out and navigation:
 * they come in as callbacks.
 */

import { forwardRef, useState, type ButtonHTMLAttributes, type MouseEvent, type ReactNode } from "react";
import {
  ChevronRight,
  Clock,
  Compass,
  Home,
  LayoutGrid,
  LogOut,
  Paintbrush,
  Settings,
  Shield,
  SlidersHorizontal,
  type LucideIcon,
} from "lucide-react";
import { useAccountTranslations } from "./locale";
import {
  accountFirstName,
  accountInitials,
  themeChoices,
  type AccountItem,
  type ThemeMode,
} from "./items";
import type { AccountMessageKey } from "./messages";

function cx(...names: (string | false | null | undefined)[]): string {
  return names.filter(Boolean).join(" ");
}

export interface AccountUser {
  name: string;
  email: string;
  avatarUrl?: string | null;
  isAdmin?: boolean;
}

/**
 * The desktop panel's own box: the host puts these classes on whatever holds the panel (its popover, or
 * the embed's positioned box), 14 px under the picture, its right edge on the picture's.
 */
export const ACCOUNT_PANEL_CLASS =
  "w-[min(340px,calc(100vw-24px))] overflow-hidden rounded-2xl border border-border/80 bg-popover/85 px-3.5 pt-[18px] pb-3.5 text-popover-foreground shadow-xl backdrop-blur-xl";

/** The gap between the picture and the panel. */
export const ACCOUNT_PANEL_OFFSET = 14;

/** A person's picture, or their initials while there is none (or it does not load). */
export function AccountAvatar({
  src,
  name,
  className,
  fallbackClassName,
}: {
  src?: string | null;
  name: string;
  className?: string;
  fallbackClassName?: string;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  const showImage = !!src && failed !== src;
  return (
    <span data-account-avatar="" className={cx("relative flex shrink-0 overflow-hidden rounded-full", className)}>
      <span
        aria-hidden="true"
        // The muted ground only when the caller gives none: two background classes would leave the winner to the stylesheet's order.
        className={cx("flex size-full items-center justify-center rounded-full", /(^|\s)(dark:)?bg-/.test(fallbackClassName ?? "") ? null : "bg-muted", fallbackClassName)}
      >
        {accountInitials(name)}
      </span>
      {showImage && (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={src}
          alt=""
          className="absolute inset-0 aspect-square size-full object-cover"
          onError={() => setFailed(src)}
        />
      )}
    </span>
  );
}

/** Initials on the home's warm colour, as the phone bar's picture. */
export const ACCOUNT_INITIALS_CLASS =
  "bg-[#f9ece6] font-semibold text-[#955039] dark:bg-[#43312a] dark:text-[#efb69e]";

export interface AccountTriggerProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  name: string;
  avatarUrl?: string | null;
  /** For hosts without Radix (which sets data-state itself): highlights the button while the menu is open. */
  open?: boolean;
}

/**
 * The picture at the top right: a 36 px button with a 28 px picture or initials, "You" to a screen
 * reader, highlighted while the menu is open. Spreads its props, so a Radix trigger can wrap it.
 */
export const AccountTrigger = forwardRef<HTMLButtonElement, AccountTriggerProps>(function AccountTrigger(
  { name, avatarUrl, open, className, ...props },
  ref,
) {
  const t = useAccountTranslations();
  return (
    <button
      ref={ref}
      type="button"
      aria-label={t("you")}
      title={t("you")}
      aria-haspopup="dialog"
      {...(open !== undefined ? { "aria-expanded": open, "data-state": open ? "open" : "closed" } : {})}
      {...props}
      className={cx(
        "inline-flex h-9 w-9 items-center justify-center rounded-md outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-accent",
        className,
      )}
    >
      <AccountAvatar src={avatarUrl} name={name} className="size-7" fallbackClassName="text-xs" />
    </button>
  );
});

export interface AccountMenuProps {
  user: AccountUser;
  /** From `accountItems()`. */
  items: AccountItem[];
  /** The saved mode ("system" shows as Auto). */
  themeMode?: string | null;
  onThemeChange?: (mode: ThemeMode) => void;
  onSignOut?: () => void;
  /** A link row was chosen: the host may route itself (preventDefault) or let the link go. */
  onNavigate?: (item: Extract<AccountItem, { kind: "link" }>, event: MouseEvent<HTMLAnchorElement>) => void;
  /** Where the links open: "_top" inside a frame. */
  linkTarget?: "_top" | "_self";
}

const LINK_ICONS: Record<"home" | "timeline" | "settings" | "app-settings" | "walkthrough", LucideIcon> = {
  home: Home,
  timeline: Clock,
  settings: Settings,
  walkthrough: Compass,
  "app-settings": SlidersHorizontal,
};

const THEME_LABELS: Record<ThemeMode, AccountMessageKey> = {
  light: "themeLight",
  dark: "themeDark",
  system: "themeAuto",
};

function linkLabel(item: Extract<AccountItem, { kind: "link" }>, t: ReturnType<typeof useAccountTranslations>) {
  return item.key === "app-settings" ? t("appSettings", { app: item.appName }) : t(item.key);
}

function AdminMark({ className }: { className: string }) {
  const t = useAccountTranslations();
  return <Shield className={className} role="img" aria-label={t("admin")} />;
}

/** Light, Dark and Auto side by side, one of them checked. */
function ThemeSegments({
  themeMode,
  onThemeChange,
  labelledBy,
  size,
}: {
  themeMode?: string | null;
  onThemeChange?: (mode: ThemeMode) => void;
  labelledBy: string;
  size: "panel" | "sheet";
}) {
  const t = useAccountTranslations();
  return (
    <div
      role="radiogroup"
      aria-labelledby={labelledBy}
      data-account-theme=""
      className={
        size === "panel"
          ? "inline-flex rounded-[9px] bg-foreground/[0.07] p-0.5"
          : "flex gap-1 rounded-xl bg-muted p-[3px]"
      }
    >
      {themeChoices(themeMode).map(({ mode, checked }) => (
        <button
          key={mode}
          type="button"
          role="radio"
          aria-checked={checked}
          data-mode={mode}
          onClick={() => onThemeChange?.(mode)}
          className={cx(
            "outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
            size === "panel" ? "h-7 rounded-[7px] px-2.5 text-[13px]" : "h-9 flex-1 rounded-[9px] px-2.5 text-sm",
            checked ? "bg-background font-semibold text-foreground shadow-[0_1px_3px_#0002]" : "text-foreground/80 hover:text-foreground",
          )}
        >
          {t(THEME_LABELS[mode])}
        </button>
      ))}
    </div>
  );
}

const PANEL_ROW =
  "flex min-h-10 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-sm text-foreground outline-none transition-colors hover:bg-foreground/[0.07] focus-visible:bg-foreground/[0.07] focus-visible:ring-2 focus-visible:ring-ring";

/**
 * The desktop panel's content: your email, your picture, "Hi, name", a card with the rows, then Sign
 * out. The host draws the box around it with ACCOUNT_PANEL_CLASS.
 */
export function AccountPanel({ user, items, themeMode, onThemeChange, onSignOut, onNavigate, linkTarget }: AccountMenuProps) {
  const t = useAccountTranslations();
  const links = items.filter((item): item is Extract<AccountItem, { kind: "link" }> => item.kind === "link");
  const hasTheme = items.some((item) => item.kind === "theme");
  const hasSignOut = items.some((item) => item.key === "sign-out");
  return (
    <div data-account-panel="" className="text-sm">
      <p className="truncate px-3 text-center text-[13px] text-muted-foreground">{user.email}</p>
      <AccountAvatar
        src={user.avatarUrl}
        name={user.name}
        className="mx-auto mt-3 mb-2 size-[76px]"
        fallbackClassName={cx(ACCOUNT_INITIALS_CLASS, "text-[2rem]")}
      />
      <p className="mb-3.5 flex items-center justify-center gap-1.5 px-2 text-xl font-medium">
        <span className="truncate">{t("hi", { name: accountFirstName(user.name) })}</span>
        {user.isAdmin && <AdminMark className="size-4 shrink-0 text-primary" />}
      </p>
      <div className="flex flex-col rounded-xl bg-muted/60 p-1">
        {links.map((item) => {
          const Icon = LINK_ICONS[item.key];
          return (
            <a
              key={item.key}
              href={item.href}
              target={linkTarget}
              data-account-item={item.key}
              onClick={(event) => onNavigate?.(item, event)}
              className={PANEL_ROW}
            >
              <Icon className="size-[17px] shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="truncate">{linkLabel(item, t)}</span>
            </a>
          );
        })}
        {hasTheme && (
          <>
            {links.length > 0 && <hr className="mx-2 my-1 border-0 border-t border-border/70" />}
            <div data-account-item="appearance" className="flex items-center gap-2.5 px-2.5 pt-1.5 pb-2">
              <span id="account-panel-appearance" className="flex-1">{t("appearance")}</span>
              <ThemeSegments themeMode={themeMode} onThemeChange={onThemeChange} labelledBy="account-panel-appearance" size="panel" />
            </div>
          </>
        )}
      </div>
      {hasSignOut && (
        <button
          type="button"
          data-account-item="sign-out"
          onClick={onSignOut}
          className={cx(PANEL_ROW, "mt-2 justify-center text-destructive")}
        >
          <LogOut className="size-[17px] text-destructive" aria-hidden="true" />
          {t("signOut")}
        </button>
      )}
    </div>
  );
}

export interface AccountSheetProps extends AccountMenuProps {
  /** Apps: the host opens its app list (and closes the sheet). */
  onOpenApps?: () => void;
  /** Edit home, on the home screen. */
  onEditHome?: () => void;
  /** The notifications list, shown under its heading where `accountItems` put the slot. */
  notifications?: ReactNode;
  /** Shown after the Notifications heading (e.g. an unread count). */
  notificationsBadge?: ReactNode;
}

const SHEET_GROUP = "mb-3 overflow-hidden rounded-[14px] border border-border bg-muted/50";
const SHEET_ROW =
  "flex min-h-12 w-full items-center gap-3 px-3.5 text-left text-[15px] text-foreground outline-none transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

/**
 * The phone sheet's body: who you are, your places (Home, Apps, Timeline, Settings, the app's own
 * settings), your notifications, Edit home, Appearance and Sign out. The host's sheet gives the title
 * ("You"), the handle and the scrolling.
 */
export function AccountSheet({
  user,
  items,
  themeMode,
  onThemeChange,
  onSignOut,
  onNavigate,
  linkTarget,
  onOpenApps,
  onEditHome,
  notifications,
  notificationsBadge,
}: AccountSheetProps) {
  const t = useAccountTranslations();
  const places = items.filter((item) => item.kind === "link" || item.key === "apps");
  const has = (key: AccountItem["key"]) => items.some((item) => item.key === key);

  const row = (item: AccountItem, index: number) => {
    const inner = (Icon: LucideIcon, label: string) => (
      <>
        <Icon className="size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      </>
    );
    const divider = index > 0 ? "border-t border-border" : "";
    if (item.kind === "link") {
      return (
        <a
          key={item.key}
          href={item.href}
          target={linkTarget}
          data-account-item={item.key}
          onClick={(event) => onNavigate?.(item, event)}
          className={cx(SHEET_ROW, divider)}
        >
          {inner(LINK_ICONS[item.key], linkLabel(item, t))}
        </a>
      );
    }
    return (
      <button
        key={item.key}
        type="button"
        data-account-item={item.key}
        aria-haspopup="dialog"
        onClick={onOpenApps}
        className={cx(SHEET_ROW, divider)}
      >
        {inner(LayoutGrid, t("apps"))}
      </button>
    );
  };

  return (
    <div data-account-sheet="">
      <div className="flex flex-col items-center gap-0.5 pb-3 text-center">
        <span className="max-w-full truncate text-[13px] text-muted-foreground">{user.email}</span>
        <AccountAvatar
          src={user.avatarUrl}
          name={user.name}
          className="mt-2.5 mb-1.5 size-[76px]"
          fallbackClassName={cx(ACCOUNT_INITIALS_CLASS, "text-[30px]")}
        />
        <span className="flex max-w-full items-center gap-1.5 text-xl font-semibold">
          <span className="truncate">{t("hi", { name: accountFirstName(user.name) })}</span>
          {user.isAdmin && <AdminMark className="size-4 shrink-0 text-primary" />}
        </span>
      </div>

      {places.length > 0 && (
        <nav aria-label={t("navLabel")} className={SHEET_GROUP}>
          {places.map(row)}
        </nav>
      )}

      {has("notifications") && (
        <section aria-labelledby="account-sheet-notifications" className="mb-3">
          <h3 id="account-sheet-notifications" className="mx-0.5 mt-1 mb-1.5 flex items-center gap-2 text-[15px] font-semibold">
            {t("notifications")}
            {notificationsBadge}
          </h3>
          {/* Straight on the sheet, as the draft draws it: the list brings its own rows and cards, never a box around them. */}
          {notifications}
        </section>
      )}

      {has("edit-home") && (
        <div className={SHEET_GROUP}>
          <button type="button" data-account-item="edit-home" onClick={onEditHome} className={SHEET_ROW}>
            <Paintbrush className="size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="flex-1">{t("editHome")}</span>
            <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          </button>
        </div>
      )}

      {has("appearance") && (
        <div data-account-item="appearance" className="mb-3.5">
          <h3 id="account-sheet-appearance" className="mx-0.5 mt-1 mb-1.5 text-[15px] font-semibold">{t("appearance")}</h3>
          <ThemeSegments themeMode={themeMode} onThemeChange={onThemeChange} labelledBy="account-sheet-appearance" size="sheet" />
        </div>
      )}

      {has("sign-out") && (
        <button
          type="button"
          data-account-item="sign-out"
          onClick={onSignOut}
          className="flex h-12 w-full items-center justify-center gap-2 rounded-[14px] bg-muted/50 text-base font-medium text-destructive outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
        >
          <LogOut className="size-[18px]" aria-hidden="true" />
          {t("signOut")}
        </button>
      )}
    </div>
  );
}

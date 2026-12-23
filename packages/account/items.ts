/**
 * What the account menu holds, as data: the desktop panel and the phone sheet draw these rows in this
 * order, so the dashboard, Settings, the Market and every native app (through the dashboard's
 * /embed/account) show the same menu. Kept free of React for tests.
 */

/** The saved appearance: "system" is shown as Auto. */
export type ThemeMode = "light" | "dark" | "system";

export type AccountSurface = "panel" | "sheet";

export type AccountItem =
  | { key: "home" | "timeline" | "settings" | "walkthrough"; kind: "link"; href: string }
  | { key: "app-settings"; kind: "link"; href: string; appName: string }
  | { key: "apps" | "edit-home" | "sign-out"; kind: "action" }
  | { key: "notifications"; kind: "slot" }
  | { key: "appearance"; kind: "theme" };

export interface AccountItemsOptions {
  /** False for a sign-in without a dashboard person (a system account in Settings): only Settings and Sign out. */
  hasUserContext?: boolean;
  /** A native app's own settings row: its name and where its settings are. */
  appSettings?: { name: string; href: string } | null;
  surface?: AccountSurface;
  /** The dashboard's address ("" on the dashboard itself). */
  baseUrl?: string;
  /** Sheet only: Apps opens the host's app list. */
  apps?: boolean;
  /** Sheet only: the host shows notifications in the sheet. */
  notifications?: boolean;
  /** Sheet only, on the home screen: Edit home. */
  editHome?: boolean;
}

export function accountItems({
  hasUserContext = true,
  appSettings = null,
  surface = "panel",
  baseUrl = "",
  apps = false,
  notifications = false,
  editHome = false,
}: AccountItemsOptions = {}): AccountItem[] {
  const base = baseUrl.replace(/\/+$/, "");
  if (!hasUserContext) {
    return [
      { key: "settings", kind: "link", href: `${base}/settings/system` },
      { key: "sign-out", kind: "action" },
    ];
  }
  const items: AccountItem[] = [];
  if (surface === "sheet") {
    items.push({ key: "home", kind: "link", href: base ? `${base}/` : "/" });
    if (apps) items.push({ key: "apps", kind: "action" });
  }
  items.push({ key: "timeline", kind: "link", href: `${base}/timeline` });
  items.push({ key: "settings", kind: "link", href: `${base}/settings` });
  if (appSettings?.href && appSettings.name) {
    items.push({ key: "app-settings", kind: "link", href: appSettings.href, appName: appSettings.name });
  }
  items.push({ key: "walkthrough", kind: "link", href: `${base}/?walkthrough=1` });
  if (surface === "sheet") {
    if (notifications) items.push({ key: "notifications", kind: "slot" });
    if (editHome) items.push({ key: "edit-home", kind: "action" });
  }
  items.push({ key: "appearance", kind: "theme" });
  items.push({ key: "sign-out", kind: "action" });
  return items;
}

/** The three appearance choices in their order, with the saved one marked (no saved mode reads as Auto). */
export function themeChoices(current: string | null | undefined): { mode: ThemeMode; checked: boolean }[] {
  const saved: ThemeMode = current === "light" || current === "dark" ? current : "system";
  return (["light", "dark", "system"] as const).map((mode) => ({ mode, checked: mode === saved }));
}

/** Up to two initials of a name, for a person without a picture. */
export function accountInitials(name: string | null | undefined): string {
  return (
    String(name ?? "")
      .split(/\s+/)
      .filter(Boolean)
      .map((part) => part[0])
      .join("")
      .toUpperCase()
      .slice(0, 2) || "YE"
  );
}

/** The first word of the name, for "Hi, …". */
export function accountFirstName(name: string | null | undefined): string {
  const full = String(name ?? "").trim();
  return full.split(/\s+/)[0] || full;
}

/**
 * A notification's action link: where clicking it goes. Only a web address (`http:` or `https:`) or a path on the
 * dashboard (`/settings/updates`) is a link; anything else (`javascript:`, `data:`, `//host`, `/\host`) would run in
 * or leave the dashboard with the person's session, so it is refused when sent and ignored when clicked (rows stored
 * by earlier builds were never checked).
 */

/** The link as given when it is safe to follow, else null. */
export function safeActionUrl(url: unknown): string | null {
  if (typeof url !== "string") return null;
  const value = url.trim();
  if (!value || value.length > 2048) return null;
  // Browsers drop tabs and newlines inside a URL and read "\" as "/" in a path: "/\evil" and "/\t/evil" are "//evil".
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return null;
  if (value.startsWith("/")) return value.startsWith("//") ? null : value;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? value : null;
  } catch {
    return null;
  }
}

export interface NotificationAction {
  type?: string;
  url?: string;
  label?: string;
}

/** An empty link (an app whose own address is not set yet) is no link. */
const blank = (url: unknown) => url === undefined || url === null || (typeof url === "string" && !url.trim());

/**
 * The action a POST body asks for: `action` ({ type, url, label }) or `actionUrl`. `undefined` when none is given;
 * `false` when one is given whose link is not safe (the request is refused).
 */
export function notificationAction(body: { action?: unknown; actionUrl?: unknown }): NotificationAction | undefined | false {
  if (body.action !== undefined && body.action !== null) {
    if (typeof body.action !== "object" || Array.isArray(body.action)) return false;
    const given = body.action as Record<string, unknown>;
    const action: NotificationAction = {};
    if (given.type !== undefined) {
      if (typeof given.type !== "string") return false;
      action.type = given.type.slice(0, 40);
    }
    if (given.label !== undefined) {
      if (typeof given.label !== "string") return false;
      action.label = given.label.slice(0, 80);
    }
    if (!blank(given.url)) {
      const url = safeActionUrl(given.url);
      if (!url) return false;
      action.url = url;
    }
    return action;
  }
  if (!blank(body.actionUrl)) {
    const url = safeActionUrl(body.actionUrl);
    return url ? { type: "link", url } : false;
  }
  return undefined;
}

/** A stored action as the client may use it: its link dropped when not safe. */
export function shownAction<T extends { url?: unknown } | null | undefined>(action: T): T {
  if (!action || typeof action !== "object" || action.url === undefined) return action;
  return safeActionUrl(action.url) ? action : ({ ...action, url: undefined } as T);
}

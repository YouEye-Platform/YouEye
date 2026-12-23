/**
 * The rules of the account menu embed (`/embed/account`), kept free of React for tests.
 *
 * A native app (or Canvas) on `https://<subdomain>.<box>` shows the dashboard's account menu in a
 * frame. The messages between them, with the origin checked both ways:
 *
 *   host → embed  { type: "youeye:account-anchor", rect: { top, right, bottom, left } }   the trigger's place
 *                 { type: "youeye:overlay-visibility", kind: "account", open }             shown or hidden
 *   embed → host  { type: "youeye:account-ready" }                                        loaded, send the anchor
 *                 { type: "youeye:account-close" }                                        Esc, a click outside, a link
 *                 { type: "youeye:account-theme", mode: "light" | "dark" | "system" }     already saved: apply it
 *                 { type: "youeye:account-sign-out" }                                     sign out the host's own way
 *                 { type: "youeye:account-open-apps" }                                    phone: open the app list
 *                 { type: "youeye:resize", height }                                       phone: the sheet's height
 *                 { type: "youeye:notifications", unread_count }                          phone: the unread count
 */

import type { ThemeMode } from "@youeye/account/items";

export interface AccountAnchor {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export type AccountHostMessage =
  | { kind: "anchor"; rect: AccountAnchor }
  | { kind: "visibility"; open: boolean };

export type AccountEmbedMessage =
  | { type: "youeye:account-ready" }
  | { type: "youeye:account-close" }
  | { type: "youeye:account-theme"; mode: ThemeMode }
  | { type: "youeye:account-sign-out" }
  | { type: "youeye:account-open-apps" }
  | { type: "youeye:resize"; height: number }
  | { type: "youeye:notifications"; unread_count: number };

function parseOrigin(value: string | null | undefined): URL | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.origin === "null" ? null : url;
  } catch {
    return null;
  }
}

/**
 * Whether `origin` may host the account menu of the dashboard at `dashboardOrigin`: the dashboard itself, or
 * one direct subdomain of its host (where Caddy serves every app) on the same scheme and port. Anything else,
 * `null` included, is another site.
 */
export function isAccountHostOrigin(origin: string | null | undefined, dashboardOrigin: string): boolean {
  const host = parseOrigin(origin);
  const dashboard = parseOrigin(dashboardOrigin);
  if (!host || !dashboard) return false;
  if (host.origin === dashboard.origin) return true;
  if (host.protocol !== dashboard.protocol || host.port !== dashboard.port) return false;
  const suffix = `.${dashboard.hostname}`;
  if (!host.hostname.endsWith(suffix)) return false;
  const label = host.hostname.slice(0, -suffix.length);
  return /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(label);
}

/**
 * The origin the menu talks to. When the page names a native app: that app's host (from its registration), with
 * the scheme and port the browser reports for the frame's parent (`location.ancestorOrigins`, then the referrer)
 * when its host name is the app's, so a box served on another port or over plain http still hears the menu; the
 * registered address otherwise. Without an app: the frame's parent as the browser reports it. Either way only an
 * allowed host. Null: nobody to talk to, so nothing is posted.
 */
export function resolveAccountHostOrigin({
  appOrigin,
  ancestorOrigin,
  referrer,
  dashboardOrigin,
}: {
  appOrigin?: string | null;
  ancestorOrigin?: string | null;
  referrer?: string | null;
  dashboardOrigin: string;
}): string | null {
  const app = appOrigin ? parseOrigin(appOrigin) : null;
  if (appOrigin && !app) return null;
  for (const candidate of [ancestorOrigin, referrer]) {
    const url = parseOrigin(candidate);
    if (!url || (app && url.hostname !== app.hostname)) continue;
    if (isAccountHostOrigin(url.origin, dashboardOrigin)) return url.origin;
  }
  if (app) return isAccountHostOrigin(app.origin, dashboardOrigin) ? app.origin : null;
  return null;
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** A host message the menu acts on, or null for anything else (another origin, another kind, a malformed rect). */
export function readAccountHostMessage(
  event: { origin: string; data: unknown },
  hostOrigin: string | null,
): AccountHostMessage | null {
  if (!hostOrigin || event.origin !== hostOrigin) return null;
  const data = event.data as Record<string, unknown> | null;
  if (!data || typeof data !== "object") return null;
  if (data.type === "youeye:overlay-visibility" && data.kind === "account") {
    return { kind: "visibility", open: data.open === true };
  }
  if (data.type === "youeye:account-anchor") {
    const rect = data.rect as Record<string, unknown> | null;
    if (!rect || typeof rect !== "object") return null;
    const { top, right, bottom, left } = rect;
    if (!finite(top) || !finite(right) || !finite(bottom) || !finite(left)) return null;
    return { kind: "anchor", rect: { top, right, bottom, left } };
  }
  return null;
}

export const accountMessages = {
  ready: (): AccountEmbedMessage => ({ type: "youeye:account-ready" }),
  close: (): AccountEmbedMessage => ({ type: "youeye:account-close" }),
  theme: (mode: ThemeMode): AccountEmbedMessage => ({ type: "youeye:account-theme", mode }),
  signOut: (): AccountEmbedMessage => ({ type: "youeye:account-sign-out" }),
  openApps: (): AccountEmbedMessage => ({ type: "youeye:account-open-apps" }),
  resize: (height: number): AccountEmbedMessage => ({ type: "youeye:resize", height: Math.max(0, Math.ceil(height)) }),
  unread: (count: number): AccountEmbedMessage => ({ type: "youeye:notifications", unread_count: Math.max(0, Math.floor(count)) }),
};

/** Posts a message to the host, only to its origin; nothing when the menu has no host to talk to. */
export function postAccountMessage(
  target: { postMessage: (message: unknown, origin: string) => void } | null | undefined,
  hostOrigin: string | null,
  message: AccountEmbedMessage,
): boolean {
  if (!target || !hostOrigin) return false;
  target.postMessage(message, hostOrigin);
  return true;
}

/** Where the panel stands: under the trigger, its right edge on the trigger's, kept inside the window. */
export function accountPanelPosition(
  rect: AccountAnchor | null,
  viewportWidth: number,
  offset: number,
): { top: number; right: number } {
  const margin = 12;
  if (!rect) return { top: 46 + offset, right: margin };
  return {
    top: Math.max(margin, Math.round(rect.bottom + offset)),
    right: Math.max(margin, Math.round(viewportWidth - rect.right)),
  };
}

/**
 * The panel's tallest: the window below its top, less the same 12 px margin it keeps from the edges. The frame's
 * layer is fixed and can't scroll, so a taller panel (a short window, a big zoom) scrolls inside itself instead of
 * putting Sign out below the window.
 */
export function accountPanelMaxHeight(top: number): string {
  return `calc(100dvh - ${Math.max(0, Math.round(top)) + 12}px)`;
}

/** What the menu needs of an installed app: as the person's app list gives it. */
export interface AccountAppCandidate {
  id: string;
  name: string;
  customName?: string | null;
  subdomain: string | null;
  manifest?: { integration?: unknown } | null;
}

/**
 * The app named by `?app=`, when it is one of the person's native apps (its id, or the `ye-` id the apps
 * send as `X-YouEye-App`): its name as the person sees it, its settings in YouEye Settings and its
 * subdomain. Null for anything else, so a made-up or a Market app gets no settings row.
 */
export function accountAppFor(
  appId: string | null | undefined,
  apps: AccountAppCandidate[],
): { id: string; name: string; subdomain: string | null; settingsHref: string } | null {
  const wanted = String(appId ?? "").trim();
  if (!wanted) return null;
  const bare = wanted.replace(/^ye-/, "");
  const app = apps.find((candidate) => candidate.id === wanted || candidate.id === bare);
  if (!app || app.manifest?.integration !== "native") return null;
  return {
    id: app.id,
    name: app.customName || app.name,
    subdomain: app.subdomain,
    settingsHref: `/settings/apps/${encodeURIComponent(app.id)}?tab=app-settings`,
  };
}

/** The `?app=` Drive's pages send: Drive is the box's own, not an installed app. */
export const DRIVE_ACCOUNT_APP = "drive";

/**
 * Drive's row and host in the account menu (`?app=drive`): the menu talks to Drive's pages when they are set up for
 * this person (`driveOrigin`, from the keeper's word), and an admin gets "Drive settings" (Settings → Drive). Null
 * when the page is not Drive's or Drive is not this person's.
 */
export function driveAccountApp(
  appId: string | null | undefined,
  driveOrigin: string | null | undefined,
  isAdmin: boolean,
): { appSettings: { name: string; href: string } | null; appOrigin: string } | null {
  if (String(appId ?? "").trim() !== DRIVE_ACCOUNT_APP || !driveOrigin) return null;
  return { appSettings: isAdmin ? { name: "Drive", href: "/settings/drive" } : null, appOrigin: driveOrigin };
}

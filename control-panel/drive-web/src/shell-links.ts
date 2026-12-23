/**
 * Where the header's and the phone shell's frames are and what their messages ask, as in YouEye-Canvas's
 * `youeye-links.ts` (the native apps' header): Drive's pages show the dashboard's own drawer, All apps, notification
 * list and account menu in sandboxed frames, the same pages every native app shows. Kept free of React for the specs.
 *
 * A message counts only from the dashboard's origin and from the frame it belongs to: the page holds several frames of
 * the dashboard (the header's drawer, All apps, the bell's list, the account menu, the phone's sheets), and they send
 * the same messages.
 */

/** The `app` Drive's pages name to the account menu: it adds "Drive settings" for an admin. */
export const DRIVE_ACCOUNT_APP = 'drive';

export const FRAME_SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-popups allow-top-navigation-by-user-activation';

/**
 * Where the phone's shell (the floating bar, YouEye's button) stands in for the header's buttons and Drive's sidebar:
 * a narrow window or the installed app. The stylesheet's query too.
 */
export const PHONE_SHELL_MEDIA = '(max-width: 640px), (display-mode: standalone)';

/** The dashboard's address without a trailing slash ("" when there is none). */
export function dashboardBase(dashboard: string | null | undefined): string {
  return typeof dashboard === 'string' ? dashboard.replace(/\/+$/, '') : '';
}

/** The origin messages from the dashboard's frames come from ("" when there is no dashboard). */
export function dashboardOrigin(base: string): string {
  if (!base) return '';
  try {
    return new URL(base).origin;
  } catch {
    return '';
  }
}

export type OverlayKind = 'drawer' | 'launcher' | 'notifications';

/** The header's full-window frames: the drawer, All apps (the launcher) and the notification list. */
export function overlayFrameSrc(base: string, kind: OverlayKind, mode: 'light' | 'dark'): string {
  return base ? `${base}/embed/${kind}?mode=${mode}` : '';
}

/** The app list in the phone's sheet; an older dashboard's drawer offers "All apps", which opens its launcher there. */
export function sheetFrameSrc(base: string, frame: 'drawer' | 'launcher', { mode, isAdmin }: { mode: 'light' | 'dark'; isAdmin: boolean }): string {
  if (!base) return '';
  const params = new URLSearchParams({ surface: 'sheet', mode });
  if (frame === 'drawer' && isAdmin) params.set('admin', 'true');
  return `${base}/embed/${frame}?${params.toString()}`;
}

/** The account menu's frame: the panel under the picture, or the body of the phone's sheet; with Drive's row. */
export function accountFrameSrc(base: string, surface: 'panel' | 'sheet', mode: 'light' | 'dark'): string {
  if (!base) return '';
  return `${base}/embed/account?${new URLSearchParams({ surface, mode, app: DRIVE_ACCOUNT_APP }).toString()}`;
}

export type SheetMessage = { kind: 'close' } | { kind: 'open-launcher' };

/** The app list's message, from the dashboard, from the sheet's own frame, while that sheet is open; else null. */
export function readSheetMessage(event: { origin: string; data: unknown }, origin: string, fromFrame: boolean, open: boolean): SheetMessage | null {
  if (!origin || event.origin !== origin || !fromFrame || !open) return null;
  const message = event.data as { type?: unknown; command?: unknown } | null;
  if (!message || typeof message !== 'object') return null;
  if (message.type === 'youeye:close') return { kind: 'close' };
  if (message.type === 'youeye:overlay-command' && message.command === 'open-launcher') return { kind: 'open-launcher' };
  return null;
}

export type OverlayMessage = { kind: 'close' } | { kind: 'open-launcher' } | { kind: 'open-drawer' } | { kind: 'unread'; count: number };

/** A message of the header's own frames (the drawer, All apps, the bell's list), from the dashboard; else null. */
export function readOverlayMessage(event: { origin: string; data: unknown }, origin: string, fromFrame: boolean): OverlayMessage | null {
  if (!origin || event.origin !== origin || !fromFrame) return null;
  const message = event.data as { type?: unknown; command?: unknown; unread_count?: unknown } | null;
  if (!message || typeof message !== 'object') return null;
  if (message.type === 'youeye:close') return { kind: 'close' };
  if (message.type === 'youeye:overlay-command' && message.command === 'open-launcher') return { kind: 'open-launcher' };
  if (message.type === 'youeye:overlay-command' && message.command === 'open-drawer') return { kind: 'open-drawer' };
  if (message.type === 'youeye:notifications' && typeof message.unread_count === 'number' && Number.isFinite(message.unread_count)) {
    return { kind: 'unread', count: Math.max(0, Math.floor(message.unread_count)) };
  }
  return null;
}

export type ThemeMode = 'light' | 'dark' | 'system';

export type AccountMessage =
  | { kind: 'ready' }
  | { kind: 'close' }
  | { kind: 'theme'; mode: ThemeMode }
  | { kind: 'sign-out' }
  | { kind: 'open-apps' }
  | { kind: 'resize'; height: number }
  | { kind: 'unread'; count: number };

/** The account menu's message, from the dashboard and the menu's own frame; null for anything else. */
export function readAccountMessage(event: { origin: string; data: unknown }, origin: string, fromFrame: boolean): AccountMessage | null {
  if (!origin || event.origin !== origin || !fromFrame) return null;
  const data = event.data as { type?: unknown; mode?: unknown; height?: unknown; unread_count?: unknown } | null;
  if (!data || typeof data !== 'object') return null;
  switch (data.type) {
    case 'youeye:account-ready': return { kind: 'ready' };
    case 'youeye:account-close': return { kind: 'close' };
    case 'youeye:account-theme':
      return data.mode === 'light' || data.mode === 'dark' || data.mode === 'system' ? { kind: 'theme', mode: data.mode } : null;
    case 'youeye:account-sign-out': return { kind: 'sign-out' };
    case 'youeye:account-open-apps': return { kind: 'open-apps' };
    case 'youeye:resize':
      return typeof data.height === 'number' && Number.isFinite(data.height) && data.height >= 0 ? { kind: 'resize', height: Math.ceil(data.height) } : null;
    case 'youeye:notifications':
      return typeof data.unread_count === 'number' && Number.isFinite(data.unread_count)
        ? { kind: 'unread', count: Math.max(0, Math.floor(data.unread_count)) } : null;
    default: return null;
  }
}

/** Ctrl+K on Windows and Linux, Cmd+K on a Mac: the dashboard's shortcut for the drawer's search. */
export function isDrawerSearchShortcut(event: { key: string; altKey: boolean; shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }, platform: string): boolean {
  if (event.key.toLowerCase() !== 'k' || event.altKey || event.shiftKey) return false;
  return /Mac|iPhone|iPad/.test(platform) ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

/** The trigger's place, for the menu's panel to stand under it. */
export function anchorOf(element: Element | null): { top: number; right: number; bottom: number; left: number } | null {
  if (!element) return null;
  const rect = element.getBoundingClientRect();
  return { top: rect.top, right: rect.right, bottom: rect.bottom, left: rect.left };
}

export function initialsOf(name: string): string {
  return (name || '').split(/\s+/).filter(Boolean).map(part => [...part][0]).join('').toUpperCase().slice(0, 2) || '?';
}

/** The unread count as the bell's badge shows it. */
export function badgeText(count: number): string {
  return count > 99 ? '99+' : String(count);
}

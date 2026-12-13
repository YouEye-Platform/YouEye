/**
 * The app drawer's search shortcut, the same on the dashboard, in the Control Panel and inside the overlays:
 * Ctrl+K on Windows and Linux, Cmd+K on a Mac.
 */
export interface ShortcutEvent {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

export function isDrawerSearchShortcut(event: ShortcutEvent, platform?: string): boolean {
  if (event.key.toLowerCase() !== "k" || event.altKey || event.shiftKey) return false;
  const name = platform ?? (typeof navigator !== "undefined" ? navigator.platform || navigator.userAgent : "");
  const mac = /Mac|iPhone|iPad/.test(name);
  return mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

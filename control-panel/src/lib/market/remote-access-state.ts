/**
 * Whether each away-from-home app was connected at the watch's last read (remote-access-watch.ts), for the dashboard's
 * How to connect page (app-ports.ts `withConnect`). Kept apart so the manifest code needs none of the watch's imports.
 * Per process: undefined until the first read after a start.
 */

const connected = ((globalThis as unknown as { __youeyeAwayFromHome?: Map<string, boolean> }).__youeyeAwayFromHome ??= new Map());

export function remoteAccessConnected(appId: string): boolean | undefined {
  return connected.get(appId);
}

/** Record a read; returns whether it differs from the last one. */
export function setRemoteAccessConnected(appId: string, value: boolean): boolean {
  const changed = connected.get(appId) !== value;
  connected.set(appId, value);
  return changed;
}

export function forgetRemoteAccessConnected(appId: string): void {
  connected.delete(appId);
}

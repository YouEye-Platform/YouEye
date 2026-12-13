/**
 * Tells the dashboard that the person opened an app (the empty drawer suggests what the household opens most, and
 * a new app loses its New dot). Sent with sendBeacon so it never delays the open, even when the page navigates away.
 */
export function recordAppOpen(appId: string): void {
  if (typeof window === "undefined" || !appId) return;
  const url = `/api/v1/apps/${encodeURIComponent(appId)}/opened`;
  try {
    if (navigator.sendBeacon?.(url)) return;
  } catch { /* fall through to fetch */ }
  void fetch(url, { method: "POST", keepalive: true, credentials: "same-origin" }).catch(() => {});
}

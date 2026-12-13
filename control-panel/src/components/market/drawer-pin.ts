/**
 * "Pin to drawer" after an install: asks the dashboard to pin the app (or a bundle's folder) to the drawer of the
 * person who is signed in. The request names only what to pin; the Control Panel's per-person settings proxy adds who
 * is signed in, so it can never pin for anyone else.
 */

/** What to pin: one app, or the folder a Market bundle's apps arrived in. */
export type DrawerPinTarget = { appId: string } | { bundleId: string };

/** The person's own dashboard settings path for a pin, from the page it is asked on (the Market or Settings). */
export function drawerPinUrl(pathname: string): string {
  if (pathname.startsWith('/market')) return '/market/api/ui-settings/apps/drawer/pin';
  if (pathname.startsWith('/settings')) return '/settings/api/ui-settings/apps/drawer/pin';
  return '/api/ui-settings/apps/drawer/pin';
}

/** The pin request: a POST of the app's or the bundle's id, and nothing else. */
export function drawerPinRequest(target: DrawerPinTarget, pathname: string): { url: string; init: RequestInit } {
  const body = 'bundleId' in target ? { bundle_id: target.bundleId } : { app_id: target.appId };
  return {
    url: drawerPinUrl(pathname),
    init: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store' },
  };
}

/**
 * Pins it; true when the dashboard says it is on the drawer (already there counts). A refusal (nothing matched, not
 * allowed) or no answer is false.
 */
export async function pinToDrawer(
  target: DrawerPinTarget,
  pathname: string,
  send: (url: string, init: RequestInit) => Promise<Response>,
): Promise<boolean> {
  const { url, init } = drawerPinRequest(target, pathname);
  try {
    const response = await send(url, init);
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * What Drive's service worker may keep, as Settings' `src/lib/pwa-cache-policy.ts`: only files that are the same for
 * everyone — the built code and styles (their names carry their hash), the fonts, the icons and the offline page.
 * Never a page, the API (`/api/`, Recent included), a file's download, an upload or a sign-in answer (`/auth/`).
 */

/** The file names the build gives everything it may cache; anything with a query is someone's request. */
export function isPublicAsset(url: URL, origin: string): boolean {
  return url.origin === origin && !url.search &&
    (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/fonts/') || url.pathname.startsWith('/icons/') ||
      url.pathname === '/favicon.svg');
}

export function isPublicPrecache(url: URL, origin: string): boolean {
  return isPublicAsset(url, origin) || (url.origin === origin && url.pathname === OFFLINE_PAGE && !url.search);
}

export const OFFLINE_PAGE = '/offline.html';

/** The cache's name: one per build, so a new build's worker drops the old one. */
export const CACHE_PREFIX = 'drive-public-';

/** What the worker does with a request: from its cache, to the network with the offline page if that fails, or not at all. */
export function routeOf(request: { method: string; mode: string; url: string }, origin: string): 'cache' | 'page' | 'pass' {
  if (request.method !== 'GET') return 'pass';
  const url = new URL(request.url);
  // A download, a sign-in or its way back, or an open file's link can open as a page too: the worker stays out of it.
  if (url.origin !== origin || ['/api/', '/auth/', '/open/'].some(start => url.pathname.startsWith(start))) return 'pass';
  if (request.mode === 'navigate') return 'page';
  return isPublicAsset(url, origin) ? 'cache' : 'pass';
}

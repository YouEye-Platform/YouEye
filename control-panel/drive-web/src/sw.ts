/// <reference lib="webworker" />
/**
 * Drive's service worker: the installed app opens at once and says it is offline when the box can't be reached. It
 * keeps only what pwa-cache-policy allows (built code, fonts, icons, the offline page); a page always comes from the
 * box (it checks the sign-in), and the API, downloads, uploads and sign-in pass by untouched.
 */
import { CACHE_PREFIX, OFFLINE_PAGE, isPublicPrecache, routeOf } from './pwa-cache-policy';

declare const self: ServiceWorkerGlobalScope;
// The build writes the files to keep and its own version here.
declare const DRIVE_PRECACHE: string[];
declare const DRIVE_BUILD: string;

const CACHE = `${CACHE_PREFIX}${DRIVE_BUILD}`;
const origin = self.location.origin;

self.addEventListener('install', event => {
  const files = DRIVE_PRECACHE.filter(path => isPublicPrecache(new URL(path, origin), origin));
  // From the box, not from what the browser kept of them: the icons and the offline page change under the same names,
  // and the old ones would stay until the next build.
  const fresh = files.map(path => new Request(path, { cache: 'reload' }));
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(fresh)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys()
    .then(names => Promise.all(names.filter(name => name.startsWith(CACHE_PREFIX) && name !== CACHE).map(name => caches.delete(name))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', event => {
  const route = routeOf(event.request, origin);
  if (route === 'pass') return;
  if (route === 'page') {
    // As it is (a page request can't be copied with changes); the box answers pages with no-store.
    event.respondWith(fetch(event.request).catch(async () =>
      (await caches.match(OFFLINE_PAGE, { cacheName: CACHE })) ?? Response.error()));
    return;
  }
  event.respondWith(caches.open(CACHE).then(async cache => {
    const kept = await cache.match(event.request);
    if (kept) return kept;
    const answer = await fetch(event.request);
    if (answer.ok && answer.type === 'basic') await cache.put(event.request, answer.clone());
    return answer;
  }));
});

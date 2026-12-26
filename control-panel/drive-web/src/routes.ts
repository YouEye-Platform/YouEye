/** The addresses of Drive's pages. */
import type { Me } from './api';
import { editURL, textURL } from './openwith';
import { BY_ME_URL, filesURL, olderURL, WITH_ME_URL, type Route } from './views';

export function urlOf(route: Route) {
  if (route.view === 'edit') return editURL(route.path, route.app);
  if (route.view === 'text') return textURL(route.path);
  if (route.view === 'older') return olderURL(route.path, route.at);
  if (route.view === 'files') return filesURL(route.path);
  return route.view === 'with-me' ? (route.tab === 'by-me' ? BY_ME_URL : WITH_ME_URL) : `/${route.view}`;
}

/** The place a route is in: its top folder's root (files, now or as they were), else "". */
export function rootOf(route: Route) {
  return route.view === 'files' || route.view === 'older' ? route.path.split('/')[1] : '';
}

/** Shared with me, or something in it. */
export function inWithMe(me: Me, route: Route) {
  const at = rootOf(route);
  return route.view === 'with-me' || !!at && me.places.some(place => place.kind === 'with-me' && place.root === at);
}

/**
 * The server's title for the header of Settings and the Market, asked of the dashboard while the page is made, so it is
 * there from the first paint. The page waits for it only briefly; a dashboard that answers later (or not at all) costs
 * an empty space where the title goes, and the last answer stands in when there is one.
 */

import { readFile } from 'node:fs/promises';
import type { DrawnTitle } from '@youeye/branding/drawn-title';
import type { SiteNameStyle } from '@/lib/wordart-presets';

export interface HeaderBranding {
  site_name: string;
  site_name_style: SiteNameStyle | null;
  logo_url: string | null;
  /** The title drawn as outlines, for this name and style. */
  site_name_drawn?: DrawnTitle | null;
}

/** How long a page waits for its title. */
export const TITLE_WAIT_MS = 300;
const KEPT_TITLES = 100;

/** `ask` within `waitMs`, else the last answer for `key`, else null. A late answer is kept for the next page. */
export function titleReader(waitMs = TITLE_WAIT_MS) {
  const kept = new Map<string, HeaderBranding>();
  return async (key: string, ask: () => Promise<HeaderBranding>): Promise<HeaderBranding | null> => {
    const answer = (async () => {
      const title = await ask();
      kept.delete(key);
      kept.set(key, title);
      if (kept.size > KEPT_TITLES) kept.delete(kept.keys().next().value!);
      return title;
    })().catch(() => null);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => { timer = setTimeout(resolve, waitMs, null); });
    const title = await Promise.race([answer, late]);
    clearTimeout(timer);
    return title ?? kept.get(key) ?? null;
  };
}

const readTitle = titleReader();

interface HeaderPerson {
  username: string;
  isAdmin?: boolean;
  identityId?: string;
}

async function askDashboard(person: HeaderPerson, page: string): Promise<HeaderBranding> {
  const token = (await readFile('/etc/youeye/ui-bridge-token', 'utf8')).trim();
  const { CONTAINER_DOMAIN } = await import('@/lib/market/constants');
  const { getUserByUsername } = await import('@/lib/identity/store');
  const identity = person.identityId || (await getUserByUsername(person.username))?.id;
  if (!token || !identity) throw new Error('No way to ask the dashboard');
  const response = await fetch(
    `http://youeye-ui.${CONTAINER_DOMAIN}:3000/api/ui-bridge/settings/header/title?page=${encodeURIComponent(page)}`, {
      headers: {
        'X-UI-Bridge-Token': token,
        'X-YouEye-Username': person.username,
        'X-YouEye-Identity': identity,
        'X-YouEye-Is-Admin': person.isAdmin ? 'true' : 'false',
      },
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    });
  if (!response.ok) throw new Error(`The dashboard answered ${response.status}`);
  const { branding } = await response.json();
  if (typeof branding?.site_name !== 'string') throw new Error('The dashboard gave no title');
  return branding;
}

/** The setup account has no title of its own: the server's name, in the plain style. */
async function askSettings(): Promise<HeaderBranding> {
  const { settingsService } = await import('@/lib/settings');
  const config = await settingsService.getRaw() as { site_name?: string };
  return { site_name: config.site_name || '', site_name_style: null, logo_url: null };
}

/** The title for the header of `page` (its name in the person's language, shown on a box nobody named). */
export function headerBranding(person: HeaderPerson, hasUserContext: boolean, page: string): Promise<HeaderBranding | null> {
  return hasUserContext
    ? readTitle(JSON.stringify([person.identityId, person.username, page]), () => askDashboard(person, page))
    : readTitle('server', askSettings);
}

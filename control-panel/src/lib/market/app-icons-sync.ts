/**
 * The dashboard's app icons follow the Market (docs/market-format.md, `icon_dark`; docs/home.md, "App icons"). An
 * app's icon used to be copied into the dashboard at its install and never again, so a better one, or the one for dark
 * mode, needed a reinstall. Now the Control Panel sends the icons of the installed apps in one call: at its start,
 * after a Market refresh and after an app was registered. The dashboard writes only what changed.
 *
 * What an app gets:
 * - from a market: that market's icon, and its icon for dark mode or none. While the market has no dark icons at all,
 *   `tile`: the picture stands on a light tile in dark mode, so no dark logo vanishes there;
 * - from a file or a link, or with an icon the admin chose: `tile`, and the icon stays;
 * - an app its market doesn't list (any more), or whose market this box has no copy of: nothing, its icons stay.
 */
import { bodyExcerpt } from '@/lib/log';
import { installedAppIconData, MAX_ICON_BYTES } from './app-icon';
import { darkIconOf, fileHashOf, hasDarkIcons, type MarketIndexEntry } from './market-format';
import { OFFICIAL_MARKET_SOURCE_ID } from './source';
import type { InstallMetadata } from './types';

/** `tile`: the light picture on a light tile in dark mode. */
export const DARK_TILE = 'tile';

type IconedInstall = Pick<InstallMetadata, 'appId' | 'sourceId' | 'customIcon'>;

/** Where an installed app's icons come from: market pictures (`h/files/…`), or only the light tile. */
export interface InstalledAppIcons {
  sourceId?: string;
  icon?: string;
  /** A market picture, `tile`, or null: the icon as it is. */
  dark: string | null;
}

/** The icons of one installed app; null leaves the ones it has. `index` is its market's, null when the box has none. */
export function installedAppIcons(app: IconedInstall, index: { apps: readonly MarketIndexEntry[] } | null): InstalledAppIcons | null {
  if (app.customIcon || /^(direct|file):/.test(app.sourceId ?? '')) return { dark: DARK_TILE };
  const entry = index?.apps.find((candidate) => candidate.id === app.appId);
  if (!index || !entry?.icon) return null;
  return { sourceId: app.sourceId ?? OFFICIAL_MARKET_SOURCE_ID, icon: entry.icon, dark: darkIconOf(entry, hasDarkIcons(index)) ?? null };
}

/** The icons of the installed apps, from the box's copies of their markets (never asks the network). */
export async function iconsOfInstalled(apps: readonly IconedInstall[]): Promise<Map<string, InstalledAppIcons>> {
  const [{ getConfiguredMarketSources, marketSourceRefusal }, { readAcceptedMarket }] = await Promise.all([import('./source'), import('./market-store')]);
  const sources = await getConfiguredMarketSources();
  const indexes = new Map<string, { apps: readonly MarketIndexEntry[] } | null>();
  const found = new Map<string, InstalledAppIcons>();
  for (const app of apps) {
    const sourceId = app.sourceId ?? OFFICIAL_MARKET_SOURCE_ID;
    if (!indexes.has(sourceId)) {
      const source = sources.find((candidate) => candidate.id === sourceId);
      indexes.set(sourceId, source && !marketSourceRefusal(source) ? (await readAcceptedMarket(source).catch(() => null))?.index ?? null : null);
    }
    const icons = installedAppIcons(app, indexes.get(sourceId) ?? null);
    if (icons) found.set(app.appId, icons);
  }
  return found;
}

/** `iconsOfInstalled`'s answer as `MarketApp.iconDarkUrl` says it; an app without one was checked by nobody. */
export function darkIconAddress(icons: InstalledAppIcons | undefined): string | undefined {
  if (!icons) return DARK_TILE;
  const { dark, sourceId } = icons;
  return dark && dark !== DARK_TILE && sourceId ? `/api/market/image?source=${encodeURIComponent(sourceId)}&file=${encodeURIComponent(dark)}` : dark ?? undefined;
}

/** What `POST /api/v1/apps/icons` takes for an app; a key left out keeps what the dashboard has. */
export interface AppIconsUpdate { id: string; icon?: string; icon_dark?: string | null }

export interface AppIconsSyncDeps {
  apps(): Promise<readonly IconedInstall[]>;
  icons(apps: readonly IconedInstall[]): Promise<Map<string, InstalledAppIcons>>;
  /** A picture of a market; null when it gives none now. */
  picture(sourceId: string, file: string): Promise<Buffer | null>;
  send(apps: AppIconsUpdate[]): Promise<void>;
}

/** A market picture as the dashboard stores it; undefined when it can't be read now, null when it never fits. */
async function dataURL(deps: AppIconsSyncDeps, sourceId: string, file: string): Promise<string | null | undefined> {
  const named = fileHashOf(file);
  const bytes = named ? await deps.picture(sourceId, file).catch(() => null) : null;
  if (named && !bytes) return undefined;
  if (!named || !bytes || bytes.length === 0 || bytes.length > MAX_ICON_BYTES) return null;
  const url = `data:${named.contentType};base64,${bytes.toString('base64')}`;
  return installedAppIconData(url) ? url : null;
}

/**
 * One pass. `last` is what the pass before sent (`key`): the same icons are not read and sent again. `complete` is
 * false when a picture could not be read; that app keeps what it has until a later pass.
 */
export async function syncAppIcons(deps: AppIconsSyncDeps, last: string | null = null): Promise<{ key: string; complete: boolean; sent: number }> {
  const installed = await deps.apps();
  const wanted = await deps.icons(installed);
  const key = JSON.stringify([...wanted].sort(([a], [b]) => (a < b ? -1 : 1)));
  if (key === last) return { key, complete: true, sent: 0 };
  const updates: AppIconsUpdate[] = [];
  let complete = true;
  for (const [id, { sourceId, icon: file, dark }] of wanted) {
    if (!sourceId || !file) { updates.push({ id, icon_dark: dark }); continue; }
    const icon = await dataURL(deps, sourceId, file);
    const iconDark = dark === null || dark === DARK_TILE ? dark : await dataURL(deps, sourceId, dark);
    // Both or neither: a new icon with the old one's dark picture would be two different logos.
    if (icon === undefined || iconDark === undefined) { complete = false; continue; }
    if (icon === null) continue;
    updates.push({ id, icon, icon_dark: dark === null ? null : iconDark ?? DARK_TILE });
  }
  if (updates.length > 0) await deps.send(updates);
  return { key, complete, sent: updates.length };
}

/** The most characters of pictures in one call, well under what the dashboard takes (its body limit is about 21 MB). */
const CALL_MAX = 8 * 1024 * 1024;

/** The apps in calls of at most `max` characters of pictures (a single app always fits: two pictures of 512 KB). */
export function iconCalls(apps: readonly AppIconsUpdate[], max = CALL_MAX): AppIconsUpdate[][] {
  const calls: AppIconsUpdate[][] = [];
  let size = Infinity;
  for (const app of apps) {
    const length = (app.icon?.length ?? 0) + (app.icon_dark?.length ?? 0);
    if (size + length > max) { calls.push([]); size = 0; }
    calls[calls.length - 1].push(app);
    size += length;
  }
  return calls;
}

async function postToDashboard(all: AppIconsUpdate[]): Promise<void> {
  const [{ getContainerIP }, { readFile }] = await Promise.all([import('@/lib/incus/container-ip'), import('fs/promises')]);
  const address = await getContainerIP('youeye-ui');
  const token = (await readFile('/etc/youeye/ui-bridge-token', 'utf-8').catch(() => '')).trim();
  if (!address || !token) throw new Error('the dashboard or its bridge token is not there');
  for (const apps of iconCalls(all)) {
    const response = await fetch(`http://${address}:3000/api/v1/apps/icons`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-UI-Bridge-Token': token },
      body: JSON.stringify({ apps }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`${response.status} ${bodyExcerpt(await response.text().catch(() => ''))}`);
  }
}

const box: AppIconsSyncDeps = {
  apps: async () => (await import('./metadata')).listReadableInstalledApps(),
  icons: iconsOfInstalled,
  picture: async (sourceId, file) => (await import('./market-store')).readInstallIconPicture(sourceId, file),
  send: postToDashboard,
};

/** Several changes together make one pass. */
const AFTER_MS = 3_000;
/** After a pass that failed or lacked a picture (the dashboard is starting, the market is busy). */
const RETRY_MS = 60_000;
const RETRIES = 10;

interface SyncState { started: boolean; running: boolean; again: boolean; last: string | null; failures: number; timer: ReturnType<typeof setTimeout> | null }
// On globalThis: installs run in route bundles, the start in the instrumentation hook's.
const STATE = Symbol.for('youeye.app-icons-sync');
function syncState(): SyncState {
  const global = globalThis as unknown as Record<symbol, SyncState | undefined>;
  return global[STATE] ??= { started: false, running: false, again: false, last: null, failures: 0, timer: null };
}

function schedule(ms: number): void {
  const state = syncState();
  if (state.timer) clearTimeout(state.timer);
  state.timer = setTimeout(() => { state.timer = null; void pass(); }, ms);
  state.timer.unref?.();
}

async function pass(): Promise<void> {
  const state = syncState();
  if (state.running) { state.again = true; return; }
  state.running = true;
  const last = state.last;
  let complete = false;
  try {
    const result = await syncAppIcons(box, last);
    complete = result.complete;
    // An app registered meanwhile (`last` was cleared): the next pass sends everything again.
    if (complete && !state.again) state.last = result.key;
  } catch (error) {
    console.warn(`[market] The app icons could not be sent to the dashboard: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    state.running = false;
  }
  state.failures = complete ? 0 : state.failures + 1;
  if (state.again) { state.again = false; schedule(AFTER_MS); }
  else if (!complete && state.failures <= RETRIES) schedule(RETRY_MS);
}

/**
 * The icons may have changed. After a Market refresh a pass sends them only when they did; `registered` says the
 * dashboard wrote an app's row itself (an install, a repair, a restored database), so everything is sent again.
 */
export function requestAppIconsSync(options: { registered?: boolean } = {}): void {
  const state = syncState();
  if (options.registered) state.last = null;
  if (!state.started) return;
  state.failures = 0;
  if (state.running) state.again = true;
  else schedule(AFTER_MS);
}

/** Once per Control Panel start. */
export function startAppIconsSync(): void {
  const state = syncState();
  if (state.started) return;
  state.started = true;
  schedule(AFTER_MS);
}

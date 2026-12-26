/**
 * The apps a new owner may pick while the box sets itself up ("Setting up your home"): six everyday groups of popular
 * Market apps, each said by what it does. The words are the Control Panel's own messages (`starterApps.groups.<group>`
 * and `starterApps.apps.<key>`, five languages); the Market gives each app's name and icon. The list lives here, not
 * in the Market catalog: a new manifest field would be refused by boxes older than it.
 *
 * Only apps whose install asks nothing are listed: an install from setup has nobody to answer a question, and it
 * runs as the owner once the box is ready (`app-picks.ts`). `installQuestion` says why an app can't be offered;
 * `tests/setup-starter-apps.test.ts` and `scripts/check-starter-apps.ts` keep the list to such apps.
 */
import { darkIconOf, hasDarkIcons, type MarketIndexEntry } from '@/lib/market/market-format';
import type { HouseholdFolderView } from '@/lib/market/household-lines';
import type { AppManifest } from '@/lib/market/types';
import { starterAppMessageKey } from './app-picks-view';

export interface StarterGroup {
  /** Its message key: `starterApps.groups.<id>`. */
  id: string;
  /** Market app ids, in the order the group shows them. */
  apps: readonly string[];
}

export const STARTER_GROUPS: readonly StarterGroup[] = [
  { id: 'photos', apps: ['immich'] },
  { id: 'watch', apps: ['jellyfin', 'navidrome', 'audiobookshelf', 'kavita'] },
  { id: 'files', apps: ['nextcloud', 'paperless-ngx', 'stirling-pdf'] },
  { id: 'privacy', apps: ['vaultwarden', 'searxng'] },
  { id: 'home', apps: ['mealie', 'actual-budget', 'homebox', 'vikunja', 'trek'] },
  { id: 'news', apps: ['freshrss', 'wallabag'] },
];

/** Every starter app id, in list order. */
export const STARTER_APP_IDS: readonly string[] = STARTER_GROUPS.flatMap((group) => group.apps);

export function isStarterApp(id: unknown): id is string {
  return typeof id === 'string' && STARTER_APP_IDS.includes(id);
}

/** An app's message key under `starterApps.apps` (message keys hold no dashes): `paperless-ngx` → `paperlessNgx`. */
export { starterAppMessageKey };

/** The longest "what it does" line in English, so it fits one row on a phone. */
export const STARTER_LINE_MAX = 70;

/**
 * Why installing this app would ask something or need something else, or null when it asks nothing: a sign-in the
 * owner chooses, a value only they have, YouEye AI, a GPU or a VPN service. Optional choices (a USB device, an
 * optional input, the GPU when the app can do without) are left at their defaults.
 */
export function installQuestion(manifest: Pick<AppManifest, 'credentials' | 'inputs' | 'capabilities' | 'containers'>): string | null {
  if ((manifest.credentials ?? []).some((entry) => entry.choose)) return 'its install asks for a user name or password (credentials choose)';
  const required = (manifest.inputs ?? []).filter((input) => input.required);
  if (required.length) return `its install asks for ${required.map((input) => input.name).join(', ')} (a required input)`;
  if (manifest.capabilities?.ai_api) return 'it uses YouEye AI, which may not have a model yet (ai)';
  if (manifest.capabilities?.remote_access) return 'it connects to a VPN service that needs its own account (remote_access)';
  if ((manifest.containers ?? []).some((container) => container.gpu?.need === 'required')) return 'it needs a GPU (gpu need: required)';
  return null;
}

/** The parts of the box's copy of the official Market the list needs (`readStarterMarket`). */
export interface StarterMarket {
  /** The index's apps. */
  apps: readonly Pick<MarketIndexEntry, 'id' | 'name' | 'icon' | 'icon_dark'>[];
  /** The ids of the Market's bundles (install-and-wire recipes; never offered here). */
  bundles: readonly string[];
  /** An app's manifest as an install reads it; throws when this box can't use it (too new, broken). */
  manifest(appId: string): Promise<AppManifest>;
  /** What the app would see of this box's household folders, and why the box would refuse it; null: it uses none. */
  folders(manifest: AppManifest): Promise<StarterFolders & { problems: string[] } | null>;
}

/** The household folders an app will see once installed, for the picker's lines. */
export interface StarterFolders {
  view: HouseholdFolderView;
  /** It may reach the internet: with a folder of a private space, the screen says so. */
  internet: boolean;
}

export interface StarterApp {
  id: string;
  /** The app's name as the Market gives it. */
  name: string;
  /** Its picture in the Market (`h/files/…`), when it has one. */
  icon?: string;
  /** The same for dark mode, or `tile` (the picture on a light tile there); absent, the picture as it is. */
  iconDark?: string;
  /** What it will see of the household folders; missing when it uses none. */
  folders?: StarterFolders;
}

export interface StarterAppGroup {
  id: string;
  apps: StarterApp[];
}

export type StarterList = { groups: StarterAppGroup[]; reason?: undefined } | { groups: []; reason: string };

/** Why an app of the list is not offered, for the log (the screen just leaves it out). */
export type StarterSkip = { appId: string; reason: string };

/**
 * The groups with the apps the Market lists and this box can install without a question, in list order, each with the
 * household folders it will see (an app whose folders this box would refuse is left out); a group left empty goes.
 * When the Market can't be read: no groups, and the reason.
 */
export async function starterApps(read: () => Promise<StarterMarket>, onSkip: (skip: StarterSkip) => void = () => {}): Promise<StarterList> {
  let market: StarterMarket;
  try {
    market = await read();
  } catch (error) {
    return { groups: [], reason: error instanceof Error && error.message ? error.message : 'The Market could not be read' };
  }
  const entries = new Map(market.apps.map((entry) => [entry.id, entry]));
  const bundles = new Set(market.bundles);
  const offered = await Promise.all(STARTER_APP_IDS.map(async (appId): Promise<StarterApp | null> => {
    const skip = (reason: string) => { onSkip({ appId, reason }); return null; };
    if (bundles.has(appId)) return skip('it is a bundle, not an app');
    const entry = entries.get(appId);
    if (!entry) return skip('the Market does not list it');
    let manifest: AppManifest;
    try {
      manifest = await market.manifest(appId);
    } catch (error) {
      return skip(error instanceof Error ? error.message : 'its manifest could not be read');
    }
    const question = installQuestion(manifest);
    if (question) return skip(question);
    let folders: Awaited<ReturnType<StarterMarket['folders']>>;
    try {
      folders = await market.folders(manifest);
    } catch (error) {
      return skip(`its household folders could not be read: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
    if (folders?.problems.length) return skip(folders.problems.join(' '));
    const dark = darkIconOf(entry, hasDarkIcons(market));
    return {
      id: appId, name: entry.name, ...(entry.icon ? { icon: entry.icon, ...(dark ? { iconDark: dark } : {}) } : {}),
      ...(folders ? { folders: { view: folders.view, internet: folders.internet } } : {}),
    };
  }));
  const byId = new Map(offered.filter((app): app is StarterApp => app !== null).map((app) => [app.id, app]));
  const groups = STARTER_GROUPS
    .map((group) => ({ id: group.id, apps: group.apps.flatMap((appId) => byId.get(appId) ?? []) }))
    .filter((group) => group.apps.length > 0);
  return { groups };
}

/** The box's copy of the official Market, as the list reads it. */
export async function readStarterMarket(): Promise<StarterMarket> {
  const [{ readOfficialMarketApps }, { previewBundleFolders }, { OFFICIAL_MARKET_SOURCE_ID }] = await Promise.all([
    import('@/lib/market/catalog'), import('@/lib/market/household-folders'), import('@/lib/market/source'),
  ]);
  return {
    ...await readOfficialMarketApps(),
    // Each app by itself, as the install of one app looks at it.
    folders: async (manifest) => (await previewBundleFolders([{ manifest, sourceId: OFFICIAL_MARKET_SOURCE_ID }]))[0] ?? null,
  };
}

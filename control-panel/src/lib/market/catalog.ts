/**
 * The Market as the rest of the Control Panel reads it: apps, categories, curation and bundles of the box's markets.
 *
 * Every market, the official one included, is a folder of static files at an HTTPS address (`youeye.market.v1`,
 * market-format.ts). The box keeps an accepted copy of each (market-store.ts); this module reads that copy and
 * never the network itself. The store refreshes a market at most every five minutes in the background; a reader
 * waits only when the store is still empty or right after `clearCatalogCache()` (an explicit "check for updates"),
 * and then 20 seconds at most (`MARKET_READER_WAIT_MS`): a market that is slow to answer delays no listing longer.
 *
 * - An app is an index entry plus its bundle: the text of `youeye-app.yaml` and of its setup files, parsed strictly
 *   with the one app-format parser, and the hashed paths of its pictures. Its kind is `container` (OCI images pinned
 *   by digest) or `native` (a Node.js app whose `standalone.tar` the manifest pins by `source.package`). Any market,
 *   official or custom, may offer both (0.6.20); before 0.6.20 native apps came from the box's channel index.
 *   A `native` id list an older index still carries is ignored.
 * - An entry this box cannot use (its `requires.youeye` is above the box, or its kind is unknown) is listed as
 *   "needs a newer YouEye" from the index alone; its bundle is never parsed, and installing it is refused.
 * - A market never supplies the core containers (Caddy, PostgreSQL, Pi-hole): their images are pinned in
 *   lib/infrastructure/system-images.
 */

import { loadApp } from './app-format/compile';
import { AppFormatError, parseBundle } from './app-format/parse';
import { minimumYouEye, youeyeRequirementProblem } from './app-format/requires';
import { compareLines, displayRelease, parseReleaseVersion } from '../version';
import { describeReleaseError } from '../releases/channel-index';
import { darkIconOf, hasDarkIcons, isKnownAppKind, requiredYouEye, type MarketAppBundle, type MarketIndexEntry } from './market-format';
import { popularityOf } from './popularity-view';
import { currentMarket, requestMarketRefresh, type AcceptedMarket } from './market-store';
import { nativePackageOf } from './native-artifact';
import type { CatalogWarning } from './partial-catalog';
import { EMPTY_DICTIONARY, mergedDictionary, type HouseholdDictionary } from './household-dictionary';
import { gateOnlyReason, recordedGateBypass } from './public-access';
import { usbSlots } from './usb-devices';
import { appNeedsGpu, appUsesGpu, gpuHeldByMemory, gpuUses } from './gpu';
import { inputPrompt } from './app-format/inputs';
import { signInPrompt, type SignInPrompt } from './app-format/sign-in';
import { signsOutWithAccount } from './signs-out';
import { appAIJobs } from './ai-jobs';
import type { AppManifest, Catalog, CatalogEntry, MarketApp, MarketBundle, MarketCategory, MarketCuration } from './types';
import {
  getConfiguredMarketSources, getMarketSources, isOfficialMarketSource, marketSourceRefusal, officialMarketSource,
  OFFICIAL_MARKET_SOURCE_ID, sourceTakesPublicAccess, usableMarketSource, type MarketSource,
} from './source';

/** The address of a market picture on this box (`/api/market/image` serves only paths an accepted market names). */
export const marketImageURL = (sourceId: string, file: string) =>
  `/api/market/image?source=${encodeURIComponent(sourceId)}&file=${encodeURIComponent(file)}`;

/**
 * Where an app's manifest came from, as an install records it (`manifestPath`, `manifestRepo`, `manifestBranch`,
 * `manifestDigest`).
 */
export interface ManifestReference {
  /**
   * `apps/<id>/youeye-app.yaml`. (Native apps installed before 0.6.20 recorded `youeye-app.yaml` of their channel
   * release until they move to their market, see update-native-move.ts.)
   */
  path: string;
  /** The market's address. */
  repo: string;
  /** The commit of the market it was read at. */
  branch: string;
  /** The manifest's frozen digest (app-format/digest.ts): the same for the same manifest and setup files, whatever carried them. */
  digest: string;
  /** A native app: SHA-256 of its package (`source.package`), the build it names, whatever version it is called. */
  artifactSHA256?: string;
}

export interface ManifestFetchResult {
  manifest: AppManifest;
  reference: ManifestReference;
}

export interface ResolvedCatalogApp extends ManifestFetchResult {
  source: MarketSource;
  entry: CatalogEntry;
  /** The accepted market state's `sequence` (its commit time in seconds): when the box first saw a version. */
  sequence?: number;
}

/**
 * This box cannot use the app: it needs a newer YouEye (`requires.youeye` above the box, or a kind this YouEye does
 * not know). The message is safe to show.
 */
export class MarketAppUnavailableError extends Error {
  readonly code = 'requires-newer-youeye' as const;
  constructor(
    message: string,
    /** The YouEye version the app needs (X.Y.Z), when the market states one above the box. */
    readonly needsYouEye?: string,
    /** The version the market offers. */
    readonly version?: string,
  ) {
    super(message);
    this.name = 'MarketAppUnavailableError';
  }
}

export function isMarketAppUnavailable(error: unknown): error is MarketAppUnavailableError {
  return error instanceof Error && error.name === 'MarketAppUnavailableError';
}

/** The official source as configured (it may be turned off), or its defaults. Never a custom market. */
async function officialSource(): Promise<MarketSource> {
  return (await getConfiguredMarketSources()).find(isOfficialMarketSource) ?? officialMarketSource();
}

/** The version of YouEye on this box; null when Spine cannot say (then nothing is held back for its requirement here). */
async function boxVersion(): Promise<string | null> {
  try {
    const { getPlatformContext } = await import('./platform-env');
    const version = (await getPlatformContext()).version;
    return version && version !== '0.0.0' ? version : null;
  } catch {
    return null;
  }
}

// ─── Catalog ──────────────────────────────────────────────

function catalogOf(accepted: AcceptedMarket): Catalog {
  const apps: CatalogEntry[] = accepted.index.apps.map((entry) => ({
    id: entry.id, integration: entry.kind === 'native' ? 'native' : 'basic', path: `apps/${entry.id}`,
  }));
  const curation = accepted.index.curation;
  return {
    apps: apps.sort((a, b) => a.id.localeCompare(b.id)),
    bundles: accepted.index.bundles.map((bundle) => bundle.id),
    categories: accepted.index.categories.map((category) => ({ ...category })),
    curation: curation ? {
      spotlight: curation.spotlight ? { title: curation.spotlight.title, apps: [...curation.spotlight.apps] } : undefined,
      collections: (curation.collections ?? []).map((collection) => ({ ...collection, apps: [...collection.apps] })),
    } : undefined,
  };
}

/** The catalog of a source (the official Market when none is given), from its store. */
export async function fetchCatalog(marketSource?: MarketSource): Promise<Catalog> {
  const source = marketSource ?? await officialSource();
  return catalogOf(await currentMarket(source));
}

// ─── Manifests ────────────────────────────────────────────

/** Why this box cannot use an index entry, or null when it can. */
function entryBlock(entry: MarketIndexEntry, version: string | null): MarketAppUnavailableError | null {
  const problem = version ? youeyeRequirementProblem(entry.requires, version) : null;
  if (!isKnownAppKind(entry.kind)) {
    return new MarketAppUnavailableError(problem ?? `${entry.name} needs a newer YouEye than this box runs.`,
      problem ? requiredYouEye(entry) ?? undefined : undefined, entry.version);
  }
  return problem ? new MarketAppUnavailableError(problem, requiredYouEye(entry) ?? undefined, entry.version) : null;
}

/**
 * A manifest this box's build refuses, from an entry that asks for the box's own line, on a pre-release box
 * (`X.Y.Z-dev.N`, `-alpha.N`, `-beta.N`): written for a later build of the same line (a field the line adds later),
 * not a broken one. Null for anything else: on a box with the line's final release no later build of its line exists,
 * and an entry without `requires`, or whose requirement is below the box's line, keeps its format error. The line
 * decides which builds are the same: builds are promoted without rebuilding, so labels never order them.
 */
function newerBuildBlock(entry: MarketIndexEntry, version: string | null): MarketAppUnavailableError | null {
  const release = version ? parseReleaseVersion(version) : null;
  if (!release || !release.token || !entry.requires) return null;
  const line = release.core.join('.');
  try {
    if (compareLines(minimumYouEye(entry.requires.youeye), line) !== 0) return null;
  } catch {
    return null;
  }
  return new MarketAppUnavailableError(`This app needs a newer build of YouEye ${displayRelease(line)} than this box runs (${displayRelease(version ?? '')}).`,
    line, entry.version);
}

/**
 * Point the listing icon and screenshots at this box's image route. A manifest names its pictures by their file
 * names in the app folder; the bundle's `files` map gives each its hashed path in the market.
 */
function resolveManifestPaths(manifest: AppManifest, source: MarketSource, files: MarketAppBundle['files']): void {
  const address = (name: string | undefined) => {
    const hashed = name ? files?.[name] : undefined;
    return hashed ? marketImageURL(source.id, hashed) : undefined;
  };
  manifest.metadata.iconUrl = address(manifest.metadata.iconUrl);
  if (manifest.detail) {
    manifest.detail.screenshots = manifest.detail.screenshots.flatMap((screenshot) => {
      const url = address(screenshot.path);
      return url ? [{ ...screenshot, path: url }] : [];
    });
  }
}

/** Compiled manifests by source, address, entry id and bundle hash (parsing 35 manifests on every listing call is not free). */
const MANIFESTS = Symbol.for('youeye.market-compiled-manifests');
const manifestHolder = globalThis as typeof globalThis & { [MANIFESTS]?: Map<string, AppManifest> };
const compiledManifests = manifestHolder[MANIFESTS] ??= new Map();
const MAX_COMPILED_MANIFESTS = 2000;
/** Bundles already logged as written for a newer build of the box's line (`newerBuildBlock`). */
const newerBuildLogged = new Set<string>();

/**
 * The app of an index entry, from its stored bundle, parsed strictly. Throws `MarketAppUnavailableError` for an entry
 * this box cannot use: one that asks for a later line, or a manifest a later build of the box's own line reads.
 */
function manifestOfEntry(accepted: AcceptedMarket, source: MarketSource, entry: MarketIndexEntry, version: string | null): ManifestFetchResult {
  const blocked = entryBlock(entry, version);
  if (blocked) throw blocked;
  if (!entry.bundle) throw new Error('the market lists no bundle for it');
  const stored = accepted.bundles.get(entry.id);
  if (!stored) throw new Error('its bundle is missing from this box\'s copy of the market');
  if (!stored.ok) throw new Error(stored.reason);
  // The same bundle bytes under two entries are two compilations: what is kept belongs to one entry id.
  const key = `${source.id}\0${accepted.address}\0${entry.id}\0${entry.bundle.sha256}`;
  let manifest = compiledManifests.get(key);
  if (!manifest) {
    // Bundles name setup files by their file name; the parser knows them as `setup/<file name>`. Every file is
    // passed, so a file the app does not name is refused.
    const setups = Object.fromEntries(Object.entries(stored.bundle.setups ?? {}).map(([name, text]) => [`setup/${name}`, text]));
    try {
      manifest = loadApp({ manifest: stored.bundle.manifest, setups }, { market: true });
    } catch (error) {
      const newer = error instanceof AppFormatError ? newerBuildBlock(entry, version) : null;
      if (!newer) throw error;
      // The parser's own words stay in the journal (once per bundle): a manifest that is broken rather than newer is
      // found there.
      if (!newerBuildLogged.has(key)) {
        if (newerBuildLogged.size >= MAX_COMPILED_MANIFESTS) newerBuildLogged.clear();
        newerBuildLogged.add(key);
        console.warn(`[market] ${source.id}/${entry.id}: held back for a newer build of YouEye ${newer.needsYouEye}: ${(error as Error).message}`);
      }
      throw newer;
    }
    resolveManifestPaths(manifest, source, stored.bundle.files);
    if (compiledManifests.size >= MAX_COMPILED_MANIFESTS) compiledManifests.clear();
    compiledManifests.set(key, manifest);
  }
  // Checked for every answer, kept or just compiled: an entry never resolves to the manifest of another app, and its
  // kind is what the manifest is (a container entry never installs a native app, nor the other way round).
  if (manifest.metadata.id !== entry.id) throw new Error(`its bundle holds app "${manifest.metadata.id}"`);
  const kind = manifest.integration === 'native' ? 'native' : 'container';
  if (entry.kind !== kind) throw new Error(`the index lists it as a ${entry.kind} app, but its manifest is a ${kind} app`);
  const pkg = nativePackageOf(manifest);
  return {
    manifest: structuredClone(manifest),
    reference: {
      path: `apps/${entry.id}/youeye-app.yaml`,
      repo: accepted.address,
      branch: accepted.pointer.commit ?? '',
      digest: manifest.frozen!.digest,
      ...(pkg ? { artifactSHA256: pkg.sha256 } : {}),
    },
  };
}

async function manifestOfApp(accepted: AcceptedMarket, source: MarketSource, appId: string): Promise<(ManifestFetchResult & { entry: CatalogEntry }) | null> {
  const entry = accepted.index.apps.find((candidate) => candidate.id === appId);
  if (!entry) return null;
  return {
    ...manifestOfEntry(accepted, source, entry, await boxVersion()),
    entry: { id: appId, integration: entry.kind === 'native' ? 'native' : 'basic', path: `apps/${appId}` },
  };
}

/**
 * The box's accepted copy of the official Market for the setup's starter list (`lib/setup/starter-apps.ts`): its
 * apps, its bundles' ids, and an app's manifest as an install reads it (refused when this box can't use it).
 */
export async function readOfficialMarketApps(): Promise<{
  apps: MarketIndexEntry[]; bundles: string[]; manifest(appId: string): Promise<AppManifest>;
}> {
  const source = await officialSource();
  const accepted = await currentMarket(source);
  const version = await boxVersion();
  return {
    apps: accepted.index.apps,
    bundles: accepted.index.bundles.map((bundle) => bundle.id),
    async manifest(appId) {
      const entry = accepted.index.apps.find((candidate) => candidate.id === appId);
      if (!entry) throw new Error('the market does not list it');
      return manifestOfEntry(accepted, source, entry, version).manifest;
    },
  };
}

/** An app as the dashboard's install row draws it: the official Market's pictures (`h/files/…`) and its category. */
export async function officialMarketIcon(appId: string): Promise<{ icon?: string; dark?: string; category?: string } | null> {
  const { index } = await currentMarket(await officialSource());
  const entry = index.apps.find((candidate) => candidate.id === appId);
  return entry ? { icon: entry.icon, dark: darkIconOf(entry, hasDarkIcons(index)), category: entry.category } : null;
}

/** An app by id from the official Market (for display; installs and updates use `resolveCatalogApp`). */
export async function fetchManifest(appId: string): Promise<AppManifest> {
  const source = await officialSource();
  const found = await manifestOfApp(await currentMarket(source), source, appId);
  if (!found) throw new Error(`App "${appId}" not found in catalog`);
  return found.manifest;
}

/**
 * An app's manifest from one named Market source (the official Market when none is named). Used when the same app
 * id exists in several sources and the reader must follow the one the user chose.
 */
export async function fetchManifestFromSource(appId: string, sourceId?: string): Promise<AppManifest> {
  if (!sourceId) return fetchManifest(appId);
  const source = (await getMarketSources()).find((candidate) => candidate.id === sourceId);
  if (!source) throw new Error(`Market source "${sourceId}" not found`);
  const found = await manifestOfApp(await currentMarket(source), source, appId);
  if (!found) throw new Error(`App "${appId}" not found in Market source "${sourceId}"`);
  return found.manifest;
}

/**
 * Resolve an app for an install or update from exactly one Market source: the one named (an install's choice, or
 * the source recorded for an installed app), else the official Market. Never another source, and never one the owner
 * has not accepted (`marketSourceRefusal`; the error is a `MarketSourceConsentError`). An app this box cannot use is
 * refused with `MarketAppUnavailableError`.
 */
export async function resolveCatalogApp(appId: string, sourceId?: string | null): Promise<ResolvedCatalogApp> {
  const source = await usableMarketSource(sourceId);
  const fail = (reason: string) => new Error(`App "${appId}" could not be resolved from Market source "${source.id}" (${reason})`);

  let accepted: AcceptedMarket;
  try {
    accepted = await currentMarket(source);
  } catch (error) {
    throw fail(`catalog could not be loaded: ${error instanceof Error ? error.message : String(error)}`);
  }
  let found: Awaited<ReturnType<typeof manifestOfApp>>;
  try {
    found = await manifestOfApp(accepted, source, appId);
  } catch (error) {
    if (isMarketAppUnavailable(error)) throw error;
    throw fail(`app manifest could not be loaded: ${describeReleaseError(error)}`);
  }
  if (!found) throw fail('app is not present');
  return { source, ...found, sequence: accepted.pointer.sequence };
}

// ─── MarketApp Conversion ─────────────────────────────────

/** The install-time "YouEye ID sign-in" toggle of an app whose SSO needs a setup file. */
function getDisplayIntegrations(manifest: AppManifest): NonNullable<MarketApp['integrations']> {
  if (!manifest.sso || !manifest.setups.some((setup) => setup.for === 'sso')) return [];
  return [{
    id: 'youeye-id',
    name: 'Identity Sign-In',
    description: 'Configure this app to use the identity provider after the base app is installed.',
    type: 'identity',
    recommended: true,
    installByDefault: true,
    required: false,
    permissions: ['identity:oauth-client:create'],
  }];
}

/** The fields every listed app of a source carries, installable or not. */
function sourceFields(source: MarketSource | undefined, appId: string) {
  return {
    catalogKey: source ? `${source.id}:app:${appId}` : undefined,
    itemKind: 'app' as const,
    sourceId: source?.id,
    sourceName: source?.name,
    sourceRepoUrl: source?.url || undefined,
    // Listed, but refused for install until the owner accepts the source.
    ...(source && marketSourceRefusal(source)?.code === 'source-not-accepted' ? { sourceNotAccepted: true as const } : {}),
  };
}

export function manifestToMarketApp(manifest: AppManifest, source?: MarketSource, reference?: ManifestReference): MarketApp {
  const hasNotificationSurface = manifest.surfaces.some(
    (surface) => surface.kind === 'notification' && surface.placement === 'notification-center'
  );
  const capabilities = manifest.capabilities || hasNotificationSurface ? {
    widgets: manifest.capabilities?.widgets,
    notifications: manifest.capabilities?.notifications || (hasNotificationSurface ? true : undefined),
    smtp: manifest.capabilities?.smtp,
    ai_api: manifest.capabilities?.ai_api,
    link_handlers: manifest.capabilities?.link_handlers,
  } : undefined;

  return {
    id: manifest.metadata.id,
    ...sourceFields(source, manifest.metadata.id),
    manifestPath: reference?.path,
    manifestRepo: reference?.repo,
    manifestBranch: reference?.branch,
    manifestDigest: reference?.digest,
    name: manifest.metadata.name,
    description: manifest.metadata.description,
    icon: manifest.metadata.icon,
    iconUrl: manifest.metadata.iconUrl,
    category: manifest.metadata.category,
    integration: manifest.integration,
    version: manifest.version,
    requiresYouEye: manifest.requires?.youeye,
    defaultSubdomain: manifest.metadata.defaultSubdomain,
    supportsSSO: !!manifest.sso,
    signsOutWithAccount: signsOutWithAccount(manifest),
    website: manifest.metadata.website,
    developer: manifest.metadata.developer,
    license: manifest.metadata.license,
    sourceCode: manifest.metadata.sourceCode,
    support: manifest.metadata.support,
    docs: manifest.metadata.docs,
    tagline: manifest.metadata.tagline,
    tags: manifest.metadata.tags,
    detail: manifest.detail ? {
      longDescription: manifest.detail.longDescription,
      releaseNotes: manifest.detail.releaseNotes,
      screenshots: manifest.detail.screenshots.map((s) => ({
        url: s.path,
        caption: s.caption,
      })),
    } : undefined,
    ...(manifest.capabilities?.ai_api ? { aiJobs: appAIJobs(manifest) } : {}),
    setups: manifest.setups.map((setup) => ({ name: setup.name, for: setup.for })),
    integrations: getDisplayIntegrations(manifest),
    forwardAuth: manifest.forwardAuth,
    // Every market's listing may default an app to public access, an added market's as the official one's.
    publicAccess: sourceTakesPublicAccess(source?.id) ? manifest.publicAccess : undefined,
    gateOnly: gateOnlyReason(manifest, sourceTakesPublicAccess(source?.id)) ?? undefined,
    ...(recordedGateBypass(manifest, sourceTakesPublicAccess(source?.id)) ? { youeyeSignIn: true as const } : {}),
    // The home network and USB devices: the install dialog's rows.
    ...(manifest.lan ? { lan: { reason: manifest.lan.reason, discovery: [...manifest.lan.discovery],
      ...(gateOnlyReason(manifest, sourceTakesPublicAccess(source?.id)) ? { refused: true as const } : {}) } } : {}),
    // Reaching devices on the home network: the dialog's row starts on for an app that asks (`lan_access:`, `lan:`).
    ...(manifest.lanAccess || manifest.lan ? { lanAccess: manifest.lanAccess ? { reason: manifest.lanAccess.reason } : {} } : {}),
    ...(manifest.defaultAccess ? { defaultAccess: manifest.defaultAccess } : {}),
    ...(manifest.notify ? { notify: manifest.notify.audience } : {}),
    ...(appUsesGpu(manifest) ? { gpu: catalogGpu(manifest) } : {}),
    ...(usbSlots(manifest).length ? { usb: usbSlots(manifest).map((slot) => ({ name: slot.name, container: slot.container,
      kind: slot.kind, label: slot.label, match: slot.match ?? [] })) } : {}),
    // The values the owner types (`inputs:`): the dialog asks for them; a value is never part of a listing.
    ...(manifest.inputs?.length ? { inputs: manifest.inputs.map(inputPrompt) } : {}),
    // The sign-in the owner may choose (`credentials[].choose`): its label, default user name and rules, never a value.
    ...(signInPrompts(manifest).length ? { signIn: signInPrompts(manifest) } : {}),
    // Host ports (the install dialog lists them and asks for another number when one is taken).
    ...(manifest.containers.some((container) => container.ports?.length) ? { ports: manifest.containers.flatMap((container) =>
      (container.ports ?? []).map((port) => ({ name: port.name, container: container.name, protocol: port.protocol,
        containerPort: port.containerPort, host: port.host, ...(port.flexible ? { flexible: true as const } : {}),
        ...(port.description ? { description: port.description } : {}) }))) } : {}),
    ...(manifest.noWebAddress ? { noWebAddress: true as const } : {}),
    ...(manifest.howToConnect ? { howToConnect: manifest.howToConnect } : {}),
    ...(manifest.capabilities?.remote_access ? { remoteAccess: { network: manifest.capabilities.remote_access.network } } : {}),
    capabilities,
    surfaces: manifest.surfaces,
    // What it connects to and provides: an app's page lists the apps it works with from these (app-peers.ts).
    ...(manifest.wants.length ? { connects: manifest.wants.map((want) => ({
      ...(want.appId ? { app: want.appId } : {}), ...(want.type ? { type: want.type } : {}),
      ...(want.description ? { description: want.description } : {}) })) } : {}),
    ...(manifest.provides.length ? { provides: [...new Set(manifest.provides.map((provide) => provide.type))] } : {}),
    ...(manifest.integration === 'native' ? { nativeAccess: nativeAccessOf(manifest, capabilities?.notifications) } : {}),
  };
}

/** The install dialog's "Uses the GPU": what for, whether the app needs it, and what stays on the processor of a small box. */
function catalogGpu(manifest: AppManifest): NonNullable<MarketApp['gpu']> {
  const memory = gpuHeldByMemory(manifest, 0);
  return {
    use: gpuUses(manifest),
    ...(appNeedsGpu(manifest) ? { required: true as const } : {}),
    ...(memory ? { memory: { use: memory.use, mib: memory.neededMiB } } : {}),
  };
}

/** What a native app gets beyond a container app (`MarketApp.nativeAccess`). */
function nativeAccessOf(manifest: AppManifest, notifications: boolean | 'push' | undefined): NonNullable<MarketApp['nativeAccess']> {
  return {
    surfaces: manifest.surfaces.map((surface) => surface.name || surface.id),
    gatewayToken: true,
    notifications: Boolean(notifications),
    proxyHosts: [...new Set((manifest.internet?.proxy ?? []).map((scope) => scope.host))],
  };
}

/** An app this box cannot install, listed from its index entry alone (its bundle is not read). */
function blockedMarketApp(entry: MarketIndexEntry, source: MarketSource, blocked: MarketAppUnavailableError): MarketApp {
  const description = entry.description ?? entry.tagline ?? entry.name;
  return {
    id: entry.id,
    ...sourceFields(source, entry.id),
    name: entry.name,
    description,
    icon: 'package',
    iconUrl: entry.icon ? marketImageURL(source.id, entry.icon) : undefined,
    category: entry.category ?? 'other',
    integration: entry.kind === 'native' ? 'native' : 'basic',
    version: entry.version,
    requiresYouEye: entry.requires?.youeye,
    defaultSubdomain: entry.id,
    supportsSSO: false,
    signsOutWithAccount: false,
    developer: entry.developer,
    tagline: entry.tagline,
    tags: entry.tags ?? [],
    installBlocked: { code: blocked.code, message: blocked.message },
    ...(blocked.needsYouEye ? { needsYouEye: blocked.needsYouEye } : {}),
  };
}

// ─── Public API ───────────────────────────────────────────

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Every app of every enabled source. An app this box cannot install is listed with `installBlocked`; an app whose
 * manifest does not load, an index entry that was skipped and a source that cannot be read are reported through
 * `onWarning` with the real reason, and never hide the others.
 */
export async function fetchAvailableApps(onWarning?: (warning: CatalogWarning) => void): Promise<MarketApp[]> {
  const sources = await getMarketSources();
  const version = await boxVersion();

  const results = await Promise.allSettled(sources.map(async (source) => {
    const accepted = await currentMarket(source);
    for (const warning of accepted.index.warnings) onWarning?.({ sourceId: source.id, message: `${source.name}: skipped ${warning}.` });
    const reportFailure = (entry: { id: string }, error: unknown) => {
      console.warn(`[market] ${source.id}/${entry.id}: manifest unavailable`, error);
      onWarning?.({ sourceId: source.id, itemId: entry.id, message: `${source.name}: ${entry.id} could not be loaded: ${describeReleaseError(error)}` });
    };
    const darkIcons = hasDarkIcons(accepted.index);
    const containers = accepted.index.apps.flatMap((entry): MarketApp[] => {
      try {
        // The market's popularity of the app (score, trend, public numbers), from its index entry.
        const popularity = popularityOf(entry);
        const blocked = entryBlock(entry, version);
        const app = blocked ? blockedMarketApp(entry, source, blocked) : (() => {
          try {
            const result = manifestOfEntry(accepted, source, entry, version);
            return manifestToMarketApp(result.manifest, source, result.reference);
          } catch (error) {
            // A manifest written for a later build of this line: listed as "needs a newer YouEye", not dropped.
            if (error instanceof MarketAppUnavailableError) return blockedMarketApp(entry, source, error);
            throw error;
          }
        })();
        const dark = app.iconUrl ? darkIconOf(entry, darkIcons) : undefined;
        return [{
          ...app,
          ...(dark ? { iconDarkUrl: dark === 'tile' ? dark : marketImageURL(source.id, dark) } : {}),
          ...(popularity ? { popularity } : {}),
        }];
      } catch (error) {
        reportFailure(entry, error);
        return [];
      }
    });
    return containers.sort((a, b) => a.id.localeCompare(b.id));
  }));

  const apps: MarketApp[] = [];
  for (const [index, result] of results.entries()) {
    if (result.status === 'fulfilled') {
      apps.push(...result.value);
    } else {
      const source = sources[index];
      console.warn(`[market] ${source.id}: catalog unavailable`, result.reason);
      onWarning?.({ sourceId: source.id, message: `${source.name}: could not load its catalog: ${reason(result.reason)}` });
    }
  }
  return apps;
}

/** The accepted markets of the enabled sources, in priority order; a source that cannot be read is left out. */
async function enabledMarkets(sources?: MarketSource[]): Promise<Array<{ source: MarketSource; accepted: AcceptedMarket }>> {
  const list = sources ?? await getMarketSources();
  const results = await Promise.allSettled(list.map((source) => currentMarket(source)));
  return results.flatMap((result, index) => (result.status === 'fulfilled' ? [{ source: list[index], accepted: result.value }] : []));
}

// ─── Household folders ────────────────────────────────────

/** The official Market's dictionary from its accepted copy (empty when the box has none yet or it is turned off). */
export async function officialDictionary(): Promise<HouseholdDictionary> {
  try {
    return (await currentMarket(await officialSource())).index.dictionary ?? EMPTY_DICTIONARY;
  } catch {
    return EMPTY_DICTIONARY;
  }
}

/**
 * The household folders dictionary an app's kinds resolve through (docs/market.md "Household folders"): the official
 * Market's, plus the ids its own market adds; whole-space grants only from its own market. `sourceId` null is an app
 * added by URL or from a file: the official dictionary, and no grant.
 */
export async function householdDictionaryFor(sourceId: string | null): Promise<HouseholdDictionary> {
  const official = await officialDictionary();
  if (sourceId === null) return mergedDictionary(official, null, { ownIsOfficial: false });
  const source = (await getConfiguredMarketSources()).find((candidate) => candidate.id === sourceId);
  if (!source) return mergedDictionary(official, null, { ownIsOfficial: false });
  if (isOfficialMarketSource(source)) return mergedDictionary(official, null, { ownIsOfficial: true });
  let own: HouseholdDictionary = EMPTY_DICTIONARY;
  try { own = (await currentMarket(source)).index.dictionary ?? EMPTY_DICTIONARY; } catch { /* its copy is not there: official only */ }
  return mergedDictionary(official, own, { ownIsOfficial: false });
}

/**
 * Market category metadata (pills, labels, icons, ordering, fallback tiles) of the enabled sources. Categories are
 * merged by id across sources in priority order (the first source to declare a category id wins) and returned
 * sorted by `order`.
 */
export async function fetchCategories(): Promise<MarketCategory[]> {
  const byId = new Map<string, MarketCategory>();
  for (const { accepted } of await enabledMarkets()) {
    for (const category of accepted.index.categories) {
      if (!byId.has(category.id)) byId.set(category.id, { ...category });
    }
  }
  return [...byId.values()].sort(
    (a, b) => (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER),
  );
}

/**
 * The Market curation (spotlight strip + collections) for the Market home. The first enabled source (priority
 * order) that declares a `curation` section wins.
 */
export async function fetchCuration(): Promise<MarketCuration | null> {
  for (const { source, accepted } of await enabledMarkets()) {
    const curation = catalogOf(accepted).curation;
    if (curation) return curation;
  }
  return null;
}

/** The bundle definitions of one source's market. A bundle that fails to load is logged and skipped. */
function bundlesOf(source: MarketSource, accepted: AcceptedMarket): MarketBundle[] {
  const out: MarketBundle[] = [];
  for (const { id, definition } of accepted.index.bundles) {
    try {
      const bundle = parseBundle(definition);
      if (bundle.id !== id) throw new Error(`holds bundle "${bundle.id}"`);
      out.push({
        id: bundle.id,
        name: bundle.name,
        description: bundle.description,
        icon: bundle.icon,
        category: bundle.category,
        setupSummary: bundle.summary,
        members: [...bundle.members],
        connections: (bundle.connections ?? []).map((connection) => ({ ...connection, scope: connection.scope ?? 'service' })),
        storageGroups: [...(bundle.shared ?? [])],
        sourceId: source.id,
        sourceName: source.name,
        ...(marketSourceRefusal(source)?.code === 'source-not-accepted' ? { sourceNotAccepted: true as const } : {}),
      });
    } catch (err) {
      console.error(`[catalog] Failed to load bundle "${id}" of ${source.id}:`, err);
    }
  }
  return out;
}

/**
 * The bundle definitions across enabled Market sources, deduped by id with the official Market first, then source
 * priority. Each bundle names its source: its members install from it.
 */
export async function fetchBundles(): Promise<MarketBundle[]> {
  const sources = [...await getMarketSources()].sort((a, b) => Number(!isOfficialMarketSource(a)) - Number(!isOfficialMarketSource(b)));
  const out: MarketBundle[] = [];
  const seen = new Set<string>();
  for (const { source, accepted } of await enabledMarkets(sources)) {
    for (const bundle of bundlesOf(source, accepted)) {
      if (seen.has(bundle.id)) continue;
      seen.add(bundle.id);
      out.push(bundle);
    }
  }
  return out;
}

/** A bundle definition by id from one enabled source (the official Market when none is named), or null. */
export async function fetchBundle(id: string, sourceId?: string | null): Promise<MarketBundle | null> {
  const wanted = sourceId?.trim() || OFFICIAL_MARKET_SOURCE_ID;
  const source = (await getMarketSources()).find((candidate) => candidate.id === wanted);
  if (!source) return null;
  const [market] = await enabledMarkets([source]);
  return market ? bundlesOf(source, market.accepted).find((bundle) => bundle.id === id) ?? null : null;
}

/**
 * An explicit "check for updates" (and what follows a change of the source list): the next read of the source (of
 * every source when none is named) asks its market again and waits for the answer. Without it, readers use the
 * store and markets are asked in the background, at most every five minutes each.
 */
export function clearCatalogCache(sourceId?: string | null): void {
  requestMarketRefresh(sourceId);
}

/** The credentials entries whose sign-in the owner may choose at install, as the install dialog asks for them. */
function signInPrompts(manifest: Pick<AppManifest, 'credentials'>): SignInPrompt[] {
  return (manifest.credentials ?? []).map(signInPrompt).filter((prompt): prompt is SignInPrompt => prompt !== null);
}

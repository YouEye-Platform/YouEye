/**
 * LXD App Version & Update Checking (UI and managed Pointer)
 *
 * - UI: a member of the accepted System release; it shows that release's
 *   version and updates only with the System release.
 * - Pointer: installed release from its accepted product-release receipt;
 *   the candidate is the release the `pointer` entry of the box's channel
 *   index names. Releases are ordered by line and sequence, never by name.
 *   A box never downgrades: an older channel head is reported, not offered.
 *
 * Results are cached in memory with a configurable TTL.
 */

import { releaseKey, type ReleaseKey } from '@/lib/version';
import { compareToInstalledNative } from '@/lib/market/update-routing';
import { describeReleaseError, readChannelIndex, resolveChannelEntry } from '@/lib/releases/channel-index';
import { loadSelectedCore } from '@/lib/releases/core-release';
import { installedYouEyeVersion, unmetYouEyeRequirement } from '@/lib/releases/product-release';
import { getCoreProvenance } from '@/lib/updates/provenance';
import { APP_DEFINITIONS, type AppDefinition } from './definitions';

const CACHE_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours (must exceed the 3-hour background check interval)

export interface LxdUpdateResult {
  appId: string;
  installedVersion: string | undefined;
  latestVersion: string | undefined;
  latestTag?: string;
  hasUpdate: boolean;
  /** The channel head is older than the installed version; the box waits for it. */
  behind?: boolean;
  /** The newer release needs this YouEye (a line, X.Y.Z) or newer; it is offered once the System is updated. */
  needsYouEye?: string;
  error?: string;
}

interface CacheEntry {
  result: LxdUpdateResult;
  cachedAt: number;
}

/**
 * The results, shared by every copy of this module in the process: Next bundles `instrumentation` (whose background
 * check fills it, update-cache.ts) and the API routes that read it (`/api/ui-bridge/apps`, `/api/apps/unified`)
 * separately, so a module-level Map would leave the routes reading their own empty copy.
 */
const LXD_CACHE = Symbol.for('youeye.lxd-update-cache');
const lxdCacheHolder = globalThis as typeof globalThis & { [LXD_CACHE]?: Map<string, CacheEntry> };
const lxdCache = lxdCacheHolder[LXD_CACHE] ??= new Map<string, CacheEntry>();

export function getCachedLxdUpdate(appId: string): LxdUpdateResult | null {
  const entry = lxdCache.get(appId);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > CACHE_TTL_MS) return null;
  return entry.result;
}

export function getAllCachedLxdUpdates(): Map<string, LxdUpdateResult> {
  const results = new Map<string, LxdUpdateResult>();
  for (const [id, entry] of lxdCache) {
    if (Date.now() - entry.cachedAt <= CACHE_TTL_MS) results.set(id, entry.result);
  }
  return results;
}

export function clearLxdUpdateCache(appId: string): void {
  lxdCache.delete(appId);
}

async function check(appDef: AppDefinition): Promise<LxdUpdateResult> {
  if (appDef.id === 'ui') {
    const version = loadSelectedCore().version;
    return { appId: appDef.id, installedVersion: version, latestVersion: version, hasUpdate: false };
  }
  if (appDef.id !== 'pointer') {
    return { appId: appDef.id, installedVersion: undefined, latestVersion: undefined, hasUpdate: false };
  }
  const provenance = await getCoreProvenance('app:pointer');
  const installed: PointerInstalled | undefined = provenance
    ? {
      version: provenance.version, key: provenance.key ?? undefined, manifestSHA256: provenance.manifest_sha256 ?? undefined,
      artifactSHA256: provenance.artifact_sha256 ?? undefined, installedAt: provenance.updated_at || undefined,
    } : undefined;
  try {
    const entry = (await readChannelIndex()).index.products.pointer;
    if (!entry) return pointerUpdateState(installed, undefined);
    // The installed document needs no download; any other is read for its line, sequence and package.
    if (installed?.key && entry.sha256 === installed.manifestSHA256) {
      return pointerUpdateState(installed, { version: entry.version, tag: entry.tag, key: installed.key });
    }
    const selected = await resolveChannelEntry('pointer', entry);
    return pointerUpdateState(installed, {
      version: entry.version, tag: entry.tag, key: releaseKey(selected.release),
      artifactSHA256: selected.build.assets.find((asset) => asset.name === 'standalone.tar')?.sha256,
      needsYouEye: unmetYouEyeRequirement(selected.build, installedYouEyeVersion()) ?? undefined,
    });
  } catch (error) {
    // The channel could not be read: Pointer still shows what is installed.
    return { appId: 'pointer', installedVersion: installed?.version, latestVersion: undefined, hasUpdate: false, error: describeReleaseError(error) };
  }
}

type PointerInstalled = { version: string; key?: ReleaseKey; manifestSHA256?: string; artifactSHA256?: string; installedAt?: string };
/** `needsYouEye`: the release's `requires_youeye` when this box's System is below it. */
type PointerCandidate = { version: string; tag: string; key: ReleaseKey; artifactSHA256?: string; needsYouEye?: string };

/**
 * Pointer's update state from its installed release and the channel's.
 * Releases are ordered by line and sequence, and only a newer build is an
 * update. The same build under another release name (the box changed channel,
 * or the build was promoted) is none: Pointer keeps showing the release it
 * installed until a newer build arrives; it is
 * never behind either. An install without a recorded release (an older
 * provenance record) is ordered by what the box sees of its build, like a
 * native app's (compareToInstalledNative: the same package, the line, a release
 * published after the record was written); one it can't order is not offered.
 * A newer release that needs a newer YouEye than the box runs is not offered: it says so (`needsYouEye`).
 */
export function pointerUpdateState(installed: PointerInstalled | undefined, candidate: PointerCandidate | undefined): LxdUpdateResult {
  if (!candidate) return { appId: 'pointer', installedVersion: installed?.version, latestVersion: undefined, hasUpdate: false };
  const order = installed ? compareToInstalledNative({
    key: installed.key, artifactSHA256: installed.artifactSHA256 ? [installed.artifactSHA256] : null,
    version: installed.version, installedAt: installed.installedAt,
  }, candidate) : 1;
  const newer = order !== null && order > 0;
  return {
    appId: 'pointer',
    installedVersion: installed?.version,
    latestVersion: candidate.version,
    latestTag: candidate.tag,
    hasUpdate: newer && !candidate.needsYouEye,
    behind: order !== null && order < 0 || undefined,
    ...(newer && candidate.needsYouEye ? { needsYouEye: candidate.needsYouEye } : {}),
  };
}

/** Check a single LXD app for version and updates. Results are cached. */
export async function checkLxdAppUpdate(appDef: AppDefinition, refresh = false): Promise<LxdUpdateResult> {
  if (!appDef.lxdConfig || appDef.containers.length === 0) {
    return { appId: appDef.id, installedVersion: undefined, latestVersion: undefined, hasUpdate: false };
  }
  if (!refresh) {
    const cached = getCachedLxdUpdate(appDef.id);
    if (cached) return cached;
  }
  let result: LxdUpdateResult;
  try {
    result = await check(appDef);
  } catch (error) {
    result = { appId: appDef.id, installedVersion: undefined, latestVersion: undefined, hasUpdate: false, error: describeReleaseError(error) };
  }
  lxdCache.set(appDef.id, { result, cachedAt: Date.now() });
  return result;
}

/** Check all LXD apps for updates. Returns a map of appId → result. */
export async function checkAllLxdUpdates(): Promise<Map<string, LxdUpdateResult>> {
  const lxdApps = APP_DEFINITIONS.filter((a) => a.lxdConfig && a.containers.length > 0);
  const results = await Promise.all(lxdApps.map((appDef) => checkLxdAppUpdate(appDef, true)));
  return new Map(results.map((result) => [result.appId, result]));
}

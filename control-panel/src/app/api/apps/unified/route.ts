/**
 * Unified Apps API
 *
 * GET /api/apps/unified[?app=<id or display name>]
 *
 * Returns every YouEye service (with `app`, only that one, reading nothing about the others) in a single response with:
 *  - Static definition (from definitions.ts)
 *  - Live container status (from Incus)
 *  - Version info: Spine, the Control Panel and the UI show the installed System release's version; Incus as Spine
 *    reports it
 *  - Update availability (Market apps: the installed-app records; UI and Pointer: the LXD check; core containers:
 *    their pinned images)
 */

import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { incusRequest } from '@/lib/incus/server';
import { runningInstanceAddress, type InstanceRecord } from '@/lib/incus/container-ip';
import { spineClient } from '@/lib/spine/client';
import { installedRelease, RELEASE_NUMBERED_PARTS, releasePartVersion } from '@/lib/releases/installed-release';
import { APP_DEFINITIONS } from '@/lib/apps/definitions';
import { displayRelease } from '@/lib/version';
import { getLastCheckedAt, isCheckInProgress } from '@/lib/apps/update-cache';
import {
  checkLxdAppUpdate,
  type LxdUpdateResult,
} from '@/lib/apps/lxd-updates';
import { listReadableInstalledApps } from '@/lib/market/metadata';
import { getAllInstalledApps, latestHealthCheckedAt } from '@/lib/market/installed-apps';
import { fetchManifest } from '@/lib/market/catalog';
import { planSystemUpdates, type SystemUpdatePlan } from '@/lib/infrastructure/system-updater';
import type { UpdateBlocked } from '@/lib/market/types';

// ─── Response types ───────────────────────────────────────────────────────────

export interface ContainerInfo {
  name: string;
  status: string; // running | stopped | frozen | error | not-found
  canControl: boolean;
  ip?: string;
}

import type { HouseholdFolderView } from '@/lib/market/household-lines';

export interface UnifiedApp {
  id: string;
  displayName: string;
  description: string;
  icon: string;
  /** Its picture for dark mode, or `tile` (`icon` on a light tile there); absent, `icon` as it is. */
  iconDark?: string;
  category: 'system' | 'infrastructure' | 'user';
  /** A Market app's category there: the colour of its tile. */
  marketCategory?: string;
  type: string;
  containers: ContainerInfo[];
  updatedBy: 'control-panel' | 'spine';
  /** Version string when available */
  version?: string;
  /**
   * The app is numbered like YouEye (its own parts, Pointer, native apps): screens show its versions in the 0.Y.Z
   * numbering ("0.7", "0.7.1", "0.7 Dev 5", `displayRelease`). Other apps' versions are shown as they report them.
   * `version` keeps the full name either way.
   */
  releaseNumbering?: true;
  /** Overall status derived from container states */
  status: 'running' | 'stopped' | 'partial' | 'not-installed' | 'unknown';
  /** False when an installed user app was intentionally turned off */
  enabled?: boolean;
  /** The installed app provides a settings panel even when turned off and absent from the drawer. */
  hasSettingsPanel?: true;
  desiredState?: 'running' | 'stopped';
  serviceCredentialState?: 'pending' | 'ready' | 'revoked';
  /** Its removal stopped after the credential was revoked: removing it again finishes it */
  removalUnfinished?: boolean;
  /** That removal was a restore's, which was cut: restoring the app again finishes it. */
  restoreUnfinished?: boolean;
  databaseMode?: 'shared' | 'own' | 'none';
  /** The household shared folders (`shared:` groups) the app mounts, from its install record. */
  sharedFolders?: string[];
  /** The household folders it sees or changes, with their names (docs/market.md "Household folders"). */
  householdFolders?: HouseholdFolderView;
  /** It may reach the internet (the install's choice, else its manifest): an app that sees a private folder says so. */
  reachesInternet?: boolean;
  /** The app has no web page (devices connect to its ports): no address to open, no sign-in or gate settings. */
  noWebAddress?: true;
  /** An update is available */
  updateAvailable: boolean;
  /** Human-readable update info (versions as screens show them) */
  updateInfo?: string;
  /** A Market app that gets no updates, and why (its source is gone, not accepted, or the new version needs a newer YouEye). */
  updateBlocked?: UpdateBlocked | null;
  /** True for Caddy/Pi-Hole/Postgres: tracked against the images pinned by this release */
  systemManaged?: boolean;
  /** Links to existing management pages */
  managementLinks?: Array<{ label: string; href: string }>;
  /** Health check status for Market-installed/native apps */
  healthStatus?: 'healthy' | 'unhealthy' | 'unknown';
  appHealthState?: 'starting' | 'running' | 'unhealthy' | 'crash-looping' | 'unknown' | 'maintenance';
  failingLevel?: 'L1' | 'L2' | 'L3';
  healthDetail?: string | null;
  autoRestart?: boolean;
  /** Per-app release channel key. Omitted for external and infrastructure apps. */
  /** Last health check timestamp */
  healthCheckedAt?: string | null;
}

export interface UnifiedAppsResponse {
  apps: UnifiedApp[];
  lastCheckedAt: string | null;
  checkInProgress: boolean;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Derive an aggregate status from individual container statuses */
function aggregateStatus(
  containerStatuses: string[]
): 'running' | 'stopped' | 'partial' | 'not-installed' | 'unknown' {
  if (containerStatuses.length === 0) return 'unknown';

  const running = containerStatuses.filter((s) => s === 'running').length;
  const total = containerStatuses.length;

  if (running === total) return 'running';
  if (running === 0) {
    if (containerStatuses.every((s) => s === 'not-found')) return 'not-installed';
    // Incus did not say: the app may well be running, so it is not called stopped (Settings shows that as turned off).
    if (containerStatuses.includes('unknown')) return 'unknown';
    return 'stopped';
  }
  return 'partial';
}

type Instance = InstanceRecord & { name: string };
interface ContainerState { status: string; ip?: string }

/** The instance records of `names` (one read each), or of every container (one read for all). */
async function readInstances(names?: string[]): Promise<Map<string, Instance>> {
  if (!names) {
    const listed = await incusRequest<Instance[]>('GET', '/1.0/instances?recursion=1');
    if (listed.type === 'error' || !Array.isArray(listed.metadata)) throw new Error('Incus instances unreadable');
    return new Map(listed.metadata.map((instance) => [instance.name, instance]));
  }
  const records = await Promise.all(names.map(async (name) => {
    const read = await incusRequest<Instance>('GET', `/1.0/instances/${encodeURIComponent(name)}`);
    if (read.type !== 'error' && read.metadata) return { ...read.metadata, name };
    if (read.status_code === 404 || read.error_code === 404) return null;
    throw new Error(`Incus instance ${name} unreadable`);
  }));
  return new Map(records.filter((record): record is Instance => !!record).map((record) => [record.name, record]));
}

/**
 * Each container's state from its instance record, never from `/state` (Incus gathers that inside every container).
 * Only a running one has an address: its fixed one, or its lease, which is remembered while it keeps running.
 * `instances` is null when Incus could not be read.
 */
async function containerStates(names: string[], instances: Map<string, Instance> | null): Promise<Map<string, ContainerState>> {
  return new Map(await Promise.all(names.map(async (name): Promise<[string, ContainerState]> => {
    if (!instances) return [name, { status: 'unknown' }];
    const instance = instances.get(name);
    if (!instance) return [name, { status: 'not-found' }];
    const status = (instance.status ?? 'unknown').toLowerCase();
    if (status !== 'running') return [name, { status }];
    const { address } = await runningInstanceAddress(instance).catch(() => ({ address: null }));
    return [name, { status, ip: address ?? undefined }];
  })));
}

// ─── Handler ──────────────────────────────────────────────────────────────────

export async function GET(request: Request) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const wanted = new URL(request.url).searchParams.get('app')?.trim().toLowerCase() || null;
    const wantedDefinition = wanted
      ? APP_DEFINITIONS.find((def) => def.id.toLowerCase() === wanted || def.displayName.toLowerCase() === wanted) : undefined;
    const definitions = wantedDefinition ? [wantedDefinition] : wanted ? [] : APP_DEFINITIONS;

    // Parallel data fetches
    const [allInstances, spineStatus, marketInstalled, dbInstalledApps, systemPlansResult, releaseResult] = await Promise.allSettled([
      wanted ? null : readInstances(),
      definitions.some((def) => def.id === 'incus') ? spineClient.status() : null,
      wantedDefinition ? [] : listReadableInstalledApps(),
      getAllInstalledApps(),
      definitions.some((def) => def.systemImageId) ? planSystemUpdates() : [],
      installedRelease(),
    ]);
    const release = releaseResult.status === 'fulfilled' ? releaseResult.value : null;
    if (allInstances.status === 'rejected') console.error('[/api/apps/unified] Incus could not be read:', allInstances.reason);
    /** The states of `names`: from the list read above, or for one app from its own containers. */
    const statesOf = async (names: string[]) => {
      if (!wanted) return containerStates(names, allInstances.status === 'fulfilled' ? allInstances.value : null);
      return containerStates(names, await readInstances(names).catch((error) => {
        console.error('[/api/apps/unified] Incus could not be read:', error);
        return null;
      }));
    };

    const status = spineStatus.status === 'fulfilled' ? spineStatus.value : null;
    const installed = marketInstalled.status === 'fulfilled' ? marketInstalled.value : [];
    const dbApps = dbInstalledApps.status === 'fulfilled' ? dbInstalledApps.value : [];
    const dbAppsMap = new Map(dbApps.map((a) => [a.appId, a]));

    // Caddy/Pi-Hole/Postgres are tracked against the images pinned by this
    // release, not the moving-tag OCI checker. Degrade gracefully if Incus
    // cannot be read — never 500 the Apps page.
    const systemPlanById = new Map<string, SystemUpdatePlan>();
    if (systemPlansResult.status === 'fulfilled') {
      for (const p of systemPlansResult.value) systemPlanById.set(p.id, p);
    } else {
      console.error('[/api/apps/unified] system update plan failed (degrading):', systemPlansResult.reason);
    }

    const definedStates = await statesOf(definitions.flatMap((def) => def.containers.map((c) => c.name)));

    // Fetch LXD app version + update info in parallel
    const lxdApps = definitions.filter(
      (d) => d.lxdConfig && d.containers.length > 0
    );
    const lxdResults = await Promise.allSettled(
      lxdApps.map((d) => checkLxdAppUpdate(d))
    );
    const lxdUpdates = new Map<string, LxdUpdateResult>();
    lxdResults.forEach((r, i) => {
      if (r.status === 'fulfilled') {
        lxdUpdates.set(lxdApps[i].id, r.value);
      }
    });

    // Build the unified list
    const apps: UnifiedApp[] = definitions.map((def) => {
      const installedApp = dbAppsMap.get(def.id);
      // Container info
      const containers: ContainerInfo[] = def.containers.map((c) => {
        const state = definedStates.get(c.name);
        return {
          name: c.name,
          status: state?.status ?? 'not-found',
          canControl: c.canControl,
          ip: state?.ip,
        };
      });

      const containerStatuses = containers.map((c) => c.status);

      // Spine, the Control Panel and the UI: the installed release's version, never a build name baked into them.
      let version: string | undefined = releasePartVersion(def.id, release);
      if (def.id === 'incus' && status) version = status.incus?.version;

      // Update info
      let updateAvailable = false;
      let updateInfo: string | undefined;
      let updateBlocked: UpdateBlocked | null = null;

      // LXD app version + update detection (generic for any app with lxdConfig)
      const shown = (value: string) => RELEASE_NUMBERED_PARTS.has(def.id) ? displayRelease(value) : value;
      const lxdResult = lxdUpdates.get(def.id);
      if (lxdResult) {
        if (lxdResult.installedVersion) {
          version = lxdResult.installedVersion;
        }
        if (lxdResult.hasUpdate && lxdResult.installedVersion && lxdResult.latestVersion) {
          updateAvailable = true;
          updateInfo = `${shown(lxdResult.installedVersion)} → ${shown(lxdResult.latestVersion)}`;
        }
        // A newer Pointer that needs a newer YouEye: offered once the System is updated.
        if (lxdResult.needsYouEye) {
          updateBlocked = { code: 'requires-newer-youeye', needsYouEye: lxdResult.needsYouEye,
            message: `${lxdResult.latestVersion ? `${def.displayName} ${shown(lxdResult.latestVersion)}` : def.displayName} needs YouEye ${displayRelease(lxdResult.needsYouEye)} or newer` };
        }
      }

      // Spine, the Control Panel and the UI update with the System release (Settings → System).

      // Caddy/Pi-Hole/Postgres: version + update come from the pinned-image
      // plan, never the moving-tag checker.
      const systemPlan = def.systemImageId ? systemPlanById.get(def.systemImageId) : undefined;
      if (systemPlan) {
        version = systemPlan.currentVersion ?? systemPlan.recordedVersion ?? version;
        updateAvailable = systemPlan.updateAvailable && systemPlan.trackingStatus === 'tracked';
        updateInfo = updateAvailable
          ? `${systemPlan.currentVersion ?? '?'} → ${systemPlan.desiredVersion}`
          : undefined;
      }

      return {
        id: def.id,
        displayName: def.displayName,
        description: def.description,
        icon: def.icon,
        category: def.category,
        type: def.type,
        containers,
        updatedBy: def.updatedBy,
        version,
        ...(RELEASE_NUMBERED_PARTS.has(def.id) ? { releaseNumbering: true as const } : {}),
        status: def.containers.length > 0 ? aggregateStatus(containerStatuses) : 'running',
        enabled: true,
        desiredState: 'running',
        updateAvailable,
        updateInfo,
        updateBlocked,
        systemManaged: !!def.systemImageId,
        managementLinks: def.managementLinks,
        healthStatus: installedApp?.healthStatus,
        appHealthState: installedApp?.appHealthState,
        failingLevel: installedApp?.failingLevel,
        healthDetail: installedApp?.healthDetail ?? null,
        healthCheckedAt: installedApp ? latestHealthCheckedAt(installedApp.appId, installedApp.healthCheckedAt) : null,
      };
    });

    // ── Market-installed apps: merge installed apps not in APP_DEFINITIONS ──────
    const definedContainers = new Set(
      APP_DEFINITIONS.flatMap((def) => def.containers.map((c) => c.name))
    );

    let filteredMarket = wantedDefinition ? [] : installed.filter((meta) => {
      const names = meta.containers.map((c: any) =>
        c.containerName
      );
      return !names.some((n: string) => definedContainers.has(n));
    });

    // One app by its id; a display name is in the manifests, so then they are all read (nothing else of the others).
    const byId = wanted ? filteredMarket.filter((meta) => meta.appId.toLowerCase() === wanted) : [];
    if (byId.length) filteredMarket = byId;

    // Best-effort manifest lookup for display names / icons: the official Market's, else the installed copy (an app
    // installed from a file, an address or another market is in no official listing).
    const { readInstalledAppManifest } = await import('@/lib/market/frozen-manifest');
    let manifestResults = await Promise.allSettled(
      filteredMarket.map(async (meta) => {
        // Turning an app off removes it from the drawer. Only its installed version
        // can tell us whether to keep its settings tab while it is off.
        if (meta.enabled === false || meta.desiredState === 'stopped') {
          const installed = await readInstalledAppManifest(meta.appId).catch(() => null);
          return {
            manifest: installed ?? await fetchManifest(meta.appId),
            hasSettingsPanel: installed?.capabilities?.settings_panel === true
              || installed?.surfaces.some((surface) => surface.kind === 'settings-panel'),
          };
        }
        const manifest = await fetchManifest(meta.appId).catch(() => readInstalledAppManifest(meta.appId));
        return { manifest, hasSettingsPanel: false };
      })
    );
    if (wanted && !byId.length) {
      const named = manifestResults.findIndex((result) => result.status === 'fulfilled'
        && result.value.manifest?.metadata.name.toLowerCase() === wanted);
      filteredMarket = named < 0 ? [] : [filteredMarket[named]];
      manifestResults = named < 0 ? [] : [manifestResults[named]];
    }
    const marketStates = await statesOf(filteredMarket.flatMap((meta) => meta.containers.map((c) => c.containerName)));

    // An app whose removal stopped after its credential was revoked: Settings offers to finish the removal.
    const { removalUnfinished } = await import('@/lib/apps/unfinished-removal');
    const unfinishedRemovals = new Set((await Promise.all(filteredMarket
      .filter((meta) => meta.serviceCredentialState === 'pending')
      .map(async (meta) => (await removalUnfinished(meta)) ? meta.appId : null))).filter(Boolean));
    // The box's household folders record names each folder an app uses (an unreadable one: no lines, as before).
    const household = await import('@/lib/market/household-folders');
    const householdRecord = await household.readHouseholdRecord().catch(() => household.emptyHouseholdRecord());
    // How each picture looks in dark mode (their markets' word for it; a light tile while nothing says so).
    const { darkIconAddress, iconsOfInstalled } = await import('@/lib/market/app-icons-sync');
    const icons = await iconsOfInstalled(filteredMarket).catch(() => new Map<string, never>());

    const marketApps: UnifiedApp[] = filteredMarket.map((meta, i) => {
      const dbEntry = dbAppsMap.get(meta.appId);
      const catV = dbEntry?.catalogVersion;
      const insV = dbEntry?.installedVersion;
      // The shared Market checker has already classified the exact recorded
      // source versus native channel and projected update/switch state. Do not
      // manufacture a different answer from version numbers alone here: after
      // a Market-source change, a numerically newer manifest is not actionable
      // until the installed app is explicitly switched to that source.
      const marketUpdate = dbEntry?.updateAvailable === true;
      // Native apps are numbered like YouEye (0.Y.Z); container apps show their upstream version as it is.
      const shown = (value: string) => dbEntry?.type === 'native' ? displayRelease(value) : value;
      const result = manifestResults[i];
      const { manifest, hasSettingsPanel } = result.status === 'fulfilled' ? result.value : {};

      const containers: ContainerInfo[] = meta.containers.map((c: any) => {
        const name = c.containerName;
        const state = marketStates.get(name);
        return {
          name,
          status: state?.status ?? 'not-found',
          canControl: true,
          ip: state?.ip,
        };
      });

      const containerStatuses = containers.map((c) => c.status);
      const enabled = meta.enabled !== false && meta.desiredState !== 'stopped';
      const status = enabled ? aggregateStatus(containerStatuses) : 'stopped';

      return {
        id: meta.appId,
        displayName: manifest?.metadata.name || meta.appId,
        description: manifest?.metadata.description || 'Market app',
        icon: manifest?.metadata.iconUrl || manifest?.metadata.icon || 'Package',
        iconDark: darkIconAddress(icons.get(meta.appId)),
        category: 'user' as const,
        marketCategory: manifest?.metadata.category,
        type: 'docker-lxd',
        containers,
        updatedBy: 'control-panel' as const,
        version: dbEntry?.installedVersion ?? undefined,
        ...(dbEntry?.type === 'native' ? { releaseNumbering: true as const } : {}),
        status,
        enabled,
        ...(hasSettingsPanel ? { hasSettingsPanel: true as const } : {}),
        desiredState: enabled ? 'running' as const : 'stopped' as const,
        serviceCredentialState: meta.serviceCredentialState,
        ...(unfinishedRemovals.has(meta.appId) ? { removalUnfinished: true } : {}),
        ...(unfinishedRemovals.has(meta.appId) && meta.removalForRestore ? { restoreUnfinished: true } : {}),
        databaseMode: meta.databaseMode ?? 'none',
        ...(meta.sharedFolders?.length ? { sharedFolders: [...meta.sharedFolders] } : {}),
        ...(() => {
          const view = household.installedFolderView(meta, householdRecord);
          if (!view.folders.length && !view.whole.length) return {};
          const reachesInternet = meta.internet ?? Boolean(manifest?.containers.some((container) => container.network === 'internet'));
          return { householdFolders: view, ...(reachesInternet ? { reachesInternet: true } : {}) };
        })(),
        // YouEye turned it off: a household folder's place is a link or a file.
        ...(meta.refusedPlace && !enabled ? { refusedPlace: household.refusedPlaceView(meta.refusedPlace, householdRecord) } : {}),
        ...(meta.noWebAddress ? { noWebAddress: true as const } : {}),
        updateAvailable: marketUpdate,
        updateInfo: marketUpdate && catV ? `${shown(insV ?? '')} → ${shown(catV)}` : undefined,
        updateBlocked: dbEntry?.updateBlocked ?? null,
        healthStatus: dbEntry?.healthStatus,
        appHealthState: dbEntry?.appHealthState,
        failingLevel: dbEntry?.failingLevel,
        healthDetail: dbEntry?.healthDetail ?? null,
        healthCheckedAt: dbEntry ? latestHealthCheckedAt(dbEntry.appId, dbEntry.healthCheckedAt) : null,
        autoRestart: meta.autoRestart !== false,
      };
    });

    const response: UnifiedAppsResponse = {
      apps: [...apps, ...marketApps],
      lastCheckedAt: getLastCheckedAt(),
      checkInProgress: isCheckInProgress(),
    };

    return NextResponse.json(response);
  } catch (error) {
    console.error('[/api/apps/unified] Error:', error);
    return NextResponse.json(
      { error: 'Failed to load apps', details: error instanceof Error ? error.message : 'Unknown' },
      { status: 500 }
    );
  }
}

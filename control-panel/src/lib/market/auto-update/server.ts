/**
 * The automatic updates at night on the box: the job's real dependencies (`job.ts`) and its timer, started by
 * `instrumentation.ts` once update operations are reconciled.
 */

import type { InstalledApp } from '../installed-apps';
import type { AppManifest } from '../types';
import { classifyAutomaticUpdate } from './classify';
import {
  appStanding, needsPerson, offeredVersion, partStanding, tick, type AppAutoUpdateStanding, type AutoUpdateDeps, type AutomaticUpdateResult,
  type CandidateInfo, type SystemPartUpdate,
} from './job';
import { loadAutoUpdateState, saveAutoUpdateState, type AppAutoUpdateEntry } from './state';

const TICK_MS = 60_000;

function candidateOf(manifest: AppManifest | null | undefined): CandidateInfo | null {
  if (!manifest) return null;
  return {
    ...(manifest.version ? { version: manifest.version } : {}),
    name: manifest.metadata?.name,
    ...(manifest.manualUpdate ? { manualUpdate: manifest.manualUpdate } : {}),
    ...(manifest.detail?.releaseNotes ? { releaseNotes: manifest.detail.releaseNotes } : {}),
  };
}

/** The market manifest of the version on offer, from the app's own recorded source (as its update reads it). */
async function candidate(app: InstalledApp): Promise<CandidateInfo | null> {
  const { readInstallMetadata } = await import('../metadata');
  const { recordedCatalogSourceIds } = await import('../update-routing');
  const sourceId = recordedCatalogSourceIds(app, (await readInstallMetadata(app.appId)) ?? {})[0];
  if (sourceId?.startsWith('direct:')) {
    const { fetchDirectMarketAppUpdate } = await import('../direct-apps');
    return candidateOf((await fetchDirectMarketAppUpdate(sourceId)).manifest);
  }
  if (sourceId?.startsWith('file:')) {
    const { getFileMarketApp } = await import('../file-apps');
    const entry = await getFileMarketApp(sourceId, app.appId);
    if (!entry) throw new Error(`No file of ${app.appId} has been added`);
    return candidateOf(entry.manifest);
  }
  const { resolveCatalogApp } = await import('../catalog');
  return candidateOf((await resolveCatalogApp(app.appId, sourceId)).manifest);
}

function codeOf(error: unknown): string | null {
  return error && typeof error === 'object' && 'code' in error && typeof (error as { code: unknown }).code === 'string'
    ? (error as { code: string }).code : null;
}

/** One automatic update through the ordinary transaction, as a background job of the app queue (it waits its turn). */
export async function runAutomaticUpdate(appId: string, version: string): Promise<AutomaticUpdateResult> {
  const { runQueuedUpdate } = await import('../update-http');
  type UpdateMarketApp = typeof import('../updater').updateMarketApp;
  const { getAppUpdateOperation } = await import('../update-operations');
  const { appUpdateJournalStore } = await import('../update-admission');
  const { isLifecycleBusy } = await import('@/lib/http/lifecycle-busy');
  // The app's latest operation when this update took the app: one made after that is this update's own (an owner's
  // update that ran while this one waited in the queue is not).
  let locked = false;
  let before: string | null = null;
  const onLocked = () => {
    locked = true;
    try { before = getAppUpdateOperation(appId)?.id ?? null; } catch { before = null; }
  };
  let result: Awaited<ReturnType<UpdateMarketApp>> | null = null;
  let thrown: unknown;
  let threw = false;
  try {
    result = await runQueuedUpdate({ appId, expectVersion: version }, 'background', { onLocked });
  } catch (error) {
    thrown = error;
    threw = true;
  }
  let operation: ReturnType<typeof getAppUpdateOperation> = null;
  if (locked) {
    try {
      const latest = getAppUpdateOperation(appId);
      operation = latest && latest.id !== before ? latest : null;
    } catch {
      operation = null;
    }
  }
  let reachedApply = false;
  if (operation) {
    try {
      reachedApply = appUpdateJournalStore().read(operation.id).steps.some(step => step.phase === 'applying' || step.phase === 'verifying');
    } catch {
      // An unreadable record: counted as changed (the safer reading: not retried automatically).
      reachedApply = true;
    }
  }
  if (threw) console.warn(`[auto-update] The update of ${appId} threw: ${thrown instanceof Error ? thrown.message : String(thrown)}`);
  return classifyAutomaticUpdate({
    result, thrown: threw, thrownCode: threw ? codeOf(thrown) : null, busy: threw && isLifecycleBusy(thrown),
    operation, reachedApply,
  });
}

async function notify(notice: Parameters<AutoUpdateDeps['notify']>[0]): Promise<void> {
  const { sendNotificationToUI } = await import('@/lib/health/notification-bridge');
  const title = notice.kind === 'held'
    ? `${notice.name} ${notice.version} waits for you`
    : `${notice.name} could not be updated to ${notice.version}`;
  // A part of the System is updated from its row in Settings → Apps; it is no app of the notice center's.
  const sent = await sendNotificationToUI({
    title, message: notice.message, type: notice.kind === 'held' ? 'info' : 'warning', source: notice.part ? 'system' : 'app', userId: null,
    actionUrl: notice.part ? '/settings/apps#updates' : '/settings/updates', ...(notice.part ? {} : { appId: notice.appId }),
  });
  if (!sent.success && sent.created === 0) throw new Error(sent.errors.join('; ') || 'no notice created');
}

export function serverDeps(): AutoUpdateDeps {
  return {
    now: () => new Date(),
    settings: async () => (await import('@/lib/updates/auto-settings')).readAutoUpdateSettings(),
    windowAt: (now, window, zone) => {
      // Loaded once by startAppAutoUpdates before the first tick.
      return windowAtImpl!(now, window, zone);
    },
    systemJobDoneSince: async (start) => (await import('@/lib/updates/system-auto')).systemJobDoneSince(start),
    systemHeldForAppWorkSince: async (start) => {
      const record = await (await import('@/lib/updates/system-auto')).readSystemAutoRecord();
      return !!record?.held && record.held.code === 'busy' && Date.parse(record.held.at) >= start.getTime();
    },
    backupOrRestoreRunning: () => backupRunningImpl?.() ?? true,
    systemParts: async () => (await import('./system-parts')).readSystemParts(),
    updateSystemPart: async (id, version) => (await import('./system-parts')).runSystemPartUpdate(id, version),
    refreshChecks: async () => { await (await import('../version-checker')).refreshVersionCheck(); },
    listApps: async () => (await import('../installed-apps')).getAllInstalledApps(),
    readMetadata: async (appId) => (await import('../metadata')).readInstallMetadata(appId),
    updatePending: (appId) => {
      try { return Boolean(updatePendingImpl?.(appId)); } catch { return true; }
    },
    awaitsRecovery: (appId, since) => {
      try { return awaitsRecoveryImpl!(appId, since); } catch { return false; }
    },
    candidate,
    update: runAutomaticUpdate,
    loadState: loadAutoUpdateState,
    saveState: saveAutoUpdateState,
    notify,
    recordHistory: async (entry) => {
      const { appendUpdateHistory } = await import('@/lib/updates/history');
      await appendUpdateHistory({
        id: `app-auto:${entry.appId}:${entry.to}:${entry.at}`, kind: 'app', appId: entry.appId, name: entry.name,
        from: entry.from || null, to: entry.to, at: entry.at, result: entry.result, automatic: true,
        ...(entry.notes ? { notes: entry.notes } : {}), ...(entry.reason ? { reason: entry.reason } : {}),
        ...(entry.addedSharedFolders?.length ? { addedSharedFolders: entry.addedSharedFolders } : {}),
      });
    },
    log: (message) => console.log(message),
  };
}

let windowAtImpl: AutoUpdateDeps['windowAt'] | null = null;
let backupRunningImpl: (() => boolean) | null = null;
let updatePendingImpl: ((appId: string) => boolean) | null = null;
let awaitsRecoveryImpl: ((appId: string, since: Date) => boolean) | null = null;

async function loadSyncParts(): Promise<void> {
  windowAtImpl ??= (await import('@/lib/updates/auto-settings')).windowAt;
  backupRunningImpl ??= (await import('@/lib/backup/platform-backup')).isBackupOrRestoreRunning;
  if (!updatePendingImpl) {
    const { getAppUpdateOperation } = await import('../update-operations');
    updatePendingImpl = (appId) => Boolean(getAppUpdateOperation(appId)?.pending);
    awaitsRecoveryImpl = (appId, since) => {
      const operation = getAppUpdateOperation(appId);
      return !!operation?.pending && (operation.recoveryRequired || Date.parse(operation.updatedAt) < since.getTime());
    };
  }
}

const TIMER = Symbol.for('youeye.app-auto-updates');

/**
 * Start the job: a tick every minute (it does nothing outside the window). Each tick then lets apps that hold another
 * time zone than the box's move to it (`timezone-move.ts`), once the night has no app update left. A tick that is
 * still running when the next minute comes is not run twice.
 */
export function startAppAutoUpdates(): void {
  const holder = globalThis as typeof globalThis & { [TIMER]?: ReturnType<typeof setInterval> };
  if (holder[TIMER]) return;
  let waitingOn = '';
  let busy = false;
  const run = async () => {
    if (busy) return;
    busy = true;
    let outcome = 'failed';
    try {
      await loadSyncParts();
      const deps = serverDeps();
      outcome = await tick(deps);
      // Waiting for the System job or a backup is said once, not every minute of the window.
      const waiting = outcome === 'system-job' || outcome === 'backup';
      if (waiting ? outcome !== waitingOn : !['off', 'outside', 'nothing', 'running'].includes(outcome)) {
        console.log(`[auto-update] tick: ${outcome}`);
      }
      waitingOn = waiting ? outcome : '';
    } catch (error) {
      console.error('[auto-update] tick failed:', error);
    }
    try {
      const zone = await import('../timezone-move');
      await zone.loadTimezoneMoveParts();
      // The night's System job and app updates go first.
      const systemJobDoneSince = async (start: Date) => (await import('@/lib/updates/system-auto')).systemJobDoneSince(start);
      await zone.timezoneMoveTick(zone.serverTimezoneMoveDeps(zone.nightWorkDoneAfter(outcome, systemJobDoneSince)));
    } catch (error) {
      console.error('[timezone] tick failed:', error);
    } finally {
      busy = false;
    }
  };
  holder[TIMER] = setInterval(() => { void run(); }, TICK_MS);
  holder[TIMER].unref?.();
}

export interface AppAutoUpdateView {
  /** The app's id; a part of the System by its app id (`pihole`, `caddy`, `postgres`, `pointer`). */
  appId: string;
  /** A part of the System (`SystemPartUpdate`): it follows the System's switch, and with it off it installs only when
   * someone updates it (standing `box-off`). */
  part?: true;
  name: string;
  from: string;
  version: string | null;
  /** A native app, numbered like YouEye: screens show its versions with displayRelease ("0.7"). */
  releaseNumbering?: true;
  standing: AppAutoUpdateStanding;
  /** Held, skipped or failed: the code and what to tell the owner. */
  code?: string;
  message?: string;
  at?: string;
}

/**
 * Where every installed app and part of the System with an update stands, for Settings → Updates, Settings → Apps and
 * the health monitor. `apps` and `system` are the two switches.
 */
export async function appAutoUpdateViews(): Promise<{ apps: boolean; system: boolean; window: { start: string; end: string }; timezone: string;
  tonight: { start: string; end: string }; items: AppAutoUpdateView[] }> {
  await loadSyncParts();
  const settings = await (await import('@/lib/updates/auto-settings')).readAutoUpdateSettings();
  const window = windowAtImpl!(new Date(), settings.window, settings.timezone);
  const state = await loadAutoUpdateState();
  const { getAllInstalledApps } = await import('../installed-apps');
  const { readInstallMetadata } = await import('../metadata');
  const items: AppAutoUpdateView[] = [];
  for (const app of await getAllInstalledApps()) {
    const meta = await readInstallMetadata(app.appId).catch(() => null);
    const { standing, entry } = appStanding({ app, meta, state, boxOn: settings.apps, pending: updatePendingImpl!(app.appId) });
    if (standing === 'none') continue;
    // An update the catalog says needs a person is held as soon as its night comes: shown so already.
    const manual = standing === 'due' || standing === 'skipped' ? await manualUpdateOf(app) : null;
    const name = entry?.name || await installedName(app.appId);
    if (manual) {
      items.push({ ...view(app, name, 'held', null), code: 'manual-update', message: manual.reason });
      continue;
    }
    items.push(view(app, name, standing, entry));
  }
  // The night whose failures stand (the one open now, else none: a failure of an earlier night is tried again).
  const night = window.inside ? window.start.toISOString() : null;
  for (const part of await systemParts()) {
    const { standing, entry } = partStanding({ part, state, boxOn: settings.system, night });
    items.push({ appId: part.id, part: true, name: part.name, from: part.from, version: part.version, standing,
      ...(part.id === 'pointer' ? { releaseNumbering: true as const } : {}),
      ...(entry ? { code: entry.code, message: entry.message, at: entry.at } : {}) });
  }
  return { apps: settings.apps, system: settings.system, window: settings.window, timezone: settings.timezone,
    tonight: { start: window.start.toISOString(), end: window.end.toISOString() },
    items: items.sort((a, b) => a.appId.localeCompare(b.appId)) };
}

/** The parts with an update; none when they can't be read (the apps are still listed). */
async function systemParts(): Promise<SystemPartUpdate[]> {
  try {
    return await (await import('./system-parts')).readSystemParts();
  } catch (error) {
    console.warn('[auto-update] The System\'s parts could not be read:', error);
    return [];
  }
}

const manualUpdates = new Map<string, { version: string; manual: CandidateInfo['manualUpdate'] | null }>();

/**
 * The catalog's `manual_update` of the version on offer, when it applies to the installed version (remembered per
 * offered version; apps added by URL are not asked here, their address is read only by the night's job).
 */
async function manualUpdateOf(app: InstalledApp): Promise<{ before: string; reason: string } | null> {
  const version = offeredVersion(app);
  if (!version || app.sourceId?.startsWith('direct:') || app.sourceId?.startsWith('file:')) return null;
  let known = manualUpdates.get(app.appId);
  if (!known || known.version !== version) {
    try {
      const info = await candidate(app);
      if (!info || (info.version && info.version !== version)) return null;
      known = { version, manual: info.manualUpdate ?? null };
      manualUpdates.set(app.appId, known);
    } catch {
      return null;
    }
  }
  return known.manual && needsPerson(app.installedVersion, known.manual) ? known.manual : null;
}

/** The app's name as installed (its frozen manifest, cached by the reader), else its id. */
async function installedName(appId: string): Promise<string> {
  try {
    const { readInstalledAppManifest } = await import('../frozen-manifest');
    return (await readInstalledAppManifest(appId)).metadata.name || appId;
  } catch {
    return appId;
  }
}

function view(app: InstalledApp, name: string, standing: AppAutoUpdateStanding, entry: AppAutoUpdateEntry | null): AppAutoUpdateView {
  return {
    appId: app.appId, name, from: app.installedVersion,
    version: app.updateAvailable ? (app.candidateVersion || app.catalogVersion || null) : null, standing,
    ...(app.type === 'native' ? { releaseNumbering: true as const } : {}),
    ...(entry ? { code: entry.code, message: entry.message, at: entry.at } : {}),
  };
}

/**
 * The apps whose waiting update the automatic updates take care of: installed by themselves (tonight or on a later
 * night), or held or failed with a notice of their own. The health monitor's "Updates available" counts the others.
 */
export async function appsUpdatingThemselves(): Promise<Set<string>> {
  const { items } = await appAutoUpdateViews();
  const covered: AppAutoUpdateStanding[] = ['due', 'skipped', 'held', 'failed'];
  return new Set(items.filter(item => covered.includes(item.standing)).map(item => item.appId));
}

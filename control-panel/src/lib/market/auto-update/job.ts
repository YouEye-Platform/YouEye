/**
 * Automatic app updates: the nightly job.
 *
 * Once a minute (`tick`), inside the box's update window (Settings → Updates, 03:00–05:00 box time by default), with
 * the box's "Install app updates automatically" switch on, after the System job of the night has finished or was not
 * needed, and while no backup or restore runs, the job takes the next app whose update is due (on the market for a
 * day, `seen.ts`) and updates it through the ordinary update transaction (restore points first, rollback on
 * failure). One app per tick, so updates run one at a time and every one starts inside the window; one that started
 * before the window ends finishes.
 *
 * An app is left alone when its own switch is off, it has no update or a blocked one, a channel switch is pending,
 * or an earlier update of it waits for recovery. Outcomes (`state.ts`):
 * - installed: a quiet entry in the update history with the new version's release notes;
 * - held, with one notice: the catalog says the update needs a person (`manual_update` for the installed version),
 *   or the update asks for something only the owner can give (inputs, changed setup files, another source);
 * - skipped (tried again the next night; held with a notice after three nights): the update could not start or failed
 *   before it changed anything (the restore point could not be made, the app could not be stopped);
 * - failed, with one notice: the update failed after it changed the app and was rolled back (or its recovery waits
 *   for the owner); that version is not tried again automatically.
 */

import { compareVersions } from '@/lib/version';
import { isUpdateDue } from './seen';
import {
  currentEntry, type AppAutoUpdateEntry, type AutoUpdateState,
} from './state';
import type { InstalledApp } from '../installed-apps';
import type { InstallMetadata } from '../types';

/** Held: the update waits for the owner. */
export const HELD_CODES = new Set(['input-required', 'input-invalid', 'setup-changed', 'source-changed', 'source-not-accepted', 'source-unavailable',
  'web-page-changed']);
/** Nights an update may be skipped before it is held. */
export const SKIPPED_NIGHTS_BEFORE_HELD = 3;
/** Apps the System updates: never taken by this job. */
const SYSTEM_APP_IDS = new Set(['pointer', 'postgres', 'caddy', 'pihole', 'control', 'ui']);

export interface AutoUpdateSettingsView {
  apps: boolean;
  window: { start: string; end: string };
  timezone: string;
}

export interface UpdateWindowView {
  inside: boolean;
  start: Date;
  end: Date;
}

/** What the candidate version says about itself (its market manifest). */
export interface CandidateInfo {
  /** The manifest's version: the job goes on only when it is the version on offer. */
  version?: string;
  name?: string;
  manualUpdate?: { before: string; reason: string };
  releaseNotes?: string;
}

/** How one automatic update ended. */
export type AutomaticUpdateResult =
  | { kind: 'installed'; from: string; to: string }
  /** Nothing to do (the app already runs that version). */
  | { kind: 'unchanged' }
  /** Another update or operation holds the app: tried again on a later tick. */
  | { kind: 'busy' }
  | { kind: 'held'; code: string }
  | { kind: 'not-started'; code: string }
  | { kind: 'rolled-back'; code: string }
  | { kind: 'recovery-required'; code: string };

export interface AutoUpdateNotice {
  kind: 'held' | 'failed';
  appId: string;
  name: string;
  from: string;
  version: string;
  code: string;
  message: string;
}

export interface AutoUpdateHistoryEntry {
  appId: string;
  name: string;
  from: string;
  to: string;
  at: string;
  result: 'installed' | 'rolled-back' | 'failed';
  notes?: string;
  reason?: string;
}

export interface AutoUpdateDeps {
  now(): Date;
  settings(): Promise<AutoUpdateSettingsView>;
  windowAt(now: Date, window: AutoUpdateSettingsView['window'], zone: string): UpdateWindowView;
  /** The System job of the night that began at `windowStart` has finished, was not needed, or is switched off. */
  systemJobDoneSince(windowStart: Date): Promise<boolean>;
  /** The System job held the night that began at `windowStart` because app work is unfinished (its `busy` hold). */
  systemHeldForAppWorkSince(windowStart: Date): Promise<boolean>;
  backupOrRestoreRunning(): boolean;
  /** Read the markets again and run the update check (candidateSeen* are recorded there). */
  refreshChecks(): Promise<void>;
  listApps(): Promise<InstalledApp[]>;
  readMetadata(appId: string): Promise<InstallMetadata | null>;
  /** An unfinished update operation of the app (recovery pending). */
  updatePending(appId: string): boolean;
  /** The app's update waits for the owner's recovery (it failed that way, or was left unfinished before `since`). */
  awaitsRecovery(appId: string, since: Date): boolean;
  candidate(app: InstalledApp): Promise<CandidateInfo | null>;
  /** Update the app to exactly `version` (another version on offer by then: `not-started`, `version-changed`). */
  update(appId: string, version: string): Promise<AutomaticUpdateResult>;
  loadState(): Promise<AutoUpdateState>;
  saveState(state: AutoUpdateState): Promise<void>;
  notify(notice: AutoUpdateNotice): Promise<void>;
  recordHistory(entry: AutoUpdateHistoryEntry): Promise<void>;
  log(message: string): void;
}

/** The version an app's update goes to, or null when nothing is offered. */
export function offeredVersion(app: Pick<InstalledApp, 'updateAvailable' | 'catalogVersion' | 'candidateVersion'>): string | null {
  if (!app.updateAvailable) return null;
  return app.candidateVersion || app.catalogVersion || null;
}

/** Whether the catalog says this update needs a person: the installed version is below `manual_update.before`. */
export function needsPerson(installedVersion: string, manual: CandidateInfo['manualUpdate']): boolean {
  if (!manual?.before) return false;
  try {
    return compareVersions(installedVersion, manual.before) < 0;
  } catch {
    return true;
  }
}

/**
 * Where an app stands for automatic updates:
 * - `none`: nothing offered (or blocked, or a channel switch: the owner chooses those);
 * - `off`: the app's own switch is off; `box-off`: the box's switch is off;
 * - `pending`: an earlier update waits for recovery;
 * - `held`, `failed`, `skipped`: an entry for the update on offer (`state.ts`);
 * - `due`: it is installed in the next window (it is on the market a day by the time `by`);
 * - `waiting`: it is on the market less than a day by then; a later night takes it.
 */
export type AppAutoUpdateStanding = 'none' | 'off' | 'box-off' | 'pending' | 'held' | 'failed' | 'skipped' | 'due' | 'waiting';

export function appStanding(input: {
  app: InstalledApp;
  meta: Pick<InstallMetadata, 'autoUpdate'> | null;
  state: AutoUpdateState;
  boxOn: boolean;
  pending: boolean;
  /** The time by which the update must be due (the end of the window that is open or next). */
  by: Date;
}): { standing: AppAutoUpdateStanding; entry: AppAutoUpdateEntry | null } {
  const { app } = input;
  const version = offeredVersion(app);
  if (!version || app.updateBlocked || app.switchPending || SYSTEM_APP_IDS.has(app.appId)) return { standing: 'none', entry: null };
  const entry = currentEntry(input.state, app.appId, app.installedVersion, version);
  if (input.meta?.autoUpdate === false) return { standing: 'off', entry };
  if (!input.boxOn) return { standing: 'box-off', entry };
  if (input.pending) return { standing: 'pending', entry };
  if (entry && entry.outcome !== 'skipped') return { standing: entry.outcome, entry };
  if (!isUpdateDue(app, version, input.by)) return { standing: 'waiting', entry };
  return { standing: entry ? 'skipped' : 'due', entry };
}

const MESSAGES: Record<string, string> = {
  'input-required': 'This version needs a value from you. Update it yourself to give it.',
  'input-invalid': 'This version needs a value from you. Update it yourself to give it.',
  'setup-changed': 'This version runs new setup steps that need your approval. Update it yourself to approve them.',
  'source-changed': 'The app\'s Market source now points at another market. Choose its source on the app\'s page.',
  'source-not-accepted': 'The app\'s Market source is not accepted. Accept it or choose another source.',
  'source-unavailable': 'The app has no update source. Choose one on the app\'s page.',
  'skipped-nights-space': 'The update could not start three nights in a row: too little free space for its download and restore point. Free some space, then update it yourself.',
  'skipped-nights': 'The update could not start three nights in a row. Update it yourself to see why.',
  'web-page-changed': 'This version changes how the app is reached and needs you. Update it yourself.',
  'rolled-back': 'The update failed and the app was put back as it was. It is not tried again automatically.',
  'recovery-required': 'The update failed and the app waits for recovery. Open the app in Settings → Apps.',
};

/** A skipped night changed nothing: the app runs as before and the update is tried again the next night. */
function skippedMessage(code: string): string {
  if (code === 'insufficient-recovery-capacity') {
    return 'The update could not start: too little free space for its download and restore point. It is tried again the next night.';
  }
  if (code === 'image-download-failed') return 'The new version could not be downloaded; the app kept running. It is tried again the next night.';
  return 'The update could not start. It is tried again the next night.';
}

function messageFor(code: string): string {
  return MESSAGES[code] ?? 'The update did not finish. The app was put back as it was.';
}

/** The `attempted` key of an app's update to one version. */
export function attemptKey(appId: string, version: string): string {
  return `${appId}@${version}`;
}

let running = false;

/** One pass of the job: at most one app updated. Returns what it did, for logs and specs. */
export async function tick(deps: AutoUpdateDeps): Promise<string> {
  if (running) return 'running';
  running = true;
  try {
    return await tickOnce(deps);
  } finally {
    running = false;
  }
}

/**
 * An app update that waits for recovery keeps the System job from installing anything (it holds the night as busy)
 * until the owner recovers that app: the other apps don't wait for that too. Any other unfinished work (an update the
 * owner runs now) is waited for as before, so the System job keeps its turn first.
 */
async function systemWaitsOnlyForRecovery(deps: AutoUpdateDeps, windowStart: Date): Promise<boolean> {
  const apps = await deps.listApps();
  const stuck = apps.filter(app => deps.updatePending(app.appId));
  if (!stuck.length || !stuck.every(app => deps.awaitsRecovery(app.appId, windowStart))) return false;
  return deps.systemHeldForAppWorkSince(windowStart);
}

async function tickOnce(deps: AutoUpdateDeps): Promise<string> {
  // In the same turn as the updates, so the two never write the state over each other.
  await sendPendingNotices(deps);
  const settings = await deps.settings();
  if (!settings.apps) return 'off';
  const window = deps.windowAt(deps.now(), settings.window, settings.timezone);
  if (!window.inside) return 'outside';
  if (!await deps.systemJobDoneSince(window.start) && !await systemWaitsOnlyForRecovery(deps, window.start)) return 'system-job';
  if (deps.backupOrRestoreRunning()) return 'backup';

  const night = window.start.toISOString();
  let state = await deps.loadState();
  if (state.night !== night) state = { ...state, night, attempted: [] };
  if (state.checked !== night) {
    try {
      await deps.refreshChecks();
    } catch (error) {
      deps.log(`[auto-update] The update check failed; the last results are used: ${error instanceof Error ? error.message : String(error)}`);
    }
    state.checked = night;
    await deps.saveState(state);
  }

  const apps = (await deps.listApps()).sort((a, b) => a.appId.localeCompare(b.appId));
  // Entries about an update no longer on offer (the owner updated the app, another version came) are dropped.
  const offered = new Map(apps.map(app => [app.appId, app] as const));
  for (const appId of Object.keys(state.apps)) {
    const app = offered.get(appId);
    if (!app || !currentEntry(state, appId, app.installedVersion, offeredVersion(app))) delete state.apps[appId];
  }

  for (const app of apps) {
    // Once a night for each version on offer: another version that becomes due later in the night is still taken.
    const tried = attemptKey(app.appId, offeredVersion(app) ?? '');
    if (state.attempted.includes(tried)) continue;
    // The window may close or a backup start while earlier apps were looked at.
    const now = deps.now();
    if (!deps.windowAt(now, settings.window, settings.timezone).inside) { await deps.saveState(state); return 'window-closed'; }
    if (deps.backupOrRestoreRunning()) { await deps.saveState(state); return 'backup'; }
    let meta: InstallMetadata | null;
    try {
      meta = await deps.readMetadata(app.appId);
    } catch (error) {
      // One unreadable record must not stop the apps after it.
      deps.log(`[auto-update] ${app.appId}: its install record could not be read: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (!meta) continue;
    const { standing, entry } = appStanding({
      app, meta, state, boxOn: true, pending: deps.updatePending(app.appId), by: now,
    });
    if (standing !== 'due' && standing !== 'skipped') continue;
    if (entry?.outcome === 'skipped' && entry.night === night) continue;
    const version = offeredVersion(app)!;
    const from = app.installedVersion;

    const candidate = await deps.candidate(app).catch((error) => {
      deps.log(`[auto-update] ${app.appId}: the market manifest of ${version} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    });
    const name = candidate?.name || app.appId;
    // Without the manifest of the very version on offer the job can't know whether it needs a person: not tonight.
    const candidateKnown = !!candidate && (!candidate.version || candidate.version === version);
    if (candidateKnown && needsPerson(from, candidate!.manualUpdate)) {
      state.attempted.push(tried);
      await hold(deps, state, { appId: app.appId, name, from, version, code: 'manual-update', night, now,
        message: candidate!.manualUpdate!.reason, entry });
      continue;
    }

    state.attempted.push(tried);
    await deps.saveState(state);
    deps.log(`[auto-update] Updating ${app.appId} ${from} → ${version}`);
    let result: AutomaticUpdateResult;
    if (!candidateKnown) {
      result = { kind: 'not-started', code: 'manifest-unavailable' };
    } else {
      try {
        result = await deps.update(app.appId, version);
      } catch (error) {
        deps.log(`[auto-update] The update of ${app.appId} threw: ${error instanceof Error ? error.message : String(error)}`);
        result = { kind: 'not-started', code: 'update-error' };
      }
    }
    const at = deps.now().toISOString();
    switch (result.kind) {
      case 'busy':
        // Another operation holds the app: it is not counted as tried (a later tick asks again), and the apps after
        // it go on meanwhile.
        state.attempted = state.attempted.filter(id => id !== tried);
        await deps.saveState(state);
        deps.log(`[auto-update] ${app.appId} is busy; it is tried again later in the window`);
        continue;
      case 'unchanged':
        delete state.apps[app.appId];
        break;
      case 'installed':
        delete state.apps[app.appId];
        await deps.recordHistory({ appId: app.appId, name, from: result.from || from, to: result.to || version, at, result: 'installed',
          ...(candidate?.releaseNotes ? { notes: candidate.releaseNotes } : {}) }).catch(error => deps.log(`[auto-update] History not written: ${String(error)}`));
        deps.log(`[auto-update] ${app.appId} updated to ${result.to || version}`);
        break;
      case 'held':
        await hold(deps, state, { appId: app.appId, name, from, version, code: result.code, night, now: deps.now(), message: messageFor(result.code), entry });
        break;
      case 'not-started': {
        const nights = entry?.outcome === 'skipped' ? entry.nights + 1 : 1;
        deps.log(`[auto-update] ${app.appId}: the update did not start (${result.code}); skipped ${nights} night(s)`);
        if (nights >= SKIPPED_NIGHTS_BEFORE_HELD) {
          const code = result.code === 'insufficient-recovery-capacity' ? 'skipped-nights-space' : 'skipped-nights';
          await hold(deps, state, { appId: app.appId, name, from, version, code, night, now: deps.now(),
            message: messageFor(code), entry, nights });
        } else {
          state.apps[app.appId] = { outcome: 'skipped', name, from, version, code: result.code, message: skippedMessage(result.code), nights, night, at };
        }
        break;
      }
      case 'rolled-back':
      case 'recovery-required': {
        const code = result.kind;
        const message = messageFor(code);
        state.apps[app.appId] = { outcome: 'failed', name, from, version, code, message, nights: 1, night, at };
        await deps.recordHistory({ appId: app.appId, name, from, to: version, at, result: code === 'rolled-back' ? 'rolled-back' : 'failed', reason: message })
          .catch(error => deps.log(`[auto-update] History not written: ${String(error)}`));
        await tell(deps, state, app.appId, { kind: 'failed', appId: app.appId, name, from, version, code, message });
        break;
      }
    }
    await deps.saveState(state);
    return `${result.kind}:${app.appId}`;
  }
  await deps.saveState(state);
  return 'nothing';
}

async function hold(deps: AutoUpdateDeps, state: AutoUpdateState, input: {
  appId: string; name: string; from: string; version: string; code: string; message: string; night: string; now: Date;
  entry: AppAutoUpdateEntry | null; nights?: number;
}): Promise<void> {
  state.apps[input.appId] = {
    outcome: 'held', name: input.name, from: input.from, version: input.version, code: input.code, message: input.message,
    nights: input.nights ?? 1, night: input.night, at: input.now.toISOString(),
  };
  deps.log(`[auto-update] ${input.appId} ${input.from} → ${input.version} held: ${input.code}`);
  await tell(deps, state, input.appId, { kind: 'held', appId: input.appId, name: input.name, from: input.from, version: input.version,
    code: input.code, message: input.message });
}

/** One notice per held or failed update: the entry remembers that the owner was told. */
async function tell(deps: AutoUpdateDeps, state: AutoUpdateState, appId: string, notice: AutoUpdateNotice): Promise<void> {
  const entry = state.apps[appId];
  if (!entry || entry.notified) return;
  try {
    await deps.notify(notice);
    entry.notified = true;
  } catch (error) {
    // Told on a later tick: the entry stays unnotified.
    deps.log(`[auto-update] Notice for ${appId} not sent: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Notices that could not be sent when their update ended, sent again (each tick, inside or outside the window). */
export async function sendPendingNotices(deps: Pick<AutoUpdateDeps, 'loadState' | 'saveState' | 'notify' | 'log'>): Promise<void> {
  const state = await deps.loadState();
  let changed = false;
  for (const [appId, entry] of Object.entries(state.apps)) {
    if (entry.notified || entry.outcome === 'skipped') continue;
    try {
      await deps.notify({ kind: entry.outcome === 'failed' ? 'failed' : 'held', appId, name: entry.name || appId, from: entry.from, version: entry.version,
        code: entry.code, message: entry.message });
      entry.notified = true;
      changed = true;
    } catch {
      // Tried again on the next tick.
    }
  }
  if (changed) await deps.saveState(state);
}

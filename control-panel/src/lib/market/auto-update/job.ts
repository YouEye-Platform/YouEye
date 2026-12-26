/**
 * Automatic updates at night: the Control Panel's job.
 *
 * Once a minute (`tick`), inside the box's update window (Settings → Updates, 03:00–05:00 box time by default), after
 * the System job of the night has finished or was not needed, and while no backup or restore runs, the job takes the
 * next update that is due and installs it. One update per tick, so updates run one at a time and every one starts
 * inside the window; one that started before the window ends finishes. An update is due the first night it is on
 * offer: one the box sees when the window opens, or that reaches it while the window is open (the markets and YouEye
 * AI's channel are read again every half hour of the window), installs in that window.
 *
 * First the parts of the System that run beside it (`SystemPartUpdate`), with the box's "Install YouEye updates
 * automatically" switch on: the system containers whose image this release pins differently from what runs (Pi-hole,
 * then Caddy, then PostgreSQL on its own major), then YouEye AI when its channel offers a newer release this YouEye can
 * run. Each goes through its manual path (the previous image or the old container kept, put back on a failed check).
 * A part that failed is not tried again that night; the next night tries it again, and after three nights it waits for
 * the owner. Then the apps, with the "Install app updates automatically" switch on, through the ordinary update
 * transaction (restore points first, rollback on failure).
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
import {
  currentEntry, currentPartEntry, type AppAutoUpdateEntry, type AutoUpdateState,
} from './state';
import type { InstalledApp } from '../installed-apps';
import type { InstallMetadata } from '../types';

/** Held: the update waits for the owner. */
export const HELD_CODES = new Set(['input-required', 'input-invalid', 'setup-changed', 'source-changed', 'source-not-accepted', 'source-unavailable',
  'web-page-changed', 'draft-needs-request', 'folders-widened', 'folders-refused']);
/** Nights an update may be skipped before it is held. */
export const SKIPPED_NIGHTS_BEFORE_HELD = 3;
/** Parts of the System: never taken as apps (the system containers and YouEye AI are `SystemPartUpdate`s). */
const SYSTEM_APP_IDS = new Set(['pointer', 'postgres', 'caddy', 'pihole', 'control', 'ui']);
/** The order the System's parts update in, by their app ids: DNS first, the database last, then YouEye AI. */
export const SYSTEM_PART_ORDER = ['pihole', 'caddy', 'postgres', 'pointer'] as const;
export type SystemPartId = typeof SYSTEM_PART_ORDER[number];
/** Inside the window the markets and YouEye AI's channel are read again this often, so what arrives meanwhile is seen. */
export const RECHECK_MS = 30 * 60_000;

export interface AutoUpdateSettingsView {
  /** "Install YouEye updates automatically": the System's parts follow it. */
  system: boolean;
  apps: boolean;
  window: { start: string; end: string };
  timezone: string;
}

export interface UpdateWindowView {
  inside: boolean;
  start: Date;
  end: Date;
}

/**
 * A part of the System the night may update: what runs (`from`) and what this release pins or YouEye AI's channel
 * offers (`version`). Only updates the job may install are listed: a tracked system container whose pin differs from
 * what runs, on its files' PostgreSQL major, and a YouEye AI release this YouEye can run.
 */
export interface SystemPartUpdate {
  id: SystemPartId;
  name: string;
  from: string;
  version: string;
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
  /** `addedSharedFolders`: shared folders the app uses from this update on (it mounts them at once). */
  | { kind: 'installed'; from: string; to: string; addedSharedFolders?: string[] }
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
  /** A part of the System (`SystemPartUpdate`), not an app. */
  part?: true;
  appId: string;
  name: string;
  from: string;
  version: string;
  code: string;
  message: string;
}

export interface AutoUpdateHistoryEntry {
  /** The app's id; for a part of the System its app id (`pihole`, `caddy`, `postgres`, `pointer`). */
  appId: string;
  name: string;
  from: string;
  to: string;
  at: string;
  result: 'installed' | 'rolled-back' | 'failed';
  notes?: string;
  reason?: string;
  /** Shared folders the app uses from this update on ("Audiobookshelf now uses the shared folder media"). */
  addedSharedFolders?: string[];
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
  /** The System's parts with an update the night may install (`SystemPartUpdate`). */
  systemParts(): Promise<SystemPartUpdate[]>;
  /** Update one part to exactly `version` (another by then: `not-started`, `version-changed`). */
  updateSystemPart(id: SystemPartId, version: string): Promise<AutomaticUpdateResult>;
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
 * - `due`: it is installed in the next window.
 */
export type AppAutoUpdateStanding = 'none' | 'off' | 'box-off' | 'pending' | 'held' | 'failed' | 'skipped' | 'due';

export function appStanding(input: {
  app: InstalledApp;
  meta: Pick<InstallMetadata, 'autoUpdate'> | null;
  state: AutoUpdateState;
  boxOn: boolean;
  pending: boolean;
}): { standing: AppAutoUpdateStanding; entry: AppAutoUpdateEntry | null } {
  const { app } = input;
  const version = offeredVersion(app);
  if (!version || app.updateBlocked || app.switchPending || SYSTEM_APP_IDS.has(app.appId)) return { standing: 'none', entry: null };
  const entry = currentEntry(input.state, app.appId, app.installedVersion, version);
  if (input.meta?.autoUpdate === false) return { standing: 'off', entry };
  if (!input.boxOn) return { standing: 'box-off', entry };
  if (input.pending) return { standing: 'pending', entry };
  if (entry && entry.outcome !== 'skipped') return { standing: entry.outcome, entry };
  return { standing: entry ? 'skipped' : 'due', entry };
}

/**
 * Where a part of the System stands: `box-off` (the System's switch is off: it installs only when someone updates it),
 * `held` (it failed or could not start three nights: it waits for the owner), `failed` (it failed tonight: the next
 * night tries again), `skipped` (it could not start: the next night tries again), else `due`.
 */
export function partStanding(input: { part: SystemPartUpdate; state: AutoUpdateState; boxOn: boolean; night: string | null }):
  { standing: AppAutoUpdateStanding; entry: AppAutoUpdateEntry | null } {
  const { part } = input;
  const entry = currentPartEntry(input.state, part.id, part.from, part.version);
  if (!input.boxOn) return { standing: 'box-off', entry };
  if (!entry) return { standing: 'due', entry };
  if (entry.outcome === 'held') return { standing: 'held', entry };
  // Tonight's failure stays failed until the night is over; an earlier night's is tried again.
  if (entry.outcome === 'failed') return { standing: entry.night === input.night ? 'failed' : 'due', entry };
  return { standing: 'skipped', entry };
}

const MESSAGES: Record<string, string> = {
  'input-required': 'This version needs a value from you. Update it yourself to give it.',
  'input-invalid': 'This version needs a value from you. Update it yourself to give it.',
  'setup-changed': 'This version runs new setup steps that need your approval. Update it yourself to approve them.',
  'folders-widened': 'This version wants more of the household folders. Update it yourself to allow it.',
  'folders-refused': 'This version uses household folders this box can\'t give it. Update it yourself to see why.',
  'source-changed': 'The app\'s Market source now points at another market. Choose its source on the app\'s page.',
  'source-not-accepted': 'The app\'s Market source is not accepted. Accept it or choose another source.',
  'source-unavailable': 'The app has no update source. Choose one on the app\'s page.',
  'skipped-nights-space': 'The update could not start three nights in a row: too little free space for its download and restore point. Free some space, then update it yourself.',
  'skipped-nights': 'The update could not start three nights in a row. Update it yourself to see why.',
  'web-page-changed': 'This version changes how the app is reached and needs you. Update it yourself.',
  'draft-needs-request': 'A newer draft of this app is installed only when its AI agent asks to update it and you allow that on the box.',
  'rolled-back': 'The update failed and the app was put back as it was. It is not tried again automatically.',
  'runtime-busy': 'The update failed and was rolled back: the app runs its previous version. A part of the app was still in use on the box. Restart the box, then update the app again.',
  'recovery-required': 'The update failed and the app waits for recovery. Open the app in Settings → Apps.',
};

/** What the owner is told about a part of the System (by code; the job's own codes, else the update's). */
const PART_MESSAGES: Record<string, string> = {
  'rolled-back': 'The update failed and was put back as it was. It is tried again the next night.',
  'recovery-required': 'The update failed and putting it back failed too. Open it in Settings → Apps and update it yourself.',
  'skipped-nights': 'The update did not go through three nights in a row. Update it yourself in Settings → Apps to see why.',
};

function partMessageFor(code: string): string {
  return PART_MESSAGES[code] ?? 'The update could not start. It is tried again the next night.';
}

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
  if (!settings.apps && !settings.system) return 'off';
  const window = deps.windowAt(deps.now(), settings.window, settings.timezone);
  if (!window.inside) return 'outside';
  if (!await deps.systemJobDoneSince(window.start) && !await systemWaitsOnlyForRecovery(deps, window.start)) return 'system-job';
  if (deps.backupOrRestoreRunning()) return 'backup';

  const night = window.start.toISOString();
  let state = await deps.loadState();
  if (state.night !== night) state = { ...state, night, attempted: [] };
  const checkedAt = Date.parse(state.checkedAt ?? '');
  const sinceCheck = deps.now().getTime() - checkedAt;
  // At the start of the night, then every half hour of it: an update that reaches the market while the window is open
  // installs in it.
  if (state.checked !== night || !Number.isFinite(sinceCheck) || sinceCheck >= RECHECK_MS || sinceCheck < 0) {
    try {
      await deps.refreshChecks();
    } catch (error) {
      deps.log(`[auto-update] The update check failed; the last results are used: ${error instanceof Error ? error.message : String(error)}`);
    }
    state.checked = night;
    state.checkedAt = deps.now().toISOString();
    await deps.saveState(state);
  }

  if (settings.system) {
    const outcome = await systemPartTick(deps, state, settings, night);
    if (outcome) return outcome;
  }
  if (!settings.apps) {
    await deps.saveState(state);
    return 'nothing';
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
      app, meta, state, boxOn: true, pending: deps.updatePending(app.appId),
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
          ...(candidate?.releaseNotes ? { notes: candidate.releaseNotes } : {}),
          ...(result.addedSharedFolders?.length ? { addedSharedFolders: [...result.addedSharedFolders] } : {}) })
          .catch(error => deps.log(`[auto-update] History not written: ${String(error)}`));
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
        // A rollback for a part still in use says what helps: a restart of the box.
        const code = result.kind === 'rolled-back' && result.code === 'runtime-busy' ? result.code : result.kind;
        const message = messageFor(code);
        state.apps[app.appId] = { outcome: 'failed', name, from, version, code, message, nights: 1, night, at };
        await deps.recordHistory({ appId: app.appId, name, from, to: version, at, result: result.kind === 'rolled-back' ? 'rolled-back' : 'failed', reason: message })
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

/**
 * The System's parts, one per tick in `SYSTEM_PART_ORDER`: what the tick did (`installed:pihole`, …), or null when no
 * part had anything to do tonight (the apps go next). A part busy with other work is asked again on a later tick, and
 * the parts after it wait: Caddy never goes before Pi-hole.
 */
async function systemPartTick(deps: AutoUpdateDeps, state: AutoUpdateState, settings: AutoUpdateSettingsView, night: string): Promise<string | null> {
  let parts: SystemPartUpdate[];
  try {
    parts = await deps.systemParts();
  } catch (error) {
    deps.log(`[auto-update] The System's parts could not be read; they wait for the next tick: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
  const byId = new Map(parts.map(part => [part.id, part] as const));
  // An entry about another update than the one on offer (someone updated the part, another pin came) is dropped. A
  // part missing from the list keeps its entry: a read that failed (Incus slow, the channel out of reach) must not
  // let a held update be tried again.
  for (const id of Object.keys(state.parts)) {
    const part = byId.get(id as SystemPartId);
    if (part && !currentPartEntry(state, id, part.from, part.version)) delete state.parts[id];
  }
  for (const id of SYSTEM_PART_ORDER) {
    const part = byId.get(id);
    if (!part) continue;
    const tried = attemptKey(part.id, part.version);
    if (state.attempted.includes(tried)) continue;
    const { standing, entry } = partStanding({ part, state, boxOn: true, night });
    if (standing === 'held' || standing === 'failed') continue;
    if (entry?.night === night) continue;
    if (!deps.windowAt(deps.now(), settings.window, settings.timezone).inside) { await deps.saveState(state); return 'window-closed'; }
    if (deps.backupOrRestoreRunning()) { await deps.saveState(state); return 'backup'; }

    state.attempted.push(tried);
    await deps.saveState(state);
    deps.log(`[auto-update] Updating ${part.id} ${part.from} → ${part.version}`);
    let result: AutomaticUpdateResult;
    try {
      result = await deps.updateSystemPart(part.id, part.version);
    } catch (error) {
      deps.log(`[auto-update] The update of ${part.id} threw: ${error instanceof Error ? error.message : String(error)}`);
      result = { kind: 'not-started', code: 'update-error' };
    }
    const at = deps.now().toISOString();
    const nights = (entry?.nights ?? 0) + 1;
    switch (result.kind) {
      case 'busy':
        // Asked again on a later tick, before anything after it.
        state.attempted = state.attempted.filter(key => key !== tried);
        await deps.saveState(state);
        deps.log(`[auto-update] ${part.id} is busy; it is tried again later in the window`);
        return `busy:${part.id}`;
      case 'unchanged':
        // Not on offer when it came to it (updated meanwhile, or a read that failed): its entry stays as it was.
        break;
      case 'installed':
        delete state.parts[part.id];
        await deps.recordHistory({ appId: part.id, name: part.name, from: result.from || part.from, to: result.to || part.version, at,
          result: 'installed' }).catch(error => deps.log(`[auto-update] History not written: ${String(error)}`));
        deps.log(`[auto-update] ${part.id} updated to ${result.to || part.version}`);
        break;
      case 'held':
      case 'not-started':
      case 'rolled-back':
      case 'recovery-required': {
        const failed = result.kind === 'rolled-back' || result.kind === 'recovery-required';
        if (failed) {
          await deps.recordHistory({ appId: part.id, name: part.name, from: part.from, to: part.version, at,
            result: result.kind === 'rolled-back' ? 'rolled-back' : 'failed', reason: partMessageFor(result.kind) })
            .catch(error => deps.log(`[auto-update] History not written: ${String(error)}`));
        }
        // The notice of an earlier night about the same update is not sent again.
        const notified = entry?.notified;
        if (result.kind === 'recovery-required') {
          // Neither the new nor the old image runs: nothing is tried again until the owner updates or repairs it.
          state.parts[part.id] = { outcome: 'held', name: part.name, from: part.from, version: part.version, code: 'recovery-required',
            message: partMessageFor('recovery-required'), nights, night, at };
          await tellPart(deps, state, part, { kind: 'failed', code: 'recovery-required' });
        } else if (nights >= SKIPPED_NIGHTS_BEFORE_HELD) {
          // One notice per update: one told as failed is not told again when it is held.
          state.parts[part.id] = { outcome: 'held', name: part.name, from: part.from, version: part.version, code: 'skipped-nights',
            message: partMessageFor('skipped-nights'), nights, night, at, ...(notified ? { notified } : {}) };
          await tellPart(deps, state, part, { kind: 'held', code: 'skipped-nights' });
        } else if (failed) {
          state.parts[part.id] = { outcome: 'failed', name: part.name, from: part.from, version: part.version, code: result.kind,
            message: partMessageFor(result.kind), nights, night, at, ...(notified ? { notified } : {}) };
          await tellPart(deps, state, part, { kind: 'failed', code: result.kind });
        } else {
          const code = result.code;
          deps.log(`[auto-update] ${part.id}: the update did not start (${code}); skipped ${nights} night(s)`);
          state.parts[part.id] = { outcome: 'skipped', name: part.name, from: part.from, version: part.version, code,
            message: partMessageFor(code), nights, night, at, ...(notified ? { notified } : {}) };
        }
        break;
      }
    }
    await deps.saveState(state);
    return `${result.kind}:${part.id}`;
  }
  return null;
}

/** One notice per part and update (a later night's failure of the same update is not told again). */
async function tellPart(deps: AutoUpdateDeps, state: AutoUpdateState, part: SystemPartUpdate, notice: { kind: 'held' | 'failed'; code: string }): Promise<void> {
  const entry = state.parts[part.id];
  if (!entry || entry.notified) return;
  try {
    await deps.notify({ kind: notice.kind, part: true, appId: part.id, name: part.name, from: part.from, version: part.version,
      code: notice.code, message: entry.message });
    entry.notified = true;
  } catch (error) {
    deps.log(`[auto-update] Notice for ${part.id} not sent: ${error instanceof Error ? error.message : String(error)}`);
  }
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
  const entries = [
    ...Object.entries(state.apps).map(([appId, entry]) => ({ appId, entry, part: false })),
    ...Object.entries(state.parts).map(([appId, entry]) => ({ appId, entry, part: true })),
  ];
  for (const { appId, entry, part } of entries) {
    if (entry.notified || entry.outcome === 'skipped') continue;
    try {
      await deps.notify({ kind: entry.outcome === 'failed' ? 'failed' : 'held', ...(part ? { part: true as const } : {}), appId,
        name: entry.name || appId, from: entry.from, version: entry.version, code: entry.code, message: entry.message });
      entry.notified = true;
      changed = true;
    } catch {
      // Tried again on the next tick.
    }
  }
  if (changed) await deps.saveState(state);
}

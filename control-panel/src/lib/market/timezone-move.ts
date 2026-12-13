/**
 * The box's time zone reaching the apps (`YOUEYE_TIMEZONE` and the values manifests give from `${platform.timezone}`,
 * written by `propagateTimezoneToApps`, each app restarted once):
 *  - at once, when the owner changes the zone in Settings → Updates (`moveAppsToTimezoneNow`), or when the Control
 *    Panel sees it changed by other means while it runs (the CLI's `youeye updates timezone`);
 *  - otherwise in the update window (`timezoneMoveTick`, once a minute): an app that holds another zone is moved, one
 *    app per tick, after the night's System job and app updates and while no backup or restore runs; each app once a
 *    night at most. That is how apps installed before the box had a zone of its own (they hold UTC) take it after an
 *    update to this release: in the next night, not in a burst of restarts at the update; and how a move that failed
 *    is tried again.
 * A zone set for the first time (setup, the first start's zone from the first admin's profile) is not a change: its
 * apps move in the window.
 *
 * The dashboard (its app gateway's `platform` answer, `ui/timezone.ts`) gets the zone first at a change, and at the
 * next tick whenever this Control Panel has not given it the zone yet (a start, setup, a failed try): a write, no
 * restart.
 *
 * Pi-hole (`TZ` of its container, pihole-timezone.ts) is one more item after the apps, in the update window only, also
 * after a zone change: its restart drops the home network's DNS for some seconds, and nothing in it needs the zone
 * sooner. Same rules as an app: after the night's other work, never started during a backup or restore, once a night
 * at most (a night is the window's start, which a zone change of another offset moves: a new night).
 */

import type { PropagationResult } from './propagation';
import type { InstallMetadata, VariableContext } from './types';

export interface TimezoneMoveSettings {
  timezone: string;
  timezoneSet: boolean;
  window: { start: string; end: string };
  /** The zone apps get (`platformTimezoneOf`), handed to the dashboard; `timezone` when not given. */
  platformZone?: string;
}

export interface TimezoneMoveDeps {
  now(): Date;
  settings(): Promise<TimezoneMoveSettings>;
  windowAt(now: Date, window: TimezoneMoveSettings['window'], zone: string): { inside: boolean; start: Date };
  /** The night's System job and app updates are done with the window that began at `windowStart` (or are off). */
  nightWorkDone(windowStart: Date): Promise<boolean>;
  backupOrRestoreRunning(): boolean;
  /** The `${platform.*}` values as they are now. */
  platform(): Promise<VariableContext['platform']>;
  listApps(): Promise<InstallMetadata[]>;
  /** Every container of the app holds the zone, with no restart owed. */
  holds(app: InstallMetadata, platform: VariableContext['platform']): Promise<boolean>;
  /** `propagateTimezoneToApps`: the given apps, or every app. */
  move(apps?: InstallMetadata[]): Promise<PropagationResult>;
  /** Pi-hole holds the zone, with no restart owed (no Pi-hole: true). */
  piholeHolds(zone: string): Promise<boolean>;
  /** `giveDashboardTimezone`: the dashboard's copy of the zone (its platform answer); never throws. */
  dashboard(zone: string): Promise<boolean>;
  /** `movePiholeToTimezone`: the zone written and Pi-hole restarted ('stopped': it reads it at its next start). */
  movePihole(zone: string): Promise<'restarted' | 'stopped' | 'held'>;
  log(message: string): void;
}

/** Pi-hole's entry in a night's `tried`: no app is called so (app ids are lowercase). */
const PIHOLE = 'Pi-hole';

interface MoveState {
  /** The zone last seen set (null before the first look, or while none is set). */
  lastZone: string | null;
  busy: boolean;
  /** Why a run was asked for while a move went (null: none): it runs after that move, the night's one included. */
  again: string | null;
  night: string;
  tried: Set<string>;
  /** The night whose apps and Pi-hole all held the zone at a look: not looked at again that night (until a change). */
  settled: string;
}

// One state per process, also when Next bundles this module more than once (the route and the job).
const stateKey = Symbol.for('youeye.timezone-move');
const holder = globalThis as typeof globalThis & { [stateKey]?: MoveState };
const freshState = (): MoveState => ({ lastZone: null, busy: false, again: null, night: '', tried: new Set(), settled: '' });
const state = (): MoveState => (holder[stateKey] ??= freshState());

/** For specs: forget what was seen and tried. */
export function resetTimezoneMoveState(): void {
  holder[stateKey] = freshState();
}

function report(deps: Pick<TimezoneMoveDeps, 'log'>, zone: string, result: PropagationResult, why: string): void {
  if (result.appsUpdated.length) deps.log(`[timezone] ${why}: ${result.appsUpdated.join(', ')} now on ${zone}`);
  if (result.appsFailed.length) {
    deps.log(`[timezone] ${why}: not moved to ${zone} yet (tried again in the update window): ${result.errors.join('; ')}`);
  }
}

/**
 * Every app that doesn't hold the zone, at once, one app at a time. A run asked for while one goes is run again
 * after it, so the last zone written wins. `zone`, when given, is the zone just written: the job does not take it for
 * a change made elsewhere.
 */
export async function moveAppsToTimezoneNow(deps: Pick<TimezoneMoveDeps, 'move' | 'platform' | 'dashboard' | 'log'>, why: string, zone?: string): Promise<void> {
  const s = state();
  if (zone) s.lastZone = zone;
  // A settled night looks again: Pi-hole moves in this window if it still holds another zone and was not tried yet.
  s.settled = '';
  if (s.busy) {
    s.again = why;
    return;
  }
  s.busy = true;
  try {
    do {
      why = s.again ?? why;
      s.again = null;
      try {
        const target = (await deps.platform()).timezone;
        // The dashboard first: one quick write, and apps asking it for the platform's details get the new zone at once.
        await deps.dashboard(target);
        report(deps, target, await deps.move(), why);
      } catch (error) {
        deps.log(`[timezone] ${why}: the apps were not moved yet (tried again in the update window): ${error instanceof Error ? error.message : String(error)}`);
      }
    } while (s.again !== null);
  } finally {
    s.busy = false;
  }
}

/** One pass: a zone changed elsewhere moves every app at once; in the window, at most one app (or Pi-hole) is moved. */
export async function timezoneMoveTick(deps: TimezoneMoveDeps): Promise<string> {
  const s = state();
  const settings = await deps.settings();
  if (settings.timezoneSet) {
    const before = s.lastZone;
    s.lastZone = settings.timezone;
    if (before !== null && before !== settings.timezone) {
      // While a move runs (a save's, or the night's app), the change runs right after it.
      await moveAppsToTimezoneNow(deps, `the time zone changed to ${settings.timezone}`);
      if (!s.busy) return 'changed';
    }
  } else {
    s.lastZone = null;
  }
  // Nothing when the dashboard was given this zone already; else (a start, setup, the CLI, a failed try) now.
  await deps.dashboard(settings.platformZone ?? settings.timezone);
  if (s.busy) return 'busy';
  const window = deps.windowAt(deps.now(), settings.window, settings.timezone);
  if (!window.inside) return 'outside';
  if (deps.backupOrRestoreRunning()) return 'backup';
  if (!await deps.nightWorkDone(window.start)) return 'waiting';
  const night = window.start.toISOString();
  if (s.night !== night) {
    s.night = night;
    s.tried = new Set();
  }
  if (s.settled === night) return 'nothing';
  const platform = await deps.platform();
  const apps = [...await deps.listApps()].sort((a, b) => a.appId.localeCompare(b.appId));
  for (const app of apps) {
    if (s.tried.has(app.appId)) continue;
    let holds: boolean;
    try {
      holds = await deps.holds(app, platform);
    } catch (error) {
      // Its containers can't be read now: not tonight.
      s.tried.add(app.appId);
      deps.log(`[timezone] ${app.appId}: its containers could not be read: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (holds) continue;
    s.tried.add(app.appId);
    s.busy = true;
    try {
      report(deps, platform.timezone, await deps.move([app]), 'moved in the update window');
    } catch (error) {
      deps.log(`[timezone] ${app.appId}: not moved to ${platform.timezone} tonight: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      s.busy = false;
    }
    // A zone saved while this app moved: every app moves now, as the save asked.
    if (s.again !== null) await moveAppsToTimezoneNow(deps, s.again);
    return `moved:${app.appId}`;
  }
  if (await movePiholeInWindow(deps, s, platform.timezone)) return 'moved:pihole';
  // Every app and Pi-hole hold the zone (or were tried tonight): the rest of the night has nothing to look at. A zone
  // changed since moves every app at once (above) and looks again (Pi-hole, if not tried tonight).
  s.settled = night;
  return 'nothing';
}

/** Pi-hole, after the apps: true when it was moved (or tried) at this tick. */
async function movePiholeInWindow(deps: TimezoneMoveDeps, s: MoveState, zone: string): Promise<boolean> {
  if (s.tried.has(PIHOLE)) return false;
  try {
    if (await deps.piholeHolds(zone)) return false;
  } catch (error) {
    s.tried.add(PIHOLE);
    deps.log(`[timezone] Pi-hole: its container could not be read: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
  s.tried.add(PIHOLE);
  s.busy = true;
  try {
    const moved = await deps.movePihole(zone);
    deps.log(moved === 'restarted' ? `[timezone] Pi-hole now on ${zone}`
      : moved === 'stopped' ? `[timezone] Pi-hole now on ${zone} from its next start (it is stopped)`
        : `[timezone] Pi-hole already on ${zone}`);
  } catch (error) {
    deps.log(`[timezone] Pi-hole: not moved to ${zone} tonight (tried again in the next update window): ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    s.busy = false;
  }
  if (s.again !== null) await moveAppsToTimezoneNow(deps, s.again);
  return true;
}

/**
 * Whether the night's other work is done, from the app update job's outcome of this minute: with app updates on, once
 * none is left to try (`nothing`; the job waited for the System job itself); with them off, once the System job is.
 * Anything else (an update ran, the job waits for the System job or a backup, it failed) waits.
 */
export function nightWorkDoneAfter(outcome: string, systemJobDoneSince: (windowStart: Date) => Promise<boolean>):
  TimezoneMoveDeps['nightWorkDone'] {
  return async (windowStart) => outcome === 'nothing' || (outcome === 'off' && await systemJobDoneSince(windowStart));
}

/** The live deps, given whether the night's other work is done (the app job's outcome of this minute). */
export function serverTimezoneMoveDeps(nightWorkDone: TimezoneMoveDeps['nightWorkDone']): TimezoneMoveDeps {
  return {
    now: () => new Date(),
    settings: async () => {
      const { platformTimezoneOf, readAutoUpdateSettings } = await import('@/lib/updates/auto-settings');
      const settings = await readAutoUpdateSettings();
      return { ...settings, platformZone: platformTimezoneOf(settings) };
    },
    windowAt: (now, window, zone) => windowAtImpl!(now, window, zone),
    nightWorkDone,
    backupOrRestoreRunning: () => backupRunningImpl?.() ?? true,
    platform: async () => (await import('./platform-env')).platformRenderContext(),
    listApps: async () => (await import('./metadata')).listInstalledApps(),
    holds: async (app, platform) => (await import('./propagation')).appHoldsTimezone(app, platform),
    move: async (apps) => (await import('./propagation')).propagateTimezoneToApps(apps),
    piholeHolds: async (zone) => (await import('@/lib/infrastructure/pihole-timezone')).piholeHoldsTimezone(zone),
    movePihole: async (zone) => (await import('@/lib/infrastructure/pihole-timezone')).movePiholeToTimezone(zone),
    dashboard: async (zone) => (await import('@/lib/ui/timezone')).giveDashboardTimezone(zone),
    log: (message) => console.log(message),
  };
}

let windowAtImpl: TimezoneMoveDeps['windowAt'] | null = null;
let backupRunningImpl: (() => boolean) | null = null;

/** Loads what the synchronous deps call, before the first tick. */
export async function loadTimezoneMoveParts(): Promise<void> {
  windowAtImpl ??= (await import('@/lib/updates/auto-settings')).windowAt;
  backupRunningImpl ??= (await import('@/lib/backup/platform-backup')).isBackupOrRestoreRunning;
}

/** Settings → Updates saved a zone: its apps move now, in the background. */
export function startTimezoneMoveAfterSave(zone: string): void {
  void loadTimezoneMoveParts()
    .then(() => moveAppsToTimezoneNow(serverTimezoneMoveDeps(async () => false), `the time zone changed to ${zone} in Settings`, zone))
    .catch((error) => console.warn(`[timezone] the apps were not moved to ${zone}: ${error instanceof Error ? error.message : String(error)}`));
}

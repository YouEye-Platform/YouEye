/**
 * The setup page's side of the apps picked during setup (docs/control-panel.md, "Apps picked during setup"): what the
 * "Setting up your home" screen shows and where Continue goes. Plain functions, so the page's states are tested
 * without a browser (tests/setup-app-picker.spec.ts).
 */
// No import of starter-apps.ts: it reads the Market on the server, and this file runs in the browser.
import type { HouseholdFolderView } from '@/lib/market/household-lines';

/** The messages' key of an app's line (`starterApps.apps.<key>`): paperless-ngx → paperlessNgx. */
export function starterAppMessageKey(appId: string): string {
  return appId.replace(/-([a-z0-9])/g, (_, next: string) => next.toUpperCase());
}

export interface PickerApp {
  id: string;
  name: string;
  icon: string | null;
  /** Its picture for dark mode, or `tile`. */
  iconDark?: string;
  /** What it will see of the household folders, and whether it reaches the internet; missing when it sees none. */
  folders?: { view: HouseholdFolderView; internet: boolean };
}
export interface PickerGroup { id: string; apps: PickerApp[] }

/** The list as the screen shows it: still loading, the groups, or the one line that it can't be loaded. */
export type PickerList =
  | { state: 'loading' }
  | { state: 'ready'; groups: PickerGroup[] }
  | { state: 'unavailable' };

/** What `GET /api/setup/app-picks` answers. */
export interface PicksAnswer {
  groups?: PickerGroup[];
  reason?: string;
  exists: boolean;
  apps: string[];
  confirmed: boolean;
}

/**
 * The picks in the list's order, each once: the order they install in (the server orders them the same way). Without
 * the list, as given.
 */
export function orderedPicks(list: PickerList, ids: Iterable<string>): string[] {
  const wanted = [...new Set(ids)];
  if (list.state !== 'ready') return wanted;
  const order = list.groups.flatMap((group) => group.apps.map((app) => app.id));
  return [...order.filter((id) => wanted.includes(id)), ...wanted.filter((id) => !order.includes(id))];
}

/** The list a GET answer gives the screen: no groups (or an empty list) is the "can't be loaded" line. */
export function listOf(answer: PicksAnswer): PickerList {
  const groups = (answer.groups ?? []).filter((group) => group.apps.length > 0);
  return !answer.reason && groups.length > 0 ? { state: 'ready', groups } : { state: 'unavailable' };
}

/** The picked apps in list order, for their icons, count and names at the bottom (one the list no longer has: its id). */
export function pickedApps(list: PickerList, picks: readonly string[]): PickerApp[] {
  const apps = new Map(list.state === 'ready' ? list.groups.flatMap((group) => group.apps.map((app) => [app.id, app] as const)) : []);
  return orderedPicks(list, picks).map((id) => apps.get(id) ?? { id, name: id, icon: null });
}

/**
 * What the screen's actions show beside the picked apps. Continue is there through the whole step: off, with its reason,
 * while setup runs or the Control Panel restarts after it (`waiting`); after a failed step Try again takes its place.
 */
export type ProvisioningActions = 'waiting' | 'continue' | 'retry';

export function provisioningActions(state: { error: boolean; isComplete: boolean; serverReady: boolean }): ProvisioningActions {
  if (state.error) return 'retry';
  return state.isComplete && state.serverReady ? 'continue' : 'waiting';
}

/**
 * After setup's last step: the screen stays (no jump to the next one) and shows Continue once the Control Panel answers
 * again; with the certificate upload choice the Control Panel does not restart, so at once.
 */
export function afterSetupCompletes(tlsChoice: string): 'wait-for-control-panel' | 'show-continue' {
  return tlsChoice === 'upload' ? 'show-continue' : 'wait-for-control-panel';
}

/** Where Continue goes once the picks are passed on: the certificate upload step, or the "server is ready" page. */
export function continueTarget(tlsChoice: string): 'upload-step' | 'setup-complete' {
  return tlsChoice === 'upload' ? 'upload-step' : 'setup-complete';
}

/**
 * Opening the setup address again after setup finished: picks kept and not yet passed on reopen this screen ready
 * (Continue passes them on); confirmed picks, none kept, or no answer go to the "server is ready" page as before.
 */
export function reloadAfterSetup(picks: Pick<PicksAnswer, 'exists' | 'confirmed'> | null): 'ready-picker' | 'setup-complete' {
  return picks?.exists && !picks.confirmed ? 'ready-picker' : 'setup-complete';
}

/** Whether Continue has anything to pass on: a kept file (even an emptied one), or picks not yet saved. */
export function needsConfirm(state: { stored: boolean; picks: readonly string[] }): boolean {
  return state.stored || state.picks.length > 0;
}

/** One outcome of a confirmed pick, as `GET /api/setup/app-picks` answers it. */
export type PickOutcomeView =
  | { appId: string; name: string; state: 'queued' }
  | { appId: string; name: string; state: 'skipped'; code: string };

/** What `/setup-complete` says about the picks, above its own content. */
export type InstallNextLine =
  | { kind: 'installing'; names: string[] }
  | { kind: 'skipped'; name: string; code: string }
  | { kind: 'none' };

const SKIP_CODES = new Set(['installed', 'queued', 'gone', 'tooNew', 'other']);

/**
 * The lines for `/setup-complete`: no file, nothing (a box set up before the picker, or never shown it); an emptied
 * list, "No apps picked"; else what installs next and one line per skipped pick. Picks not passed on yet (the
 * hand-off passes them on) are named as installing next, by the list's names.
 */
export function installNextLines(picks: { exists: boolean; apps: string[]; confirmed: boolean; outcomes?: PickOutcomeView[] }, names: ReadonlyMap<string, string>): InstallNextLine[] {
  if (!picks.exists) return [];
  if (picks.apps.length === 0) return [{ kind: 'none' }];
  if (!picks.confirmed) return [{ kind: 'installing', names: picks.apps.map((id) => names.get(id) ?? id) }];
  const outcomes = picks.outcomes ?? [];
  const queued = outcomes.filter((outcome) => outcome.state === 'queued').map((outcome) => outcome.name);
  return [
    ...(queued.length > 0 ? [{ kind: 'installing' as const, names: queued }] : []),
    ...outcomes.flatMap((outcome) => outcome.state === 'skipped'
      ? [{ kind: 'skipped' as const, name: outcome.name, code: SKIP_CODES.has(outcome.code) ? outcome.code : 'other' }] : []),
  ];
}

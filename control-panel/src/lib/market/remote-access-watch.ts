/**
 * The watch over away-from-home apps (remote-access.ts): every 10 minutes, and a minute after a change, the Control
 * Panel reads each such app's state. "Error" that lasts two reads, and "sign in" or "waiting" (an approval, a resource
 * to update) once the app was connected, open a System health issue and send administrators one notice ("Tailscale on
 * Home needs you to sign in again"); connected again, the issue is resolved and the notice withdrawn. The dashboard's How to connect page learns whether the app is connected.
 *
 * What it sent is kept in a small state file, so a restart neither sends a notice twice nor loses one to withdraw.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { SentNotice } from '@/lib/health/notification-bridge';
import type { AppManifest, InstallMetadata, RemoteAccessSpec } from './types';
import { readRemoteAccessStatus, type RemoteAccessStatus } from './remote-access';
import { forgetRemoteAccessConnected, setRemoteAccessConnected } from './remote-access-state';

export const WATCH_INTERVAL_MS = 10 * 60_000;
export const NUDGE_DELAY_MS = 60_000;
const STATE_FILE = process.env.YOUEYE_AWAY_FROM_HOME_STATE || '/var/lib/youeye/state/away-from-home.json';

export interface WatchedApp {
  /** The last state read. */
  state: RemoteAccessStatus['state'];
  /** The notices sent for the open issue (or not withdrawn yet); absent when none is open. */
  notices?: SentNotice[];
  /** It was connected at least once: a sign-in or an approval before that is the setup, not one needed "again". */
  connectedOnce?: boolean;
  /** The installation read: an app removed and installed again between two reads starts over. */
  installationId?: string;
}

export interface WatchState { apps: Record<string, WatchedApp> }

export interface WatchDeps {
  installedApps(): Promise<InstallMetadata[]>;
  readManifest(appId: string): Promise<AppManifest>;
  status(meta: InstallMetadata, spec: RemoteAccessSpec): Promise<RemoteAccessStatus>;
  load(): Promise<WatchState>;
  save(state: WatchState): Promise<void>;
  /** Count one "needs you" read (two in a row open the issue); returns whether the issue is open now. */
  observe(appId: string, title: string, body: string): Promise<boolean>;
  resolve(appId: string): Promise<void>;
  notify(input: { appId: string; title: string; message: string }): Promise<SentNotice[]>;
  withdraw(notices: SentNotice[]): Promise<void>;
  /** The words of a notice, in the box's language. */
  words(input: { network: string; box: string; state: NoticeState; routes: RemoteAccessSpec['routes'] }): Promise<{ title: string; message: string }>;
  boxName(): Promise<string>;
  /** Tell the dashboard the app is connected or not now. */
  publish(meta: InstallMetadata): Promise<void>;
}

export function issueId(appId: string): string {
  return `app.${appId}.away-from-home`;
}

type NoticeState = 'sign-in' | 'waiting' | 'error';
const NEEDS_YOU = new Set<RemoteAccessStatus['state']>(['sign-in', 'waiting', 'error']);
/** Before the app was connected once, a sign-in or an approval is the setup its settings lead through, not a notice. */
const SETUP_STATES = new Set<RemoteAccessStatus['state']>(['sign-in', 'waiting']);

/** One pass over the away-from-home apps (or only `only`). Returns the state each app was read in. */
export async function watchRemoteAccessApps(deps?: WatchDeps, only?: string): Promise<Record<string, RemoteAccessStatus['state']>> {
  const call = deps ?? await watchDeps();
  const state = await call.load();
  const seen: Record<string, RemoteAccessStatus['state']> = {};
  const installed = await call.installedApps();
  let box: string | null = null;
  for (const meta of installed) {
    if (only && meta.appId !== only) continue;
    if (meta.lifecycleState === 'installing') continue;
    let spec: RemoteAccessSpec | undefined;
    try {
      spec = (await call.readManifest(meta.appId)).capabilities?.remote_access;
    } catch {
      continue;
    }
    if (!spec) continue;
    const status = await call.status(meta, spec);
    seen[meta.appId] = status.state;
    let previous: WatchedApp | undefined = state.apps[meta.appId];
    if (previous?.installationId && meta.installationId && previous.installationId !== meta.installationId) {
      // Removed and installed again between two reads: the old install's issue and notices go, its setup starts over.
      await call.resolve(meta.appId).catch(() => undefined);
      if (previous.notices) await call.withdraw(previous.notices).catch(() => undefined);
      previous = undefined;
    }
    const watched: WatchedApp = previous ?? { state: status.state };
    if (meta.installationId) watched.installationId = meta.installationId;
    const connectedChanged = setRemoteAccessConnected(meta.appId, status.state === 'connected');
    if (status.state === 'connected') watched.connectedOnce = true;
    // A first sign-in or approval is the setup the app's settings lead through; only one that comes back later (a key
    // expired, a new address whose route nobody approved yet, a resource still on the old address) needs a notice.
    const needsYou = NEEDS_YOU.has(status.state) && (!SETUP_STATES.has(status.state) || watched.connectedOnce === true);
    try {
      if (needsYou) {
        box ??= await call.boxName().catch(() => 'YouEye');
        const words = await call.words({ network: spec.network, box, state: status.state as NoticeState, routes: spec.routes });
        const open = await call.observe(meta.appId, words.title, status.message ? `${words.message} ${status.message}` : words.message);
        if (open && !watched.notices) {
          watched.notices = await call.notify({ appId: meta.appId, title: words.title, message: words.message });
        }
      } else if (status.state === 'connected') {
        await call.resolve(meta.appId);
        if (watched.notices) {
          // Kept when it could not be withdrawn: the next read tries again.
          await call.withdraw(watched.notices).then(() => {
            delete watched.notices;
          }, (error) => {
            console.warn(`[remote-access] the notice about ${meta.appId} could not be withdrawn: ${error instanceof Error ? error.message : error}`);
          });
        }
      } else if (!watched.notices) {
        // Starting, stopped, not known, or a first sign-in or approval: no issue yet, so the next "needs you" read
        // starts counting again.
        await call.resolve(meta.appId);
      }
    } catch (error) {
      console.warn(`[remote-access] the state of ${meta.appId} could not be reported: ${error instanceof Error ? error.message : error}`);
    }
    watched.state = status.state;
    state.apps[meta.appId] = watched;
    if (connectedChanged) await call.publish(meta).catch(() => undefined);
  }
  // Apps no longer installed (or no longer away-from-home apps): their issue and notices go.
  if (!only) {
    for (const appId of Object.keys(state.apps)) {
      if (appId in seen) continue;
      const gone = state.apps[appId];
      await call.resolve(appId).catch(() => undefined);
      forgetRemoteAccessConnected(appId);
      if (gone.notices && !await call.withdraw(gone.notices).then(() => true, () => false)) {
        // Tried again at the next pass.
        gone.state = 'unknown';
        continue;
      }
      delete state.apps[appId];
    }
  }
  await call.save(state);
  return seen;
}

async function loadState(file = STATE_FILE): Promise<WatchState> {
  try {
    const value = JSON.parse(await readFile(file, 'utf8')) as WatchState;
    return value && typeof value === 'object' && value.apps && typeof value.apps === 'object' ? value : { apps: {} };
  } catch {
    return { apps: {} };
  }
}

async function saveState(state: WatchState, file = STATE_FILE): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  await rename(temporary, file);
}

async function watchDeps(): Promise<WatchDeps> {
  const [{ scanInstalledApps }, { readInstalledAppManifest }, issues, bridge] = await Promise.all([
    import('./metadata'), import('./frozen-manifest'), import('@/lib/health/issues'), import('@/lib/health/notification-bridge'),
  ]);
  return {
    installedApps: async () => (await scanInstalledApps()).apps,
    readManifest: readInstalledAppManifest,
    status: (meta, spec) => readRemoteAccessStatus(meta, spec),
    load: () => loadState(),
    save: (state) => saveState(state),
    observe: async (appId, title, body) => Boolean(await issues.observeIssue({
      id: issueId(appId), severity: 'warning', source: 'away-from-home', title, body, fixable: false, debounce: 2,
    })),
    resolve: (appId) => issues.resolveIssue(issueId(appId)),
    notify: async ({ appId, title, message }) => {
      const result = await bridge.sendNotificationToUI({
        title, message, type: 'warning', source: 'system', userId: null, actionUrl: noticeUrl(appId),
      });
      // Nobody told (no administrator yet, the database away): no notices kept, so the next read sends it again.
      if (result.created === 0) throw new Error(result.errors.join('; ') || 'no administrator was notified');
      return result.notices;
    },
    withdraw: bridge.withdrawNotificationsInUI,
    words: async ({ network, box, state, routes }) => {
      const { spineClient } = await import('@/lib/spine/client');
      const t = await awayFromHomeTranslator(await spineClient.getConfig().then((config) => config.language, () => 'en'));
      return noticeWords(t, { network, box, state, routes });
    },
    boxName: async () => {
      const { getPlatformContext } = await import('./platform-env');
      return (await getPlatformContext()).siteName || 'YouEye';
    },
    publish: async (meta) => {
      const { readInstalledAppManifest: read } = await import('./frozen-manifest');
      const { syncAppManifestObjectToUI } = await import('./ui-manifest-sync');
      await syncAppManifestObjectToUI(meta.appId, await read(meta.appId) as unknown as Record<string, unknown>);
    },
  };
}

/** Where a notice leads: Away from home on the app's page (its Access tab), which signs the app in and says what is wrong. */
export function noticeUrl(appId: string): string {
  return `/settings/apps/${encodeURIComponent(appId)}#away-from-home`;
}

/** A notice's title and message for an app in `state` (messages `awayFromHome.notice`). */
export function noticeWords(
  t: (key: string, values: Record<string, string>) => string,
  input: { network: string; box: string; state: NoticeState; routes: RemoteAccessSpec['routes'] },
): { title: string; message: string } {
  const { network, box } = input;
  const kind = input.state === 'sign-in' ? 'signIn'
    : input.state === 'error' ? 'error'
    : input.routes === 'dashboard' ? 'resource' : 'approve';
  return { title: t(`notice.${kind}Title`, { network, box }), message: t(`notice.${kind}Message`, { network, box }) };
}

/** The notices' words in `language` (messages `awayFromHome.notice`; English for what a language lacks). */
export async function awayFromHomeTranslator(language: unknown): Promise<(key: string, values: Record<string, string>) => string> {
  const [{ createTranslator }, english, { mergeMessages }, { resolvePreferredLocale }] = await Promise.all([
    import('next-intl'), import('../../../messages/en.json'), import('../../../../shared/message-catalog'), import('@/i18n/config'),
  ]);
  const locale = resolvePreferredLocale(null, language);
  const selected = locale === 'en' ? english.default : (await import(`../../../messages/${locale}.json`)).default;
  const messages = mergeMessages(english.default, selected) as { awayFromHome: Record<string, unknown> };
  const t = createTranslator({ locale, messages: { awayFromHome: messages.awayFromHome }, namespace: 'awayFromHome' });
  return (key, values) => t(key as never, values as never);
}

/**
 * The loop's state lives on globalThis: Next bundles the routes and the start-up code apart, each with its own copy of
 * this module, and a nudge from a route must move the one loop instead of starting another. Passes run one at a time;
 * a nudge that comes during a pass runs another pass once it ends.
 */
interface WatchLoop {
  started: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  running: boolean;
  again: boolean;
}

function watchLoop(): WatchLoop {
  const holder = globalThis as unknown as { __youeyeAwayFromHomeWatchLoop?: WatchLoop };
  return holder.__youeyeAwayFromHomeWatchLoop ??= { started: false, timer: null, running: false, again: false };
}

function schedule(delay: number): void {
  const loop = watchLoop();
  if (loop.timer) clearTimeout(loop.timer);
  loop.timer = setTimeout(() => void runPass(), delay);
  loop.timer.unref?.();
}

async function runPass(): Promise<void> {
  const loop = watchLoop();
  loop.timer = null;
  if (loop.running) {
    loop.again = true;
    return;
  }
  loop.running = true;
  try {
    await watchRemoteAccessApps();
  } catch (error) {
    console.warn(`[remote-access] the watch failed: ${error instanceof Error ? error.message : error}`);
  } finally {
    loop.running = false;
    if (loop.again) {
      loop.again = false;
      schedule(0);
    } else if (!loop.timer) {
      schedule(WATCH_INTERVAL_MS);
    }
  }
}

/** Start the watch: a first pass two minutes after start, then every 10 minutes. */
export function startRemoteAccessWatch(): void {
  const loop = watchLoop();
  if (loop.started) return;
  loop.started = true;
  if (!loop.timer && !loop.running) schedule(2 * 60_000);
}

/** After a change (an install, a switch, a sign-in): read again in a minute. */
export function nudgeRemoteAccessWatch(): void {
  schedule(NUDGE_DELAY_MS);
}

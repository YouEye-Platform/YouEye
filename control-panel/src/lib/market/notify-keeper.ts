/**
 * Keeps apps' notifications into YouEye as they should be (docs/app-notifications.md): every minute, and in a moment
 * after an app job or a change of people.
 *
 * - The dashboard has the box's people and each app's current state; what it has of an app that is gone goes.
 * - What could not be finished in an app (it was stopped, its setup file failed, a restore) is done once it runs.
 * - Each person is set up in the apps where that is needed (`notify-people.ts`).
 * - Messages that wait for who may see their item are sorted, and people's own lists in apps are read (`notify-fetch.ts`).
 *
 * An app another operation holds is left for the next pass. A failure of one app holds up no other.
 */
import { notifyDirectoryDigest, type NotifyDirectoryPerson } from '../../../../shared/app-notify';
import { errorText } from '@/lib/log';
import type { NotifyBridge } from './notify-bridge';
import type { AppNotifyStore, NotifyVariables } from './app-notify';
import { notifyVariables } from './app-notify';
import { isUnsettled, type ManagedNotify, type NotifyApp } from './managed-notify';
import { fetchInboxes, sortItems, type NotifyFetchDeps } from './notify-fetch';
import { clearPeople, isAppBusy, notifiesByPersonKey, setUpPeople, type NotifyKeyPerson, type NotifyPeopleDeps } from './notify-people';
import type { AppManifest, InstallMetadata, VariableContext } from './types';

const EVERY_MS = 60_000;
const FIRST_MS = 15_000;
const SOON_MS = 2_000;
const INBOX_EVERY_MS = 2 * 60_000;
const RETRY_FIRST_MS = 60_000;
const RETRY_LAST_MS = 60 * 60_000;
const REQUEST_MS = 15_000;
const MAX_ANSWER_BYTES = 4 << 20;

export interface NotifyKeeperDeps {
  store: AppNotifyStore;
  bridge: NotifyBridge;
  notify: Pick<ManagedNotify, 'settle' | 'syncDashboard'>;
  people(): Promise<NotifyDirectoryPerson[]>;
  /** Everyone YouEye ID has, read now: also who is turned off or removed but can still come back. */
  everyone(): Promise<string[]>;
  apps(): Promise<InstallMetadata[]>;
  manifest(appId: string): Promise<AppManifest>;
  /** The app is not installed (a record that can't be read is not "gone"). */
  gone(appId: string): Promise<boolean>;
  running(meta: InstallMetadata): Promise<boolean>;
  busy(appId: string): boolean;
  hold<T>(appId: string, work: () => Promise<T>): Promise<T>;
  personDeps: NotifyPeopleDeps;
  fetchDeps: NotifyFetchDeps;
  now(): number;
  log(message: string): void;
}

export function createNotifyKeeper(deps: NotifyKeeperDeps) {
  /** Failures in a row of an app's own setup, and when the next try is due. */
  const failing = new Map<string, { failures: number; next: number }>();
  const looked = new Map<string, number>();
  const problems = new Map<string, string>();

  /** `work`, its failure logged once while it stays the same. */
  async function guarded(what: string, work: () => Promise<unknown>): Promise<boolean> {
    try {
      await work();
      problems.delete(what);
      return true;
    } catch (error) {
      const problem = errorText(error);
      if (problems.get(what) !== problem) deps.log(`${what}: ${problem}`);
      problems.set(what, problem);
      return false;
    }
  }

  /** A person removed for good leaves no address behind. */
  async function forgetPeople(appId: string, active: ReadonlySet<string>): Promise<void> {
    const people = (await deps.store.people(appId)).filter((person) => !active.has(person));
    const inboxes = (await deps.store.inboxPeople(appId)).filter((person) => !active.has(person));
    if (!people.length && !inboxes.length) return;
    // Asked after the files were listed, so someone who is new is among them. An empty list is YouEye ID not ready, never "nobody".
    const known = new Set(await deps.everyone());
    if (!known.size) return;
    for (const person of people) if (!known.has(person)) await deps.store.removePerson(appId, person);
    for (const person of inboxes) if (!known.has(person)) await deps.store.removeInbox(appId, person);
  }

  /** `get`, but someone the app left without an answer once is not asked about again in this pass: it may be hanging. */
  function patient(fetchDeps: NotifyFetchDeps): NotifyFetchDeps {
    const silent = new Set<string>();
    return { ...fetchDeps, get: async (appId, person, path, headers) => {
      if (silent.has(person)) return { status: 0, body: '' };
      const answer = await fetchDeps.get(appId, person, path, headers);
      if (answer.status === 0) silent.add(person);
      return answer;
    } };
  }

  async function tick(): Promise<void> {
    const people = await deps.people();
    const dashboard = await deps.bridge.state();
    if (dashboard.people !== notifyDirectoryDigest(people)) await deps.bridge.savePeople(people);
    const active = new Set(people.map((person) => person.id));
    const reading: Promise<unknown>[] = [];
    const told = new Map(dashboard.apps.map((app) => [app.appId, app]));
    for (const meta of await deps.apps()) {
      const { appId } = meta;
      if (meta.lifecycleState === 'installing') { told.delete(appId); continue; }
      const state = await deps.store.state(appId).catch(() => null);
      if (!state) continue;
      const row = told.get(appId);
      told.delete(appId);
      await guarded(appId, async () => {
        const app: NotifyApp = { meta, manifest: await deps.manifest(appId) };
        await forgetPeople(appId, active);
        await deps.notify.syncDashboard(app, row?.digest);
        if (deps.busy(appId)) return;
        await finish(app);
        const now = await deps.store.state(appId);
        // Nothing here is for one person at a time: the containers need not be asked whether they run.
        if (!now || isUnsettled(app, now) || !notifiesByPersonKey(app) || !await deps.running(meta)) return;
        if (!now.enabled) return clearPeople(app, deps.personDeps);
        await setUpPeople(app, deps.personDeps);
        const { notify } = app.manifest;
        // Reading in the apps holds none of them, so they are read side by side: a slow one is waited for only here.
        const fetchDeps = patient(deps.fetchDeps);
        if (notify?.items && row?.waiting) reading.push(guarded(`${appId} items`, () => sortItems(appId, notify.items!.path, fetchDeps)));
        if (notify?.inbox && deps.now() - (looked.get(appId) ?? -Infinity) >= INBOX_EVERY_MS) {
          looked.set(appId, deps.now());
          reading.push(guarded(`${appId} inboxes`, () => fetchInboxes(appId, notify.inbox!, fetchDeps)));
        }
      });
    }
    await Promise.all(reading);
    for (const appId of told.keys()) await guarded(appId, async () => { if (await deps.gone(appId) || !await deps.store.state(appId)) await deps.bridge.remove(appId); });
  }

  /** What is still to do in the app itself, tried again later each time it fails. */
  async function finish(app: NotifyApp): Promise<void> {
    const { appId } = app.meta;
    const state = await deps.store.state(appId);
    if (!isUnsettled(app, state)) { failing.delete(appId); return; }
    const failure = failing.get(appId);
    if (failure && deps.now() < failure.next) return;
    try {
      await deps.hold(appId, () => deps.notify.settle(app));
      failing.delete(appId);
    } catch (error) {
      const failures = (failure?.failures ?? 0) + 1;
      failing.set(appId, { failures, next: deps.now() + Math.min(RETRY_LAST_MS, RETRY_FIRST_MS * 2 ** Math.min(10, failures - 1)) });
      throw error;
    }
  }

  return { tick };
}

// ─── The box ──────────────────────────────────────────────

async function boxDeps(): Promise<NotifyKeeperDeps> {
  const [{ appNotifyStore }, { dashboardNotifyBridge }, { boxManagedNotify }, metadata, { readInstalledAppManifest }, admission, network, identity, keys,
    { vaultStore, usableKey }, { runningAppContainers }, { withAppNetworkOperationLock }] = await Promise.all([
    import('./app-notify'), import('./notify-bridge'), import('./managed-notify'), import('./metadata'), import('./frozen-manifest'),
    import('./update-admission'), import('@/lib/incus/app-network'), import('@/lib/identity/store'), import('@/lib/vault/keys'),
    import('@/lib/vault/store'), import('./app-inputs-settings'), import('@/lib/incus/app-network-ipam'),
  ]);
  const notify = await boxManagedNotify();
  const vault = vaultStore();
  /** `read` again at most every few seconds: a pass asks YouEye ID the same for every app. */
  const shared = <T>(read: () => Promise<T>) => {
    let last: { at: number; value: Promise<T> } | undefined;
    return () => {
      if (!last || performance.now() - last.at > 10_000) {
        const value = read();
        last = { at: performance.now(), value };
        value.catch(() => { if (last?.value === value) last = undefined; });
      }
      return last.value;
    };
  };
  const active = shared(async () => (await identity.listIdentityUsers()).filter((user) => user.is_active && !identity.isPersonRemoved(user)));
  const running = async (meta: InstallMetadata) => meta.containers.length > 0 && (await runningAppContainers(meta)).length === meta.containers.length;
  const hold = <T>(appId: string, work: () => Promise<T>) => admission.withAppLifecycle(appId,
    () => withAppNetworkOperationLock(appId, 'notify', work));
  const addresses = async (appId: string, token: string): Promise<NotifyVariables> => {
    const gateway = await network.getAppBridgeGatewayIP(appId);
    if (!gateway) throw new Error('the app\'s network could not be read');
    return notifyVariables(gateway, token);
  };
  const admissions = shared(async () => (await import('@/lib/drive/admitted')).admittedNow());
  const admitted = async (appId: string) => new Set((await admissions()).get(appId) ?? []);
  const signIns = shared(async () => (await import('@/lib/admission/store')).listAppSignIns());
  const signedIn = async (appId: string) => {
    try {
      return (await signIns()).filter((row) => row.app_id === appId).map((row) => row.user_id);
    } catch (error) {
      // An older YouEye ID beside this Control Panel, for a moment in an update.
      if (error instanceof Error && error.name === 'IdentityOperationMissingError') return [];
      throw error;
    }
  };
  const refused = async (appId: string, person: string, key: string) => {
    await keys.personKeyRefused(appId, person, key).catch((error) => console.warn(`[app-notify] ${appId}: a refused key: ${errorText(error)}`));
  };
  return {
    store: appNotifyStore, bridge: dashboardNotifyBridge, notify, running, hold,
    people: async () => (await active()).map((user) => ({
      id: user.id, username: user.username, email: user.email ?? '', admin: user.is_admin || (user.groups ?? []).includes('admin'),
    })),
    everyone: async () => (await identity.listIdentityUsers()).map((user) => user.id),
    apps: metadata.listReadableInstalledApps,
    manifest: readInstalledAppManifest,
    gone: async (appId) => await metadata.readInstallMetadata(appId) === null,
    busy: admission.isAppHeld,
    personDeps: {
      store: appNotifyStore,
      auth: ({ manifest }) => keys.personKeyAuthOf(manifest.api),
      candidates: async (appId): Promise<NotifyKeyPerson[]> => {
        const may = await admitted(appId);
        const known = new Set([...await signedIn(appId), ...await vault.people(appId)]);
        return (await active()).filter((user) => may.has(user.id) && known.has(user.id))
          .map((user) => ({ id: user.id, username: user.username, email: user.email ?? '', name: user.name }));
      },
      key: async (appId, person, make) => {
        try {
          const { key, entry } = await keys.personKeyFor(appId, person, undefined, { make });
          return { key, kept: entry.kept ?? {} };
        } catch (error) {
          if (error instanceof keys.PersonKeyError || isAppBusy(error)) return null;
          throw error;
        }
      },
      refused,
      token: (app, person) => notify.ensurePersonToken(app, person),
      addresses,
      runSetup: async ({ meta, manifest }, person, { key, kept }, variables, remove) => {
        const [{ runSetup }, { installedSetupVariables, setupContainers }] = await Promise.all([import('./setup-runner'), import('./setup-context')]);
        await hold(meta.appId, async () => runSetup(manifest, 'notify-user', {
          appId: meta.appId, containers: setupContainers(manifest, meta), remove, deadlineMs: 60_000,
          variables: {
            ...await installedSetupVariables(manifest, meta), notify: variables, vault: { ...kept, key },
            person: { sub: person.id, username: person.username, email: person.email, name: person.name },
          } as Partial<VariableContext>,
        }));
      },
      now: () => new Date(),
    },
    fetchDeps: {
      store: appNotifyStore, bridge: dashboardNotifyBridge,
      keyed: async (appId) => {
        const may = await admitted(appId);
        const people: string[] = [];
        for (const person of await vault.people(appId)) if (may.has(person) && usableKey(await vault.read(appId, person))) people.push(person);
        return people;
      },
      get: (appId, person, path, headers) => readAsPerson(appId, person, path, headers, refused),
      now: () => new Date(),
    },
    now: () => performance.now(),
    log: (message) => console.warn(`[app-notify] ${message}`),
  };
}

/** GET a path of the app with the person's key, inside the app's own network; status 0 when it did not answer. */
async function readAsPerson(appId: string, person: string, path: string, headers: Record<string, string> | undefined,
  refused: (appId: string, person: string, key: string) => Promise<void>): Promise<{ status: number; body: string }> {
  const [keys, { getUserById }, { readInstallMetadata }, { readInstalledAppManifest }, { setupContainers }, { incusSetupTransport }] = await Promise.all([
    import('@/lib/vault/keys'), import('@/lib/identity/store'), import('./metadata'), import('./frozen-manifest'), import('./setup-context'), import('./setup-transport'),
  ]);
  const meta = await readInstallMetadata(appId);
  const user = await getUserById(person);
  if (!meta || !user) return { status: 0, body: '' };
  const manifest = await readInstalledAppManifest(appId);
  const { key, entry, scheme } = await keys.personKeyFor(appId, person, undefined, { make: false });
  const auth = keys.personKeyHeader(scheme, key, entry.kept?.user || user.username);
  const main = manifest.containers.find((spec) => spec.primary) ?? manifest.containers[0];
  if (!auth || !main?.port) return { status: 0, body: '' };
  const address = await incusSetupTransport.address(setupContainers(manifest, meta)[main.name], appId);
  const origin = `http://${address.includes(':') ? `[${address}]` : address}:${main.port}`;
  const url = new URL(`${origin}${path}`);
  if (url.origin !== new URL(origin).origin) throw new Error('the path leaves the app');
  let answer;
  try {
    answer = await incusSetupTransport.fetch(url.toString(), {
      method: 'GET', headers: { accept: 'application/json', ...headers, [auth.name]: auth.value }, timeoutMs: REQUEST_MS, maxBytes: MAX_ANSWER_BYTES,
    });
  } catch {
    return { status: 0, body: '' };
  }
  if (answer.status === 401) await refused(appId, person, key);
  return answer;
}

// The timer lives on globalThis: Next bundles the routes and the start-up code apart, each with its own copy of this module.
const keeperKey = Symbol.for('youeye.notify-keeper');
interface KeeperState { started: boolean; timer: NodeJS.Timeout | null; running: boolean; again: boolean; keeper: ReturnType<typeof createNotifyKeeper> | null; problem: string }
const keeperGlobal = globalThis as typeof globalThis & { [keeperKey]?: KeeperState };
const keeperState = keeperGlobal[keeperKey] ??= { started: false, timer: null, running: false, again: false, keeper: null, problem: '' };

async function pass(): Promise<void> {
  if (keeperState.running) { keeperState.again = true; return; }
  keeperState.running = true;
  try {
    keeperState.keeper ??= createNotifyKeeper(await boxDeps());
    await keeperState.keeper.tick();
    keeperState.problem = '';
  } catch (error) {
    // The dashboard or YouEye ID is not there yet (a start, an update): said once, tried again.
    const problem = errorText(error);
    if (problem !== keeperState.problem) console.warn(`[app-notify] ${problem}`);
    keeperState.problem = problem;
  } finally {
    keeperState.running = false;
    schedule(keeperState.again ? SOON_MS : EVERY_MS);
    keeperState.again = false;
  }
}

function schedule(delayMs: number): void {
  if (keeperState.timer) clearTimeout(keeperState.timer);
  keeperState.timer = setTimeout(() => { keeperState.timer = null; void pass(); }, delayMs);
  keeperState.timer.unref?.();
}

/** Started once, with the Control Panel (`instrumentation.ts`). */
export function startNotifyKeeper(firstMs = FIRST_MS): void {
  if (keeperState.started) return;
  keeperState.started = true;
  schedule(firstMs);
}

/** An app or the people changed: a pass in a moment (several changes together make one). */
export function requestNotifyPass(): void {
  if (!keeperState.started) return;
  if (keeperState.running) keeperState.again = true;
  else schedule(SOON_MS);
}

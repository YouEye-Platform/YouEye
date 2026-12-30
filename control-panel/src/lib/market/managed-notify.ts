/**
 * An app's notifications into YouEye, on and off (docs/app-notifications.md): Settings → Apps → the app →
 * Notifications, `GET|PUT /api/market/app/<id>/notify`, the install and the keeper (`notify-keeper.ts`).
 *
 * - On: the app gets a token; its settings that use `${notify.*}` are written again and it restarts when there are
 *   any; `setup/notify.yaml` sets up an app that takes them through its own API. The dashboard gets the token's
 *   SHA-256. An app without `notify:` can be turned on too: YouEye changes nothing in it, the admin gives it an address.
 * - Off: the dashboard refuses the app from that moment; `remove:` takes the address out of the app, its settings are
 *   written again with every address empty, and the token goes.
 *
 * What could not be finished (the app is stopped, a step failed) is kept in the state and done by the keeper. The
 * caller holds the app (`withAppLifecycle`, then its network lock, as for a change of inputs) for everything that
 * touches the app itself; what the dashboard is told runs under a queue of its own per app, never the other way round.
 */
import {
  appNotifyDigest, isNotifySubject, type AppNotifyProjection, type NotifyAudience,
} from '../../../../shared/app-notify';
import { errorText } from '@/lib/log';
import {
  newNotifyToken, notifyTokenHash, notifyVariables, type AppNotifyStore, type NotifyPerson, type NotifyState, type NotifyVariables,
} from './app-notify';
import { usesNotify } from './app-format/variables';
import { readStoredInputs } from './app-inputs';
import { applyRenders, templateRenders, withInputs, type InputRender, type InputSettingsDeps } from './app-inputs-settings';
import { setupFor } from './setup-runner';
import { NotifyBridgeError, type NotifyBridge } from './notify-bridge';
import type { AppManifest, InstallMetadata, VariableContext } from './types';

export class ManagedNotifyError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
    this.name = 'ManagedNotifyError';
  }
}

export interface AppNotifyStatus {
  appId: string;
  enabled: boolean;
  /** Who gets a message that names no person. */
  audience: NotifyAudience;
  /** YouEye sets the app up by itself (`notify:`); false: the admin gives the app an address by hand. */
  automatic: boolean;
  /** The app still has to be set up (`setup`) or cleared (`remove`); the keeper tries again. */
  pending: 'setup' | 'remove' | null;
  /** Why the last try failed. */
  problem: string | null;
  /** The addresses for this app and its token; null while they are off. */
  addresses: NotifyVariables | null;
}

/** The same for one person: their own address, or how far YouEye got setting the app up for them. */
export interface PersonNotifyStatus {
  enabled: boolean;
  /** Null: the app has nothing to set up per person, so they may make an address and enter it themselves. */
  setup: 'done' | 'waiting' | null;
  addresses: NotifyVariables | null;
}

export interface NotifyApp {
  meta: InstallMetadata;
  manifest: AppManifest;
}

export interface ManagedNotifyDeps {
  store: AppNotifyStore;
  bridge: NotifyBridge;
  readMetadata(appId: string): Promise<InstallMetadata | null>;
  readManifest(appId: string): Promise<AppManifest>;
  /** The address the app reaches the box at, on its own network. */
  gateway(appId: string): Promise<string | null>;
  /** The app's own id of each person, as `setup/api-user.yaml` kept it under `name`: by YouEye ID subject. */
  accounts(appId: string, name: string): Promise<Map<string, string>>;
  render(): Promise<Pick<InputSettingsDeps, 'context' | 'writeContainer' | 'writeFile' | 'restart' | 'enforceFile' | 'store'>>;
  /** Whether every container of the app runs (its setup files talk to it). */
  running(meta: InstallMetadata): Promise<boolean>;
  runSetup(app: NotifyApp, notify: NotifyVariables, remove: boolean): Promise<void>;
}

/** Who gets a message that names no person, when neither the admin nor the manifest says: an app wired by hand is most often an admin's tool. */
const UNDECLARED_AUDIENCE: NotifyAudience = 'admins';

/** The state without these marks. */
function without(state: NotifyState, ...marks: Array<'pending' | 'render' | 'token' | 'ran'>): NotifyState {
  const rest = { ...state };
  for (const mark of marks) delete rest[mark];
  return rest;
}

/** What is still to do in the app itself. An update that brought `setup/notify.yaml` to an app that has them on counts. */
export function isUnsettled({ manifest }: Pick<NotifyApp, 'manifest'>, state: NotifyState | null): boolean {
  if (!state) return false;
  return Boolean(state.pending || state.render || (state.enabled ? !state.ran && setupFor(manifest, 'notify') : state.token));
}

// Next bundles each route and the start-up code apart, each with its own copy of this module: what they share is here.
const sharedKey = Symbol.for('youeye.managed-notify');
interface Shared { queues: Map<string, Promise<unknown>>; problems: Map<string, string> }
const sharedGlobal = globalThis as typeof globalThis & { [sharedKey]?: Shared };
const shared = sharedGlobal[sharedKey] ??= { queues: new Map(), problems: new Map() };

/** One change of an app's tokens and revision at a time in this process. */
async function exclusive<T>(appId: string, work: () => Promise<T>): Promise<T> {
  const previous = shared.queues.get(appId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(work);
  shared.queues.set(appId, next);
  try {
    return await next;
  } finally {
    if (shared.queues.get(appId) === next) shared.queues.delete(appId);
  }
}

export function managedNotify(deps: ManagedNotifyDeps) {
  const { store, bridge } = deps;

  async function installed(appId: string): Promise<NotifyApp> {
    const meta = await deps.readMetadata(appId);
    if (!meta) throw new ManagedNotifyError(404, 'Installed app not found');
    if (meta.lifecycleState === 'installing') throw new ManagedNotifyError(409, 'The app is still being installed');
    return { meta, manifest: await deps.readManifest(appId) };
  }

  const audienceOf = (manifest: AppManifest, state: NotifyState | null): NotifyAudience =>
    state?.audience ?? manifest.notify?.audience ?? UNDECLARED_AUDIENCE;

  async function status(appId: string): Promise<AppNotifyStatus> {
    const { manifest } = await installed(appId);
    const state = await store.state(appId);
    const pending = state?.pending ?? (state?.render ? (state.enabled ? 'setup' : 'remove') : null);
    return {
      appId,
      enabled: state?.enabled === true,
      audience: audienceOf(manifest, state),
      automatic: Boolean(manifest.notify),
      pending,
      problem: pending ? shared.problems.get(appId) ?? null : null,
      addresses: state?.enabled ? notifyVariables(await deps.gateway(appId), state.token) : null,
    };
  }

  // ─── What the dashboard is told ───────────────────────────

  async function projection({ meta, manifest }: NotifyApp, state: NotifyState): Promise<Omit<AppNotifyProjection, 'revision'>> {
    const base = { appId: meta.appId, audience: audienceOf(manifest, state), items: Boolean(manifest.notify?.items) };
    if (!state.enabled || !state.token) return { ...base, enabled: false, tokenSha256: null, people: [] };
    const accounts = manifest.notify?.account ? await deps.accounts(meta.appId, manifest.notify.account) : new Map<string, string>();
    const tokens = new Map<string, string>();
    for (const person of await store.people(meta.appId)) {
      const own = await store.person(meta.appId, person);
      if (own) tokens.set(person, notifyTokenHash(own.token));
    }
    const account = (person: string) => {
      const value = accounts.get(person);
      return value && value.length <= 200 && !/[\u0000-\u001f\u007f]/.test(value) ? value : null;
    };
    return {
      ...base, enabled: true, tokenSha256: notifyTokenHash(state.token),
      people: [...new Set([...tokens.keys(), ...accounts.keys()])].filter(isNotifySubject).sort()
        .map((id) => ({ id, tokenSha256: tokens.get(id) ?? null, account: account(id) })),
    };
  }

  /** Tell the dashboard `next`, then keep it (cut off in between, the keeper tells it what is kept). In the app's queue. */
  async function publish(app: NotifyApp, next: NotifyState): Promise<NotifyState> {
    const told = await projection(app, next);
    let revision = next.revision + 1;
    let held = await bridge.publish({ ...told, revision });
    // The dashboard is ahead of this state: a restore brought back an older one.
    if (held !== null) {
      revision = held + 1;
      held = await bridge.publish({ ...told, revision });
      if (held !== null) throw new NotifyBridgeError('the dashboard holds a newer state of this app');
    }
    const saved = { ...next, revision };
    await store.saveState(app.meta.appId, saved);
    return saved;
  }

  const commit = (app: NotifyApp, next: (current: NotifyState) => NotifyState) => exclusive(app.meta.appId, async () =>
    publish(app, next(await store.state(app.meta.appId) ?? { enabled: false, revision: 0 })))
    .catch((error) => {
      if (error instanceof NotifyBridgeError) {
        throw new ManagedNotifyError(503, `Nothing was changed: ${error.message}. Try again in a moment.`, 'dashboard-unavailable');
      }
      throw error;
    });

  /** A note in the state that the dashboard need not know. */
  const note = (appId: string, change: (state: NotifyState) => NotifyState) => exclusive(appId, async () => {
    const state = await store.state(appId);
    if (state) await store.saveState(appId, change(state));
  });

  /** The dashboard has something else than what is kept here (or nothing): tell it. `digest`: what it has. */
  async function syncDashboard(app: NotifyApp, digest: string | undefined): Promise<boolean> {
    return exclusive(app.meta.appId, async () => {
      const state = await store.state(app.meta.appId);
      if (!state || (!state.enabled && digest === undefined)) return false;
      if (appNotifyDigest(await projection(app, state)) === digest) return false;
      await publish(app, state);
      return true;
    });
  }

  // ─── What changes in the app ──────────────────────────────

  /** What a change renders, resolved before anything is written. */
  async function rendersOf({ meta, manifest }: NotifyApp, notify: NotifyVariables): Promise<{ renders: InputRender[]; ctx: Partial<VariableContext>; call: Awaited<ReturnType<ManagedNotifyDeps['render']>> } | null> {
    const texts = [...Object.values(manifest.env_mapping ?? {}), ...manifest.containers.flatMap((spec) => [...Object.values(spec.environment ?? {}), ...(spec.command ? [JSON.stringify(spec.command)] : [])]),
      ...(manifest.configFiles ?? []).map((file) => file.template)];
    if (!texts.some(usesNotify)) return null;
    const call = await deps.render();
    const ctx = { ...withInputs(manifest, await call.context(meta, manifest), await readStoredInputs(meta.appId, manifest, call.store)), notify };
    const renders = templateRenders(manifest, meta, ctx, usesNotify);
    return renders.length ? { renders, ctx, call } : null;
  }

  async function variables(appId: string, token: string | undefined): Promise<NotifyVariables> {
    const gateway = await deps.gateway(appId);
    if (!gateway) throw new ManagedNotifyError(503, 'The app\'s network could not be read. Try again in a moment.', 'network-unavailable');
    return notifyVariables(gateway, token);
  }

  /**
   * Bring the app in line with the state: `remove:` first (it needs the app and the old address), then the settings,
   * then `setup/notify.yaml`. A stopped app keeps what needs it running for later. The caller holds the app.
   */
  async function settle(app: NotifyApp): Promise<void> {
    const { appId } = app.meta;
    let state = await store.state(appId);
    if (!state || !isUnsettled(app, state)) return;
    if (state.enabled && !state.pending && !state.ran && setupFor(app.manifest, 'notify')) {
      await note(appId, (current) => ({ ...current, pending: 'setup' }));
      state = { ...state, pending: 'setup' };
    }
    try {
      const running = await deps.running(app.meta);
      if (!state.enabled && state.pending === 'remove' && running) {
        await deps.runSetup(app, await variables(appId, state.token), true);
        await note(appId, (state) => without(state, 'pending'));
      }
      if (state.render) {
        const plan = await rendersOf(app, await variables(appId, state.enabled ? state.token : undefined));
        if (plan) await applyRenders(app.meta, plan.renders, plan.ctx, plan.call as InputSettingsDeps);
        await note(appId, (state) => without(state, 'render'));
      }
      if (state.enabled && state.pending === 'setup' && running) {
        await deps.runSetup(app, await variables(appId, state.token), false);
        await note(appId, (state) => ({ ...without(state, 'pending'), ran: true }));
      }
      state = await store.state(appId);
      if (state && !state.enabled && !state.pending && !state.render && state.token) await note(appId, (current) => without(current, 'token'));
      shared.problems.delete(appId);
    } catch (error) {
      shared.problems.set(appId, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  /**
   * The admin's change. A failure before the app is touched changes nothing; settings that could not be written turn
   * them off again; a setup file that failed leaves them on and is tried again (`pending`, `problem`).
   */
  async function change(appId: string, wanted: { enabled?: boolean; audience?: NotifyAudience }): Promise<AppNotifyStatus> {
    const app = await installed(appId);
    const before = await store.state(appId);
    const enabled = wanted.enabled ?? before?.enabled ?? false;
    // Turned on: the audience the admin saw stays theirs, also when an update of the app brings another default.
    const audience = wanted.audience ?? before?.audience ?? (enabled && !before?.enabled ? audienceOf(app.manifest, before) : undefined);
    if (enabled === (before?.enabled ?? false)) {
      if (audience !== before?.audience) await commit(app, (state) => ({ ...state, audience }));
      return status(appId);
    }
    if (!app.meta.containers.length) throw new ManagedNotifyError(400, 'This app has no container that could send notifications');
    const file = setupFor(app.manifest, 'notify');
    if (enabled) {
      // The address may still be in the app while its `remove:` waits: the same token keeps working there.
      const token = before?.pending === 'remove' && before.token ? before.token : newNotifyToken('app');
      let plan: Awaited<ReturnType<typeof rendersOf>>;
      try {
        plan = await rendersOf(app, await variables(appId, token));
      } catch (error) {
        if (error instanceof ManagedNotifyError) throw error;
        console.warn(`[app-notify] ${appId}: a template could not be rendered: ${errorText(error)}`);
        throw new ManagedNotifyError(409, 'A setting of the app that uses its notifications also needs a credential this box cannot read back, '
          + 'so nothing was changed. An update of the app sets it instead.', 'notify-render-failed');
      }
      await commit(app, (state) => ({
        ...without(state, 'pending', 'render', 'ran'), enabled: true, token, ...(audience ? { audience } : {}), ...(file ? { pending: 'setup' as const } : {}), ...(plan ? { render: true as const } : {}),
      }));
      try {
        await settle(app);
      } catch (error) {
        // Settings that could not be written: back to off, so the app is not left half set up. The admin sees the first failure.
        if ((await store.state(appId))?.render) {
          await turnOff(app).catch((failure) => console.error(`[app-notify] ${appId}: could not be turned off again: ${errorText(failure)}`));
          throw error;
        }
        console.warn(`[app-notify] ${appId}: setup/notify.yaml: ${errorText(error)}`);
      }
    } else {
      await turnOff(app, audience).catch((error) => {
        if (error instanceof ManagedNotifyError) throw error;
        console.warn(`[app-notify] ${appId}: it is off, but the app could not be cleared: ${errorText(error)}`);
      });
    }
    return status(appId);
  }

  async function turnOff(app: NotifyApp, audience?: NotifyAudience): Promise<void> {
    const clears = Boolean(setupFor(app.manifest, 'notify')?.remove?.length);
    await commit(app, (state) => ({
      ...without(state, 'pending', 'render', 'ran'), enabled: false, ...(audience ? { audience } : {}), ...(clears ? { pending: 'remove' as const } : {}), render: true as const,
    }));
    await store.forgetInboxes(app.meta.appId);
    await settle(app);
  }

  /** A message to the admin who asks, sent as the app would send it. */
  async function test(appId: string, username: string, words: (app: string) => { title: string; message: string }): Promise<void> {
    const { manifest } = await installed(appId);
    const state = await store.state(appId);
    if (!state?.enabled || !state.token) throw new ManagedNotifyError(409, 'Notifications from this app are off', 'notify-off');
    try {
      const { title, message } = words(manifest.metadata.name || appId);
      await bridge.sendTest(state.token, username, title, message);
    } catch (error) {
      if (!(error instanceof NotifyBridgeError)) throw error;
      throw new ManagedNotifyError(503, `The message was not taken: ${error.message}. Try again in a moment.`, 'dashboard-unavailable');
    }
  }

  // ─── Install, restore ─────────────────────────────────────

  /**
   * Before the install renders the app's environment. A new app that asks for them (`notify:`) has them on. An app
   * whose data came back keeps what it had, and is set up again, for its network (so its address) may be another one.
   */
  async function beforeInstall(appId: string, manifest: AppManifest, dataCameBack: boolean): Promise<void> {
    const file = setupFor(manifest, 'notify');
    const state = await store.state(appId);
    if (state) {
      const mark = state.enabled ? (file ? 'setup' as const : undefined) : state.pending;
      await store.saveState(appId, { ...without(state, 'pending', 'render', 'ran'), ...(mark ? { pending: mark } : {}) });
      for (const person of await store.people(appId)) {
        const own = await store.person(appId, person);
        if (own?.setup) await store.savePerson(appId, person, { token: own.token });
      }
      await store.forgetInboxes(appId);
      return;
    }
    if (!manifest.notify || dataCameBack) return;
    await store.saveState(appId, { enabled: true, token: newNotifyToken('app'), revision: 1, ...(file ? { pending: 'setup' as const } : {}) });
  }

  /** The app's setup file ran in the install: nothing is left for the keeper. */
  const installedSetup = (appId: string) => note(appId, (state) => ({ ...without(state, 'pending'), ran: true }));

  // ─── A person's own address ───────────────────────────────

  async function personAddress(appId: string, person: string): Promise<PersonNotifyStatus> {
    const { manifest } = await installed(appId);
    if (!(await store.state(appId))?.enabled) return { enabled: false, setup: null, addresses: null };
    const own = await store.person(appId, person);
    // YouEye enters it for each person: nobody has to see it.
    if (setupFor(manifest, 'notify-user')) return { enabled: true, setup: own?.setup?.state === 'done' ? 'done' : 'waiting', addresses: null };
    return { enabled: true, setup: null, addresses: own ? notifyVariables(await deps.gateway(appId), own.token) : null };
  }

  /** The dashboard learns `value` (null: none) for the person; what was kept comes back when it does not. */
  const savePersonAddress = (app: NotifyApp, person: string, value: NotifyPerson | null) => exclusive(app.meta.appId, async () => {
    const { appId } = app.meta;
    const state = await store.state(appId);
    if (!state?.enabled) throw new ManagedNotifyError(409, 'Notifications from this app are off', 'notify-off');
    const before = await store.person(appId, person);
    const write = (next: NotifyPerson | null) => next ? store.savePerson(appId, person, next) : store.removePerson(appId, person);
    await write(value);
    try {
      await publish(app, state);
    } catch (error) {
      await write(before);
      if (error instanceof NotifyBridgeError) {
        throw new ManagedNotifyError(503, `Nothing was changed: ${error.message}. Try again in a moment.`, 'dashboard-unavailable');
      }
      throw error;
    }
  });

  /** The person's own address, a new one each time: the old one stops working. */
  async function makePersonAddress(appId: string, person: string): Promise<NotifyVariables> {
    const app = await installed(appId);
    const own = { token: newNotifyToken('person') };
    await savePersonAddress(app, person, own);
    return notifyVariables(await deps.gateway(appId), own.token);
  }

  /** The person's token, made when they have none. */
  async function ensurePersonToken(app: NotifyApp, person: string): Promise<NotifyPerson> {
    const own = await store.person(app.meta.appId, person);
    if (own) return own;
    const made = { token: newNotifyToken('person') };
    await savePersonAddress(app, person, made);
    return made;
  }

  async function removePersonAddress(appId: string, person: string): Promise<void> {
    await savePersonAddress(await installed(appId), person, null);
  }

  return {
    status, change, test, settle, syncDashboard, beforeInstall, installedSetup,
    personAddress, makePersonAddress, removePersonAddress, ensurePersonToken,
  };
}

export type ManagedNotify = ReturnType<typeof managedNotify>;

/** The box's own. */
export async function boxManagedNotify(): Promise<ManagedNotify> {
  const [{ appNotifyStore }, { dashboardNotifyBridge }, { readInstallMetadata }, { readInstalledAppManifest }] = await Promise.all([
    import('./app-notify'), import('./notify-bridge'), import('./metadata'), import('./frozen-manifest'),
  ]);
  return managedNotify({
    store: appNotifyStore,
    bridge: dashboardNotifyBridge,
    readMetadata: readInstallMetadata,
    readManifest: readInstalledAppManifest,
    gateway: async (appId) => (await import('@/lib/incus/app-network')).getAppBridgeGatewayIP(appId),
    accounts: async (appId, name) => {
      const vault = (await import('@/lib/vault/store')).vaultStore();
      const found = new Map<string, string>();
      for (const person of await vault.people(appId)) {
        const value = (await vault.read(appId, person))?.kept?.[name];
        if (value) found.set(person, value);
      }
      return found;
    },
    render: async () => (await import('./app-inputs-settings')).serverDeps(),
    running: async (meta) => {
      const { runningAppContainers } = await import('./app-inputs-settings');
      return meta.containers.length > 0 && (await runningAppContainers(meta)).length === meta.containers.length;
    },
    runSetup: async ({ meta, manifest }, notify, remove) => {
      const [{ runSetup }, { installedSetupVariables, setupContainers }] = await Promise.all([import('./setup-runner'), import('./setup-context')]);
      await runSetup(manifest, 'notify', {
        appId: meta.appId, containers: setupContainers(manifest, meta), remove,
        variables: { ...await installedSetupVariables(manifest, meta), notify },
      });
    },
  });
}

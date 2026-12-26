/**
 * App providers: a Market app that serves AI models (`provides: - type: ai-models`) is a provider in the YouEye AI of
 * everyone the app lets in.
 *
 * For each installed app with an `ai-models` entry the Control Panel PUTs one record to Pointer
 * (`/api/platform/v1/app-providers/market:<appId>`): the app's name and icon, its OpenAI-compatible API at
 * `http://<the app's address>:<port>/v1` with the app's `api_key:` secret as the key (none without one), whether it
 * runs, and every active YouEye ID person its access admits. Pointer adds it to each of those people's engines as
 * `app-<appId>` and keeps it there; an app no longer installed (or whose release dropped the entry) is DELETEd.
 * Pointer's table is the record: the install record keeps nothing.
 *
 * `requestAppProviderReconcile(appId?)` runs after an install commits, an update, an uninstall and a restore, an app
 * start, stop or restart, an access change, a change of people, when YouEye AI starts or updates, at Control Panel start and hourly. Passes run one at a time; a
 * pass whose facts cannot all be read (YouEye ID or Pointer not answering) changes nothing in Pointer, is logged once
 * and is tried again at the next trigger or sweep. A Pointer without `appProviders` in its capabilities (an older
 * release) is skipped with one log line.
 */

import { createHash } from 'node:crypto';
import { evaluateAdmission, type AdmissionPolicy, type AdmissionPrincipal } from '../../../../shared/admission';
import { readDashboardAppRegistration } from '../market/app-icon';
import { installedAppIconImage } from '../market/installed-app-icon';
import { lifecycleRequest, PointerLifecycleError } from './managed-apps';
import { POINTER_SYSTEM_LIFECYCLE_ACTOR } from '@/lib/identity/tokens';
import type { IdentityUser } from '../identity/store';
import type { AppManifest, InstallMetadata } from '../market/types';

export const AI_MODELS = 'ai-models';
/** The record's id on Pointer's platform API. */
export const appProviderId = (appId: string) => `market:${appId}`;
const ID = /^market:([a-z0-9][a-z0-9-]{0,62})$/;
const ICON = /^\/(?!\/)[A-Za-z0-9._~!$&'()*+,;=:@%/?-]{0,499}$/;

export interface AppProviderPerson { sub: string; name: string }
/** What Pointer takes (`putAppProviderSchema`). */
export interface AppProviderBody {
  name: string;
  icon: string | null;
  provider: { api: 'openai-chat'; base_url: string; key?: string };
  state: 'running' | 'stopped';
  people: AppProviderPerson[];
}
/** A record as Pointer lists it (only the fields compared here). */
export interface AppProviderRecord {
  id: string;
  name: string;
  icon: string | null;
  state: 'running' | 'stopped';
  provider: { base_url: string; hasKey: boolean };
  people: Array<{ sub: string | null }>;
}

/** Everything the desired record of one app is made of. */
export interface AppProviderFacts {
  appId: string;
  manifest: Pick<AppManifest, 'metadata' | 'provides'>;
  meta: Pick<InstallMetadata, 'enabled' | 'desiredState'>;
  /** The main container's address on the app's own network. */
  address: string;
  key?: string;
  /** A browser-loadable image path from the app's dashboard registration. */
  icon?: string | null;
  /**
   * The app's name on this box, from its registration: the name given in the install dialog, else the manifest's.
   * (A person's own rename in Settings > Apps is theirs alone; YouEye AI's list is the box's.)
   */
  name?: string | null;
  policy: AdmissionPolicy;
  principals: readonly AdmissionPrincipal[];
  users: ReadonlyArray<Pick<IdentityUser, 'id' | 'name' | 'username' | 'is_active'>>;
}

/** The app's `ai-models` entry (at most one: the schema refuses a second). */
export function aiModelsEntry(provides: AppManifest['provides'] | InstallMetadata['provides']) {
  return (provides ?? []).find((entry) => entry.type === AI_MODELS);
}

const running = (meta: AppProviderFacts['meta']) => meta.enabled !== false && meta.desiredState !== 'stopped';

/**
 * Who gets the app's models: every active person the app's access admits, as the same YouEye ID subject their
 * management assertion carries. A stopped app's policy is `pending` until it starts again: who it admits is read as if
 * it ran, so stopping an app takes nobody's provider away (it shows as stopped).
 */
export function admittedPeople(
  policy: AdmissionPolicy,
  principals: readonly AdmissionPrincipal[],
  users: AppProviderFacts['users'],
): AppProviderPerson[] {
  const byId = new Map(users.map((user) => [user.id, user]));
  const asRunning = policy.state === 'pending' ? { ...policy, state: 'ready' as const } : policy;
  return principals
    .filter((principal) => evaluateAdmission(asRunning, principal).allowed && byId.get(principal.id)?.is_active === true)
    .map((principal) => {
      const user = byId.get(principal.id)!;
      return { sub: principal.id, name: cut((user.name || user.username).trim(), 200) || user.username };
    })
    .sort((a, b) => a.sub.localeCompare(b.sub));
}

/**
 * The first `length` UTF-16 units of a text, without half of a character cut in two at the end (Postgres would store
 * it as U+FFFD, and the record would never match what is sent again).
 */
export function cut(text: string, length: number): string {
  return text.slice(0, length).replace(/[\uD800-\uDBFF]$/, '');
}

export function appProviderRegistration(appId: string, row: Awaited<ReturnType<typeof readDashboardAppRegistration>>) {
  if (!row) throw new Error('the app is missing from the dashboard');
  const name = row.name?.trim() ? row.name : null;
  // Change the browser URL when an update replaces the installed image, including in an open provider view.
  const image = installedAppIconImage(row.icon, { id: appId, category: row.category });
  if (image) {
    const version = createHash('sha256').update(image.bytes).digest('hex');
    return { icon: `/settings/api/apps/${encodeURIComponent(appId)}/icon?v=${version}`, name };
  }
  const candidate = row.icon ?? row.marketIcon;
  if (candidate?.startsWith('/api/market/image?') && ICON.test(candidate)) return { icon: candidate, name };

  // A legacy row can retain only the manifest's picture filename after a sync. Keep the URL Pointer already has.
  const fileOnly = !row.icon && row.marketIcon && /\.(?:svg|png|jpe?g|webp|gif)$/i.test(row.marketIcon);
  return { icon: fileOnly ? undefined : null, name };
}

/** The record Pointer should hold for an installed app with an `ai-models` entry. */
export function desiredAppProvider(facts: AppProviderFacts): AppProviderBody {
  const entry = aiModelsEntry(facts.manifest.provides);
  if (!entry?.port) throw new Error(`${facts.appId} provides no ai-models port`);
  const icon = facts.icon === undefined ? facts.manifest.metadata.iconUrl : facts.icon;
  return {
    // Cut, then trimmed: Pointer trims the name, so one ending in a space would never match its record.
    name: cut((facts.name?.trim() || facts.manifest.metadata.name || facts.appId).trim(), 120).trim(),
    icon: icon && ICON.test(icon) ? icon : null,
    provider: {
      api: 'openai-chat',
      base_url: `http://${facts.address}:${entry.port}/v1`,
      ...(facts.key ? { key: facts.key } : {}),
    },
    state: running(facts.meta) ? 'running' : 'stopped',
    people: admittedPeople(facts.policy, facts.principals, facts.users),
  };
}

/** Whether Pointer's record already says what `body` says (the key itself is never listed: only whether there is one). */
export function sameRecord(record: AppProviderRecord, body: AppProviderBody): boolean {
  const subs = record.people.map((person) => person.sub ?? '').sort();
  return record.name === body.name && (record.icon ?? null) === body.icon && record.state === body.state
    && record.provider.base_url === body.provider.base_url && record.provider.hasKey === Boolean(body.provider.key)
    && subs.length === body.people.length && body.people.every((person, index) => subs[index] === person.sub);
}

// ─── Pointer ─────────────────────────────────────────────

export interface AppProviderPointer {
  /** Pointer's capabilities name `appProviders` (an older Pointer does not). */
  supported(): Promise<boolean>;
  list(): Promise<AppProviderRecord[]>;
  put(id: string, body: AppProviderBody): Promise<void>;
  remove(id: string): Promise<void>;
}

/** A request on Pointer's platform API, as the lifecycle actor; rejects on a non-2xx answer. */
export type PointerRequest = <T>(path: string, init?: RequestInit) => Promise<T>;

export function pointerAppProviders(request: PointerRequest): AppProviderPointer {
  const path = (id: string) => `/api/platform/v1/app-providers/${encodeURIComponent(id)}`;
  return {
    async supported() {
      const capabilities = await request<{ protocols?: { appProviders?: unknown } }>('/api/platform/v1/capabilities');
      return capabilities.protocols?.appProviders === '1';
    },
    async list() {
      return (await request<{ providers: AppProviderRecord[] }>('/api/platform/v1/app-providers')).providers;
    },
    async put(id, body) {
      await request(path(id), { method: 'PUT', body: JSON.stringify(body) });
    },
    async remove(id) {
      await request(path(id), { method: 'DELETE' });
    },
  };
}

// ─── A pass ──────────────────────────────────────────────

export interface AppProviderDeps {
  installed(): Promise<{ apps: InstallMetadata[]; damaged: string[] }>;
  /** The installed release's manifest (frozen at install or update). */
  manifest(meta: InstallMetadata): Promise<AppManifest>;
  /** The main container's address on its app network (a stopped container keeps its lease). */
  address(meta: InstallMetadata, manifest: AppManifest): Promise<string>;
  secret(appId: string, name: string): Promise<string | null>;
  /**
   * The app's registration on the dashboard: its icon address (null when it has none) and its name. A failed read
   * changes neither in Pointer.
   */
  registration?(appId: string): Promise<{ icon?: string | null; name: string | null }>;
  /** The app's access policy and the people it is evaluated over, read together (YouEye ID). */
  admission(appId: string): Promise<{ policy: AdmissionPolicy; principals: AdmissionPrincipal[] } | null>;
  users(): Promise<AppProviderFacts['users']>;
  pointer: AppProviderPointer;
  log(line: string): void;
}

export interface AppProviderPassResult {
  supported: boolean;
  put: string[];
  deleted: string[];
  /** Apps left as Pointer has them this time, with why. */
  skipped: Array<{ appId: string; reason: string }>;
}

/** Installed and settled: an install under way or a removal pending neither adds nor removes a provider. */
function settled(app: Pick<InstallMetadata, 'lifecycleState' | 'cleanupPending'>) {
  return (app.lifecycleState ?? 'active') === 'active' && !app.cleanupPending;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300);

class AppProviderWriteError extends Error {
  constructor(readonly appId: string, cause: unknown) {
    super(`${appId}: ${errorText(cause)}`, { cause });
  }
}

/**
 * Bring Pointer's app providers in line with the installed apps: all of them, or `appId` only. Every fact is read
 * before Pointer is told anything, so a pass that cannot read them (YouEye ID not answering) rejects with no change.
 * `forced`: apps whose record is PUT even when Pointer lists it as it would be (an app's own trigger: the key, which
 * Pointer never lists, may have changed with a restore).
 */
export async function reconcileAppProviders(
  deps: AppProviderDeps,
  options: { appId?: string; forced?: ReadonlySet<string> } = {},
): Promise<AppProviderPassResult> {
  const result: AppProviderPassResult = { supported: true, put: [], deleted: [], skipped: [] };
  if (!await deps.pointer.supported()) return { ...result, supported: false };
  const { apps, damaged } = await deps.installed();
  const unsettled = new Set([...damaged, ...apps.filter((app) => !settled(app)).map((app) => app.appId)]);
  const targets = apps.filter((app) => settled(app) && (!options.appId || app.appId === options.appId));
  // Apps whose installed release serves models (the record's `provides` is the manifest's at install or update).
  const serving = targets.filter((app) => aiModelsEntry(app.provides));

  const desired = new Map<string, AppProviderBody>();
  const unread = new Set<string>();
  const unreadIcons = new Set<string>();
  if (serving.length) {
    const users = await deps.users();
    for (const meta of serving) {
      // YouEye ID not answering rejects the pass; a fact of this app alone skips it.
      const admission = await deps.admission(meta.appId);
      // Quarantined: the app lets nobody in, so nobody is given its models (admittedPeople admits no one).
      if (!admission || !['ready', 'pending', 'quarantined'].includes(admission.policy.state)) {
        result.skipped.push({ appId: meta.appId, reason: `its access is ${admission ? admission.policy.state : 'not set up'}` });
        continue;
      }
      try {
        const manifest = await deps.manifest(meta);
        let key: string | undefined;
        if (manifest.apiKey) {
          key = (await deps.secret(meta.appId, manifest.apiKey.secret)) || undefined;
          if (!key) throw new Error(`its API key secret "${manifest.apiKey.secret}" is missing`);
        }
        const address = await deps.address(meta, manifest);
        const registration = deps.registration ? await deps.registration(meta.appId).catch(() => null) : null;
        if (!registration) unread.add(meta.appId);
        if (registration?.icon === undefined) unreadIcons.add(meta.appId);
        desired.set(meta.appId, desiredAppProvider({
          appId: meta.appId, manifest, meta, address, key, icon: registration?.icon, name: registration?.name, ...admission, users,
        }));
      } catch (error) {
        result.skipped.push({ appId: meta.appId, reason: errorText(error) });
      }
    }
  }

  const records = await deps.pointer.list();
  const held = new Map(records.flatMap((record) => {
    const match = ID.exec(record.id);
    return match ? [[match[1], record] as const] : [];
  }));
  const servingIds = new Set(serving.map((app) => app.appId));
  const gone = [...held.keys()].filter((appId) => (!options.appId || appId === options.appId)
    && !servingIds.has(appId) && !unsettled.has(appId));

  const failures: AppProviderWriteError[] = [];
  for (const [appId, wanted] of desired) {
    const record = held.get(appId);
    // The installed icon stays in the dashboard's icon column across a manifest sync. Keep the current record's
    // display fields when the registration itself could not be read.
    const body = {
      ...wanted,
      name: unread.has(appId) ? record?.name || wanted.name : wanted.name,
      icon: record && unreadIcons.has(appId) ? record.icon ?? null : wanted.icon,
    };
    if (record && !options.forced?.has(appId) && sameRecord(record, body)) continue;
    try {
      await deps.pointer.put(appProviderId(appId), body);
      result.put.push(appId);
    } catch (error) {
      failures.push(new AppProviderWriteError(appId, error));
    }
  }
  for (const appId of gone) {
    try {
      await deps.pointer.remove(appProviderId(appId));
      result.deleted.push(appId);
    } catch (error) {
      failures.push(new AppProviderWriteError(appId, error));
    }
  }
  if (failures.length) throw new AggregateError(
    failures,
    `YouEye AI did not take every app provider (${failures.map(failure => failure.message).join('; ')})`,
  );
  return result;
}

// ─── The default facts ───────────────────────────────────

function defaultDeps(): AppProviderDeps {
  return {
    async installed() {
      return (await import('../market/metadata')).scanInstalledApps();
    },
    async manifest(meta) {
      return (await import('../market/frozen-manifest')).readFrozenUpdateManifest(meta.appId, meta.installedVersion);
    },
    async address(meta, manifest) {
      const primary = manifest.containers.find((spec) => spec.primary) ?? manifest.containers[0];
      if (!primary) throw new Error(`${meta.appId} has no containers`);
      const [{ setupContainers }, { appContainerAddress }] = await Promise.all([
        import('../market/setup-context'), import('@/lib/incus/app-network'),
      ]);
      return appContainerAddress(setupContainers(manifest, meta)[primary.name], meta.appId, 'eth0', { allowStopped: true });
    },
    async secret(appId, name) {
      return (await import('@/lib/infrastructure/secrets')).readAppSecret(appId, name);
    },
    async registration(appId) {
      return appProviderRegistration(appId, await readDashboardAppRegistration(appId));
    },
    async admission(appId) {
      const snapshot = await (await import('@/lib/admission/store')).getAdmissionSnapshot(appId);
      return snapshot ? { policy: snapshot.policy, principals: snapshot.principals } : null;
    },
    async users() {
      return (await import('@/lib/identity/store')).listIdentityUsers();
    },
    pointer: pointerAppProviders((path, init) => lifecycleRequest(POINTER_SYSTEM_LIFECYCLE_ACTOR, path, init)),
    log: (line) => console.warn(line),
  };
}

// ─── Triggers ────────────────────────────────────────────

/**
 * One per process (Next bundles this module more than once), so a request from a route bundle joins the pass another
 * bundle runs: kept on globalThis.
 */
interface AppProviderState {
  all: boolean;
  apps: Set<string>;
  pass: Promise<void> | null;
  /** A cause is reported once per Control Panel process, even when other passes succeed in between. */
  loggedFailures: Set<string>;
  skips: Map<string, string>;
  olderPointerLogged: boolean;
  sweep: ReturnType<typeof setInterval> | null;
  /** Failed passes in a row, and the retry they wait for (Pointer or YouEye ID not answering yet at boot). */
  failures: number;
  retry: ReturnType<typeof setTimeout> | null;
  retryApps: Set<string>;
}
const stateKey = Symbol.for('youeye.app-providers');
const stateGlobal = globalThis as typeof globalThis & { [stateKey]?: AppProviderState };
const state: AppProviderState = stateGlobal[stateKey] ??= {
  all: false, apps: new Set(), pass: null, loggedFailures: new Set(), skips: new Map(), olderPointerLogged: false, sweep: null,
  failures: 0, retry: null, retryApps: new Set(),
};

/** After a failed pass, a pass over every app again in 1, 5 and then every 15 minutes, until one succeeds. */
const RETRY_MS = [60_000, 5 * 60_000, 15 * 60_000];

/** For tests: forget what was logged and asked. */
export function resetAppProviderStateForTest() {
  if (state.retry) clearTimeout(state.retry);
  Object.assign(state, {
    all: false, apps: new Set(), pass: null, loggedFailures: new Set(), skips: new Map(), olderPointerLogged: false, failures: 0, retry: null, retryApps: new Set(),
  });
}

async function runOnce(deps: AppProviderDeps, options: { appId?: string; forced: ReadonlySet<string> }) {
  try {
    const result = await reconcileAppProviders(deps, options);
    if (!result.supported) {
      if (!state.olderPointerLogged) deps.log('[app-providers] This YouEye AI has no app providers (an older release): apps that serve AI models are not added to it');
      state.olderPointerLogged = true;
      return;
    }
    state.olderPointerLogged = false;
    if (options.appId) state.retryApps.delete(options.appId);
    else for (const appId of options.forced) state.retryApps.delete(appId);
    state.failures = 0;
    const skipped = new Map(result.skipped.map((skip) => [skip.appId, skip.reason]));
    for (const [appId, reason] of skipped) {
      if (state.skips.get(appId) !== reason) deps.log(`[app-providers] ${appId} is left as YouEye AI has it: ${reason}`);
    }
    for (const appId of [...state.skips.keys()]) {
      if ((!options.appId || appId === options.appId) && !skipped.has(appId)) state.skips.delete(appId);
    }
    for (const [appId, reason] of skipped) state.skips.set(appId, reason);
  } catch (error) {
    const failures: unknown[] = error instanceof AggregateError ? error.errors : [error];
    for (const failure of failures) {
      const app = failure instanceof AppProviderWriteError ? failure : null;
      const cause = app ? app.cause : failure;
      const http = cause instanceof PointerLifecycleError ? cause : null;
      const key = JSON.stringify([app?.appId, http?.status, http?.code ?? errorText(cause)]);
      if (state.loggedFailures.has(key)) continue;
      state.loggedFailures.add(key);
      // Correlate the first warning with Pointer's refusal without using the request ID as part of the cause.
      const request = http ? ` (request ${http.requestId})` : '';
      const message = app?.message ?? errorText(cause);
      deps.log(`[app-providers] Apps that serve AI models could not be brought up to date in YouEye AI; tried again at the next change and within minutes: ${message}${request}`);
    }
    if (options.appId) state.retryApps.add(options.appId);
    else for (const appId of options.forced) state.retryApps.add(appId);
    state.failures += 1;
    if (!state.retry) {
      state.retry = setTimeout(() => {
        state.retry = null;
        void requestAppProviderReconcile(undefined, deps);
      }, RETRY_MS[Math.min(state.failures, RETRY_MS.length) - 1]);
      state.retry.unref?.();
    }
  }
}

/**
 * The installed apps, their access or the people changed (`appId`: only that app's record): bring Pointer up to date
 * in the background. Passes run one at a time; asks made while one runs are joined into the next. Never rejects.
 */
export function requestAppProviderReconcile(appId?: string, deps?: AppProviderDeps): Promise<void> {
  // The same changes reach the apps AI agents may use as the person (lib/agents/app-catalog.ts).
  if (!deps) void import('@/lib/agents/app-catalog').then(({ requestAgentCatalogSync }) => requestAgentCatalogSync()).catch(() => undefined);
  if (appId) state.apps.add(appId);
  else state.all = true;
  return state.pass ?? startPass(deps);
}

/** YouEye AI's own lifecycle can make the whole app-provider API available again. */
export function reconcileAppProvidersAfterLifecycle(appId: string, deps?: AppProviderDeps): Promise<void> {
  return requestAppProviderReconcile(appId === 'pointer' ? undefined : appId, deps);
}

function startPass(deps?: AppProviderDeps): Promise<void> {
  const pass: Promise<void> = (async () => {
    const resolved = deps ?? defaultDeps();
    while (state.all || state.apps.size) {
      // A pass over every app takes the apps that asked on their own with it.
      const forced = new Set(state.apps);
      state.apps.clear();
      if (state.all) {
        state.all = false;
        // A same-address update or key change must still get its PUT after an unavailable Pointer.
        for (const appId of state.retryApps) forced.add(appId);
        await runOnce(resolved, { forced });
        continue;
      }
      for (const appId of forced) await runOnce(resolved, { appId, forced });
    }
  })().catch((error) => { console.error(`[app-providers] Pass failed: ${errorText(error)}`); })
    .finally(() => {
      if (state.pass === pass) state.pass = null;
      // An ask that came after the loop's last look joined this pass too late: it gets a pass of its own.
      if (!state.pass && (state.all || state.apps.size)) state.pass = startPass(deps);
    });
  state.pass = pass;
  return pass;
}

/** A pass now (Control Panel start) and every hour after. */
export function startAppProviderSync() {
  void requestAppProviderReconcile();
  if (state.sweep) return;
  state.sweep = setInterval(() => { void requestAppProviderReconcile(); }, 60 * 60_000);
  state.sweep.unref?.();
}

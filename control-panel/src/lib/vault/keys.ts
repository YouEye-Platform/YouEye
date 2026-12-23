/**
 * Each person's own app keys (docs/app-manifest.md, "App keys"): YouEye makes one with the app's `setup/api-user.yaml`
 * on first need, the person pastes one for an app that cannot, and both are kept in the vault (`./store.ts`).
 *
 * - `personKeyFor`: the key a connection or an agent uses as the person; made on first need when the app makes keys.
 * - `makePersonKey`: make one now ("Make key", "Make a new one"): the old key's `remove:` steps first (an app may keep one
 *   key per person), then the file's steps; the entry is written only when every step succeeded.
 * - `addPersonKey`: a pasted key, tried on the app's `check` path when it has one: refused (401, 403) is not kept.
 * - `personKeyRefused`: the app said 401 or 403 to a key: YouEye makes a new one once per refusal; the new one refused
 *   too (within a day of its making), the person adds one.
 * - `removePersonKey`, `forgetPersonKeys`: the person removes a key; a person removed for good loses all of them.
 * - `personHasKeys`: whether a person may have keys at all (YouEye ID has them, turned on and not removed).
 *
 * Runs that change the app hold the app's lifecycle lock (as sign-in changes do) and one queue per app here, so two
 * first needs at once make one key.
 */
import { runSetup, setupFor, type SetupTransport } from '@/lib/market/setup-runner';
import type { AppManifest, ApiSpec, InstallMetadata, VariableContext } from '@/lib/market/types';
import { errorText, who } from '@/lib/log';
import { isKeyUserLabel, MAX_KEY_USERS, usableKey, vaultStore, VAULT_ENTRY_SCHEMA, type VaultEntry, type VaultStore } from './store';

/** A use is written to the entry at most this often per user (the page shows "Used 10 minutes ago"). */
const USE_WRITE_MS = 60 * 1000;

/** The app's entry for a person's own key: `principal: user` with `provision: setup` or `manual`. */
export interface PersonKeyAuth {
  id: string;
  scheme: string;
  provision: 'setup' | 'manual';
  hint?: string;
  check?: string;
}

/** The person a key is for, as YouEye ID has them. */
export interface KeyPerson {
  id: string;
  username: string;
  email: string;
  name: string;
  /** Disabled or removed people get no key. */
  active: boolean;
}

export type PersonKeyErrorCode = 'not_installed' | 'no_person_keys' | 'add_key' | 'refused' | 'no_person' | 'failed';

/** Why a key could not be had; `add_key` carries the app's hint (where the person finds or makes their key). */
export class PersonKeyError extends Error {
  constructor(readonly code: PersonKeyErrorCode, message: string, readonly hint?: string) {
    super(message);
    this.name = 'PersonKeyError';
  }
}

export function personKeyAuthOf(api: ApiSpec | undefined): PersonKeyAuth | null {
  const entry = api?.auth?.find((item) => item.principal === 'user' && (item.provision === 'setup' || item.provision === 'manual'));
  if (!entry) return null;
  return {
    id: entry.id, scheme: entry.scheme, provision: entry.provision as PersonKeyAuth['provision'],
    ...(entry.hint ? { hint: entry.hint } : {}), ...(entry.check ? { check: entry.check } : {}),
  };
}

/**
 * The header an app's API takes a key in (`api.auth[].scheme`): `bearer`, `token`, `basic` (the person's user name and
 * the key) or `header:<Name>`. Null for a scheme this release does not know (a frozen copy's free text).
 */
export function personKeyHeader(scheme: string, key: string, username: string): { name: string; value: string } | null {
  if (scheme === 'bearer') return { name: 'Authorization', value: `Bearer ${key}` };
  if (scheme === 'token') return { name: 'Authorization', value: `Token ${key}` };
  if (scheme === 'basic') return { name: 'Authorization', value: `Basic ${Buffer.from(`${username}:${key}`, 'utf8').toString('base64')}` };
  const header = /^header:([A-Za-z0-9-]{1,64})$/.exec(scheme);
  return header ? { name: header[1], value: key } : null;
}

/** What the engine reads and runs; `keyEngine()` without arguments uses the box's own. */
export interface KeyEngineDeps {
  vault: VaultStore;
  /** The installed app's frozen manifest and install record; null when it is not installed. */
  readApp(appId: string): Promise<{ manifest: AppManifest; meta: InstallMetadata } | null>;
  variables(manifest: AppManifest, meta: InstallMetadata): Promise<Partial<VariableContext>>;
  containers(manifest: AppManifest, meta: InstallMetadata): Record<string, string>;
  /** The app's lifecycle lock (busy: throws at once). */
  lock<T>(appId: string, work: () => Promise<T>): Promise<T>;
  person(id: string): Promise<KeyPerson | null>;
  transport?: SetupTransport;
  now?: () => Date;
}

/** A first need that could not make a key (the person never opened the app) is not tried again for this long. */
export const FIRST_NEED_PAUSE_MS = 10 * 60 * 1000;
/**
 * Drive's pause instead (`pauseMs`): Drive tells the person "Open <app> once, then come back", so a person who does
 * that gets their key on coming back, while Drive's own asks (kept 30 s by Drive) still run the app's setup at most
 * once a minute.
 */
export const DRIVE_FIRST_NEED_PAUSE_MS = 60 * 1000;

/**
 * A key YouEye made again after a refusal is made again after a later refusal only when it is older than this: an app
 * that refuses every new key at once gets one new key, not one per run, and a key that worked for weeks and is then
 * deleted in the app again (or the app is restored from an older backup) is made again as the first one was.
 */
export const REMADE_AGAIN_AFTER_MS = 24 * 60 * 60 * 1000;

async function boxDeps(): Promise<KeyEngineDeps> {
  const [{ readInstallMetadata }, { readFrozenUpdateManifest }, context, { withAppLifecycle }, identity] = await Promise.all([
    import('@/lib/market/metadata'), import('@/lib/market/frozen-manifest'), import('@/lib/market/setup-context'),
    import('@/lib/market/update-admission'), import('@/lib/identity/store'),
  ]);
  return {
    vault: vaultStore(),
    async readApp(appId) {
      const meta = await readInstallMetadata(appId);
      if (!meta || meta.lifecycleState === 'installing') return null;
      return { manifest: await readFrozenUpdateManifest(appId), meta };
    },
    variables: (manifest, meta) => context.installedSetupVariables(manifest, meta),
    containers: (manifest, meta) => context.setupContainers(manifest, meta),
    lock: (appId, work) => withAppLifecycle(appId, work),
    async person(id) {
      const user = await identity.getUserById(id);
      if (!user) return null;
      return { id: user.id, username: user.username, email: user.email, name: user.name, active: user.is_active && !identity.isPersonRemoved(user) };
    },
  };
}

export function keyEngine(given?: KeyEngineDeps) {
  let resolved: Promise<KeyEngineDeps> | undefined = given ? Promise.resolve(given) : undefined;
  const deps = () => (resolved ??= boxDeps());
  const queues = new Map<string, Promise<unknown>>();
  /** When a first need last failed to make a key, by app and person: the next need within the pause does not try again. */
  const failed = new Map<string, number>();
  const now = async () => ((await deps()).now?.() ?? new Date()).toISOString();

  /** One run per app at a time in this process, then the app's lifecycle lock. */
  async function serial<T>(appId: string, work: () => Promise<T>): Promise<T> {
    const previous = queues.get(appId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(async () => (await deps()).lock(appId, work));
    queues.set(appId, next);
    try {
      return await next;
    } finally {
      if (queues.get(appId) === next) queues.delete(appId);
    }
  }

  async function installed(appId: string) {
    const app = await (await deps()).readApp(appId);
    if (!app) throw new PersonKeyError('not_installed', `App "${appId}" is not installed`);
    const auth = personKeyAuthOf(app.manifest.api);
    if (!auth) throw new PersonKeyError('no_person_keys', `${app.manifest.metadata.name} takes no person's own key`);
    return { ...app, appId, auth };
  }

  async function activePerson(personId: string): Promise<KeyPerson> {
    const person = await (await deps()).person(personId);
    if (!person || !person.active) throw new PersonKeyError('no_person', 'This person has no app keys (removed or turned off)');
    return person;
  }

  function personVariables(person: Pick<KeyPerson, 'id' | 'username' | 'email' | 'name'>) {
    return { sub: person.id, username: person.username, email: person.email, name: person.name };
  }

  function entryValues(entry: VaultEntry | null): Record<string, string> {
    return entry ? { ...(entry.kept ?? {}), key: entry.key } : {};
  }

  /**
   * The `remove:` steps of the app's api-user file for a key YouEye made, best effort (logged, never thrown): `ran`
   * when they removed it, `none` when there is nothing to run (a pasted key, a file without `remove:`), `failed`.
   */
  async function runRemove(app: Awaited<ReturnType<typeof installed>>, person: Pick<KeyPerson, 'id' | 'username' | 'email' | 'name'>, entry: VaultEntry): Promise<'ran' | 'none' | 'failed'> {
    if (entry.made !== 'setup' || !setupFor(app.manifest, 'api-user')?.remove?.length) return 'none';
    const d = await deps();
    try {
      await runSetup(app.manifest, 'api-user', {
        appId: app.meta.appId, containers: d.containers(app.manifest, app.meta), remove: true, transport: d.transport,
        variables: { ...(await d.variables(app.manifest, app.meta)), person: personVariables(person), vault: entryValues(entry) } as Partial<VariableContext>,
      });
      return 'ran';
    } catch (error) {
      console.warn(`[app-keys] ${app.meta.appId}: the old key of ${who(person.username)} could not be removed in the app: ${errorText(error)}`);
      return 'failed';
    }
  }

  /** Make the person's key with the app's api-user file (under the app's locks). */
  async function make(appId: string, person: KeyPerson, options: { remade?: boolean } = {}): Promise<VaultEntry> {
    const app = await installed(appId);
    if (app.auth.provision !== 'setup' || !setupFor(app.manifest, 'api-user')) {
      throw new PersonKeyError('add_key', `${app.manifest.metadata.name} cannot make keys: add one you made in the app`, app.auth.hint);
    }
    const d = await deps();
    const old = await d.vault.read(appId, person.id);
    // A pasted key's text is the person's: it never reaches the file's steps (paths, commands, headers).
    const made = old?.made === 'setup' ? old : null;
    const removed = made ? await runRemove(app, person, made) : 'none';
    let kept: Record<string, string> | undefined;
    try {
      await runSetup(app.manifest, 'api-user', {
        appId, containers: d.containers(app.manifest, app.meta), transport: d.transport,
        variables: { ...(await d.variables(app.manifest, app.meta)), person: personVariables(person), vault: entryValues(made) } as Partial<VariableContext>,
        onKept: async (values) => { kept = values.vault; },
      });
    } catch (error) {
      // The old key's remove: ran, so it no longer works: it is no longer handed out. Without one it still works.
      if (made && removed === 'ran' && !made.refused_at) await d.vault.write({ ...made, refused_at: await now() });
      throw new PersonKeyError('add_key', `${app.manifest.metadata.name} could not make a key for ${person.username}: ${errorText(error)}`, app.auth.hint);
    }
    const { key, ...rest } = kept ?? {};
    if (!key) throw new PersonKeyError('add_key', `${app.manifest.metadata.name} made no key`, app.auth.hint);
    const entry: VaultEntry = {
      schema: VAULT_ENTRY_SCHEMA, app: appId, person: person.id, auth: app.auth.id, key, made: 'setup', created_at: await now(),
      ...(Object.keys(rest).length > 0 ? { kept: rest } : {}), ...(options.remade ? { remade: true as const } : {}),
    };
    await d.vault.write(entry);
    console.log(`[app-keys] ${appId}: made a key for ${who(person.username)}${options.remade ? ' (the old one was refused)' : ''}`);
    return entry;
  }

  /** Remember that `by` used the entry's key now (best effort; at most once a minute per user). */
  async function recordUse(entry: VaultEntry, by: string | undefined): Promise<void> {
    if (!by || !isKeyUserLabel(by)) return;
    const d = await deps();
    const at = (d.now?.() ?? new Date());
    const last = entry.used?.[by];
    if (last && at.getTime() - new Date(last).getTime() < USE_WRITE_MS) return;
    await serial(entry.app, async () => {
      // Written over the entry as it is now (another user's record included), and only while it holds the same key.
      const current = await d.vault.read(entry.app, entry.person);
      if (current?.key !== entry.key) return;
      const used = Object.entries({ ...(current.used ?? {}), [by]: at.toISOString() })
        .sort((a, b) => b[1].localeCompare(a[1])).slice(0, MAX_KEY_USERS);
      await d.vault.write({ ...current, used: Object.fromEntries(used) });
    }).catch((error) => console.warn(`[app-keys] ${entry.app}: a key's use could not be recorded: ${errorText(error)}`));
  }

  /**
   * The key the person uses for the app now; made on first need when the app makes keys. `by` names the user (a
   * connection's app name, an agent's name, "Drive"), shown on the person's page with when it last used the key.
   */
  async function personKeyFor(
    appId: string, personId: string, by?: string, options: { make?: boolean; pauseMs?: number } = {},
  ): Promise<{ key: string; entry: VaultEntry; scheme: string }> {
    const person = await activePerson(personId);
    const app = await installed(appId);
    const entry = await (await deps()).vault.read(appId, person.id);
    const key = usableKey(entry);
    if (entry && key) {
      await recordUse(entry, by);
      return { key, entry, scheme: app.auth.scheme };
    }
    // `make: false` (a connection's remove: steps): only a key the person has; none is made to be thrown away.
    if (app.auth.provision !== 'setup' || entry?.refused_at || options.make === false) {
      throw new PersonKeyError('add_key', `${person.username} has no working key for ${app.manifest.metadata.name}`, app.auth.hint);
    }
    const id = `${appId}\n${person.id}`;
    const d = await deps();
    const clock = () => (d.now?.() ?? new Date()).getTime();
    const last = failed.get(id);
    // A pause is the asker's: a failure seen by anyone counts, for as long as this asker waits.
    if (last !== undefined && clock() - last < (options.pauseMs ?? FIRST_NEED_PAUSE_MS)) {
      throw new PersonKeyError('add_key', `${app.manifest.metadata.name} could not make a key for ${person.username} a moment ago`, app.auth.hint);
    }
    try {
      const made = await serial(appId, async () => {
        // Made meanwhile by a first need that was queued before this one.
        const current = await (await deps()).vault.read(appId, person.id);
        if (usableKey(current)) return current!;
        // Refused meanwhile (the app refused it twice): the person adds or makes one.
        if (current?.refused_at) throw new PersonKeyError('add_key', `${person.username} has no working key for ${app.manifest.metadata.name}`, app.auth.hint);
        return make(appId, person);
      });
      failed.delete(id);
      await recordUse(made, by);
      return { key: made.key, entry: made, scheme: app.auth.scheme };
    } catch (error) {
      if (error instanceof PersonKeyError && error.code === 'add_key') failed.set(id, clock());
      throw error;
    }
  }

  /** "Make key", "Make a new one": a new key even when the person has one. */
  async function makePersonKey(appId: string, personId: string): Promise<VaultEntry> {
    const person = await activePerson(personId);
    failed.delete(`${appId}\n${person.id}`);
    return serial(appId, () => make(appId, person));
  }

  /**
   * `key` on the app's `check` path (`api.auth[].check`), as `username` would send it: 'works' (2xx), refused (401 or
   * 403, with the status), 'none' (the app has no check path), or why it could not be checked (the app is stopped, a
   * 500, a scheme this YouEye does not know).
   */
  async function tryKey(app: Awaited<ReturnType<typeof installed>>, key: string, username: string):
    Promise<'works' | 'none' | { status: number } | { unchecked: string }> {
    if (!app.auth.check) return 'none';
    const header = personKeyHeader(app.auth.scheme, key, username);
    if (!header) return { unchecked: `${app.manifest.metadata.name}'s key scheme is unknown to this YouEye` };
    const d = await deps();
    try {
      await runSetup(app.manifest, 'api-user', {
        appId: app.appId, containers: d.containers(app.manifest, app.meta), transport: d.transport, deadlineMs: 30_000,
        file: { name: 'the key check', for: 'api-user', steps: [
          { http: { method: 'GET', path: app.auth.check, headers: { [header.name]: '${vault.authorization}' } } },
          { keep: { into: 'vault', name: 'key', value: '${vault.key}' } },
        ] },
        variables: { vault: { key, authorization: header.value } } as Partial<VariableContext>,
        onKept: async () => undefined,
      });
      return 'works';
    } catch (error) {
      const status = (error as { httpFailure?: { statusCode?: number } }).httpFailure?.statusCode;
      if (status === 401 || status === 403) return { status };
      return { unchecked: `${app.manifest.metadata.name} could not check the key: ${errorText(error)}` };
    }
  }

  /**
   * A key the person pasted. Tried on the app's `check` path when it has one: 2xx works, 401 or 403 is refused and
   * not kept; any other answer (the app is stopped, a 500) keeps it, with `unchecked` saying why.
   */
  async function addPersonKey(appId: string, personId: string, key: string): Promise<{ entry: VaultEntry; unchecked?: string }> {
    const person = await activePerson(personId);
    const text = key.trim();
    if (!text || text.length > 4096 || /[\0\r\n]/.test(text)) throw new PersonKeyError('refused', 'A key is one line of up to 4096 characters');
    const app = await installed(appId);
    const d = await deps();
    const result = await serial(appId, async () => {
      const tried = await tryKey(app, text, person.username);
      if (typeof tried === 'object' && 'status' in tried) {
        throw new PersonKeyError('refused', `${app.manifest.metadata.name} refused this key (HTTP ${tried.status})`, app.auth.hint);
      }
      const unchecked = typeof tried === 'object' ? tried.unchecked : undefined;
      const old = await d.vault.read(appId, person.id);
      // A key YouEye made goes from the app too when the person replaces it with their own.
      if (old?.made === 'setup') await runRemove(app, person, old);
      const added: VaultEntry = {
        schema: VAULT_ENTRY_SCHEMA, app: appId, person: person.id, auth: app.auth.id, key: text, made: 'manual', created_at: await now(),
      };
      await d.vault.write(added);
      return { entry: added, unchecked };
    });
    const { unchecked } = result;
    console.log(`[app-keys] ${appId}: ${who(person.username)} added a key${unchecked ? ' (not checked)' : ''}`);
    return { entry: result.entry, ...(unchecked ? { unchecked } : {}) };
  }

  /**
   * The person removes their key: a key YouEye made goes from the app too (its `remove:` steps), then the entry. Under
   * the app's queue and lock: a busy app (an update) throws and keeps the entry. `given`: the person's values when
   * their account is already gone (a final removal); without it, only `${person.sub}` is known for a person who is gone.
   */
  async function removePersonKey(appId: string, personId: string, given?: Omit<KeyPerson, 'active'>): Promise<void> {
    const d = await deps();
    if (!await d.vault.read(appId, personId)) return;
    const app = await d.readApp(appId);
    const auth = app ? personKeyAuthOf(app.manifest.api) : null;
    if (!app || !auth) {
      await d.vault.remove(appId, personId);
      return;
    }
    const person = given ?? (await d.person(personId)) ?? { id: personId, username: '', email: '', name: '' };
    await serial(appId, async () => {
      const entry = await d.vault.read(appId, personId);
      if (!entry) return;
      await runRemove({ ...app, appId, auth }, person, entry);
      await d.vault.remove(appId, personId);
    });
  }

  /**
   * The app answered 401 or 403 to `refusedKey`. When the app's `check` path takes the key, it works and the answer
   * was about something else (a right the person lacks there): 'works', and nothing changes. Otherwise a key YouEye
   * made is made again, once per refusal: a key made again after a refusal is not made again when the app refuses it
   * within `REMADE_AGAIN_AFTER_MS` of its making (the app refuses every new key), and then, as for a pasted one, the
   * entry is marked and the person sees "Add key". A report about a key that was replaced meanwhile, or is marked
   * already, is ignored.
   */
  async function personKeyRefused(appId: string, personId: string, refusedKey: string): Promise<'ignored' | 'works' | 'remade' | 'add_key'> {
    const d = await deps();
    return serial(appId, async () => {
      const entry = await d.vault.read(appId, personId);
      if (!entry || entry.key !== refusedKey || entry.refused_at) return 'ignored';
      const app = await d.readApp(appId).catch(() => null);
      const auth = app ? personKeyAuthOf(app.manifest.api) : undefined;
      const owner = app && auth ? await d.person(personId).catch(() => null) : null;
      // The basic scheme sends the key with the user the api-user file kept beside it (Nextcloud's own user name), else
      // the person's YouEye user name, as Drive sends it (docs/app-manifest.md, "Files in Drive").
      const user = entry.kept?.user || owner?.username || '';
      if (app && auth && owner && await tryKey({ ...app, appId, auth }, refusedKey, user) === 'works') return 'works';
      const at = (d.now?.() ?? new Date()).getTime();
      const remadeLately = entry.remade === true && !(at - new Date(entry.created_at).getTime() >= REMADE_AGAIN_AFTER_MS);
      if (entry.made === 'setup' && !remadeLately) {
        const person = await d.person(personId);
        if (person?.active) {
          try {
            await make(appId, person, { remade: true });
            return 'remade';
          } catch (error) {
            console.warn(`[app-keys] ${appId}: a new key for ${who(person.username)} could not be made: ${errorText(error)}`);
          }
        }
      }
      const current = await d.vault.read(appId, personId);
      if (current && !current.refused_at) await d.vault.write({ ...current, refused_at: await now() });
      return 'add_key';
    });
  }

  /**
   * Every key of a person removed for good: each app's `remove:` where it has one (best effort), then the entry. An
   * entry whose app was busy (an update) stays and is tried again by the hourly prune (`removal.ts`); nothing hands
   * it out meanwhile (the person is gone). Returns how many entries are left.
   */
  async function forgetPersonKeys(personId: string, given?: Omit<KeyPerson, 'active'>): Promise<number> {
    const d = await deps();
    let left = 0;
    for (const entry of await d.vault.personEntries(personId)) {
      try {
        await removePersonKey(entry.app, personId, given);
      } catch (error) {
        left++;
        console.warn(`[app-keys] ${entry.app}: a removed person's key could not be removed yet: ${errorText(error)}`);
      }
    }
    return left;
  }

  /** Whether the person may have keys: YouEye ID has them, turned on and not removed. */
  async function personHasKeys(personId: string): Promise<boolean> {
    return (await (await deps()).person(personId))?.active === true;
  }

  /** The person's entries, for Settings → Keys and access. */
  async function personEntries(personId: string): Promise<VaultEntry[]> {
    return (await deps()).vault.personEntries(personId);
  }

  return { personKeyFor, makePersonKey, addPersonKey, removePersonKey, personKeyRefused, forgetPersonKeys, personHasKeys, personEntries };
}

let box: ReturnType<typeof keyEngine> | undefined;
const engine = () => (box ??= keyEngine());

export const personKeyFor = (appId: string, personId: string, by?: string, options?: { make?: boolean; pauseMs?: number }) =>
  engine().personKeyFor(appId, personId, by, options);
export const makePersonKey = (appId: string, personId: string) => engine().makePersonKey(appId, personId);
export const addPersonKey = (appId: string, personId: string, key: string) => engine().addPersonKey(appId, personId, key);
export const removePersonKey = (appId: string, personId: string) => engine().removePersonKey(appId, personId);
export const personKeyRefused = (appId: string, personId: string, refusedKey: string) => engine().personKeyRefused(appId, personId, refusedKey);
export const forgetPersonKeys = (personId: string, given?: Omit<KeyPerson, 'active'>) => engine().forgetPersonKeys(personId, given);
export const personHasKeys = (personId: string) => engine().personHasKeys(personId);

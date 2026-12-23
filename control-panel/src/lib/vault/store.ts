/**
 * The vault: each person's own keys for apps (docs/app-manifest.md, "App keys").
 *
 * One JSON file per (app, person): `<base>/vault/<app>/<person id>`, 0600 in 0700 folders, written by the Control Panel
 * only (atomically: a temporary file, fsync, rename). The person id is their YouEye ID (the `sub` of their sign-in).
 * An entry holds the key, how it was made, and what else the app's `setup/api-user.yaml` kept beside it. Removed with
 * the person (`removePerson`), with the app's data (`removeApp`, through `deleteAllAppSecretsAt` or a verified removal after a
 * failed update; an app restore keeps it) and when the person
 * removes the key. In the box's backup as `vault/` (`lib/backup/vault-backup.ts`).
 */

import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';

export const VAULT_FOLDER = 'vault';
/** Where the vault lives on a box (the folder of the apps' secrets). */
export const VAULT_BASE_DIR = '/var/lib/youeye';
export const VAULT_ENTRY_SCHEMA = 'youeye.vault-entry.v1';
/** Largest entry file read (a key and a few kept values). */
const MAX_ENTRY_BYTES = 64 * 1024;

const APP_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const PERSON_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const KEPT_NAME = /^[a-z0-9_]{1,40}$/;
/** Who used a key, as it names itself (an app's name, an agent's): shown on Settings → Keys and access. */
const USER_LABEL = /^[\p{L}\p{N}][\p{L}\p{N} ._:()-]{0,63}$/u;
/** At most this many users are remembered per key (the most recent). */
export const MAX_KEY_USERS = 16;

export function isKeyUserLabel(value: string): boolean {
  return USER_LABEL.test(value);
}

export function isVaultAppId(value: string): boolean {
  return APP_ID.test(value);
}

export function isVaultPersonId(value: string): boolean {
  return PERSON_ID.test(value);
}

/** One person's key for one app. */
export interface VaultEntry {
  schema: typeof VAULT_ENTRY_SCHEMA;
  app: string;
  /** The person's YouEye ID. */
  person: string;
  /** The `api.auth[].id` the key is for. */
  auth: string;
  key: string;
  /** `setup`: made by YouEye (`setup/api-user.yaml`); `manual`: the person pasted it. */
  made: 'setup' | 'manual';
  /** Other values the api-user file kept beside the key (`${vault.<name>}`), e.g. the key's id in the app. */
  kept?: Record<string, string>;
  /** When the key was made or added (ISO time). */
  created_at: string;
  /**
   * Made by YouEye again after the app refused the key before it: when the app refuses this one too within a day of its
   * making (`REMADE_AGAIN_AFTER_MS`), the person adds one; a later refusal makes a new one again.
   */
  remade?: true;
  /** The app refused this key (ISO time) and YouEye will not make another by itself: the person adds or makes one. */
  refused_at?: string;
  /** Who used the key and when it last did (ISO time), by the user's own label: a connection, an agent, Drive. */
  used?: Record<string, string>;
}

/** A refused entry is kept (it says what happened) but its key is never handed out. */
export function usableKey(entry: VaultEntry | null): string | null {
  return entry && !entry.refused_at ? entry.key : null;
}

function validEntry(value: unknown, app: string, person: string): VaultEntry {
  const entry = value as VaultEntry;
  const strings = (record: unknown) => record && typeof record === 'object' && !Array.isArray(record)
    && Object.entries(record).every(([name, item]) => KEPT_NAME.test(name) && typeof item === 'string');
  if (!entry || typeof entry !== 'object' || entry.schema !== VAULT_ENTRY_SCHEMA || entry.app !== app || entry.person !== person
    || typeof entry.auth !== 'string' || typeof entry.key !== 'string' || entry.key === ''
    || (entry.made !== 'setup' && entry.made !== 'manual') || typeof entry.created_at !== 'string'
    || (entry.kept !== undefined && !strings(entry.kept))
    || (entry.remade !== undefined && entry.remade !== true)
    || (entry.refused_at !== undefined && typeof entry.refused_at !== 'string')
    || (entry.used !== undefined && !(entry.used && typeof entry.used === 'object' && !Array.isArray(entry.used)
      && Object.keys(entry.used).length <= MAX_KEY_USERS
      && Object.entries(entry.used).every(([label, at]) => USER_LABEL.test(label) && typeof at === 'string')))) {
    throw new Error(`The vault entry of ${app} for a person is not a valid entry`);
  }
  return entry;
}

/** The vault under `baseDir` (production: /var/lib/youeye). */
export function vaultStoreAt(baseDir: string) {
  const root = path.resolve(baseDir, VAULT_FOLDER);

  function appDirectory(app: string): string {
    if (!APP_ID.test(app)) throw new Error('Invalid app ID for the vault');
    return path.join(root, app);
  }

  function entryPath(app: string, person: string): string {
    if (!PERSON_ID.test(person)) throw new Error('Invalid person ID for the vault');
    const dir = appDirectory(app);
    const file = path.join(dir, person);
    if (path.dirname(file) !== dir) throw new Error('Vault path escapes the app folder');
    return file;
  }

  async function privateDirectory(dir: string): Promise<void> {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const info = await lstat(dir);
    if (!info.isDirectory()) throw new Error('A vault folder is not a folder');
    if ((info.mode & 0o777) !== 0o700) await chmod(dir, 0o700);
  }

  async function read(app: string, person: string): Promise<VaultEntry | null> {
    const file = entryPath(app, person);
    let handle;
    try {
      handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new Error('A vault entry could not be read safely');
    }
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_ENTRY_BYTES) throw new Error('A vault entry is not a regular file');
      return validEntry(JSON.parse(await handle.readFile('utf8')), app, person);
    } finally {
      await handle.close();
    }
  }

  async function write(entry: VaultEntry): Promise<void> {
    const file = entryPath(entry.app, entry.person);
    validEntry(entry, entry.app, entry.person);
    await privateDirectory(root);
    const dir = path.dirname(file);
    await privateDirectory(dir);
    const temporary = path.join(dir, `.tmp-${randomUUID()}`);
    try {
      const handle = await open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(entry)}\n`, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, file);
      await chmod(file, 0o600);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async function remove(app: string, person: string): Promise<void> {
    await rm(entryPath(app, person), { force: true });
  }

  async function names(dir: string): Promise<string[]> {
    try {
      return await readdir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  /** The apps that have a vault folder. */
  async function apps(): Promise<string[]> {
    return (await names(root)).filter((name) => APP_ID.test(name)).sort();
  }

  /** The people who have an entry for `app`. */
  async function people(app: string): Promise<string[]> {
    return (await names(appDirectory(app))).filter((name) => PERSON_ID.test(name)).sort();
  }

  /** Every entry of one person (an entry that cannot be read is left out and logged). */
  async function personEntries(person: string): Promise<VaultEntry[]> {
    if (!PERSON_ID.test(person)) throw new Error('Invalid person ID for the vault');
    const entries: VaultEntry[] = [];
    for (const app of await apps()) {
      try {
        const entry = await read(app, person);
        if (entry) entries.push(entry);
      } catch (error) {
        console.warn(`[vault] ${app}: an entry could not be read: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return entries;
  }

  /** Remove every entry of the app (with its data). */
  async function removeApp(app: string): Promise<void> {
    const dir = appDirectory(app);
    await rm(dir, { recursive: true, force: true });
    try {
      await lstat(dir);
      throw new Error('Vault entries remain after removal');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  /** Remove every entry of the person (with the person). */
  async function removePerson(person: string): Promise<void> {
    if (!PERSON_ID.test(person)) throw new Error('Invalid person ID for the vault');
    for (const app of await apps()) await remove(app, person);
  }

  return { root, path: entryPath, read, write, remove, apps, people, personEntries, removeApp, removePerson };
}

export type VaultStore = ReturnType<typeof vaultStoreAt>;

/** The box's vault. */
export function vaultStore(): VaultStore {
  return vaultStoreAt(VAULT_BASE_DIR);
}

/**
 * The people the vault has entries for who no longer exist (a removal made final while an app was busy, a restore of
 * an older backup): `known` is every person YouEye ID has, removed ones still within their 7 days included. Their
 * entries are removed through the key engine (`forgetPersonKeys`), so each app's `remove:` runs first.
 */
export async function vaultPeopleNotIn(vault: VaultStore, known: ReadonlySet<string>): Promise<string[]> {
  const gone = new Set<string>();
  for (const app of await vault.apps()) {
    for (const person of await vault.people(app)) if (!known.has(person)) gone.add(person);
  }
  return [...gone].sort();
}

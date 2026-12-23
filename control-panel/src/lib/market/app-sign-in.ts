/**
 * The sign-in the owner chooses for an app (`credentials[].choose`, app-format/sign-in.ts): its user name and password,
 * chosen at install and, for an entry with `change: restart`, changed later in Settings or with `youeye app sign-in`.
 *
 * - A chosen password is written to the entry's secret file (`secrets/<name>`), where a generated one would be, so
 *   env, files, setup files and connected apps use it unchanged.
 * - A chosen user name is kept in `/var/lib/youeye/app-<id>/sign-in/<entry id>` (folder 0700, files 0600), beside the
 *   secrets and inputs, so backups, restores and kept data carry it; every render reads it back as
 *   `${credential.<id>.username}` (`readSignIn`, through `buildCanonicalContext`).
 *
 * Values are never written to install.json, events or logs; only the admin credentials view shows them.
 */

import { appSecretStoreAt, BASE_DIR, isAppSecretName, writeAppSecret } from '@/lib/infrastructure/secrets';
import { checkSignInValue, isCredentialId, SignInValueError, type SignInValues } from './app-format/sign-in';
import type { AppManifest, CredentialSpec } from './types';

export const APP_SIGN_IN_DIR = 'sign-in';
// Credentials ids start with a letter, so this private filename cannot also be a user name entry.
export const PENDING_SIGN_IN = '_pending';

export type AppSignInStore = ReturnType<typeof appSecretStoreAt>;

export function appSignInStoreAt(baseDir: string): AppSignInStore {
  return appSecretStoreAt(baseDir, APP_SIGN_IN_DIR);
}

export const appSignInStore: AppSignInStore = appSignInStoreAt(BASE_DIR);

export interface SignInUndo {
  id: string;
  installationId?: string;
  username?: string | null;
  password?: { name: string; value: string };
  running?: string[];
}

export async function pendingSignInUndo(appId: string, installationId: string | undefined, store = appSignInStore): Promise<SignInUndo | null> {
  const pending = await store.read(appId, PENDING_SIGN_IN);
  if (!pending) return null;
  let undo: SignInUndo;
  try {
    undo = JSON.parse(pending) as SignInUndo;
  } catch {
    throw new Error('YouEye could not read the recovery record for this sign-in.');
  }
  if (!undo || !isCredentialId(undo.id) || undo.installationId !== installationId
    || (undo.username !== undefined && undo.username !== null && typeof undo.username !== 'string')
    || (undo.password && (!isAppSecretName(undo.password.name) || typeof undo.password.value !== 'string'))
    || (undo.running !== undefined && (!Array.isArray(undo.running) || undo.running.some(name => typeof name !== 'string')))) {
    throw new Error('The sign-in recovery record does not match this installation.');
  }
  return undo;
}

/** Attempt both private writes independently so one bad store does not prevent restoring the other. */
export async function restoreSignInValues(appId: string, undo: SignInUndo, store: AppSignInStore,
  writeSecret: typeof writeAppSecret): Promise<boolean> {
  const writes: Array<Promise<void>> = [];
  if (undo.username === null) writes.push(store.remove(appId, undo.id));
  else if (undo.username !== undefined) writes.push(store.write(appId, undo.id, undo.username));
  if (undo.password) writes.push(writeSecret(appId, undo.password.name, undo.password.value));
  return (await Promise.allSettled(writes)).every(result => result.status === 'fulfilled');
}

/** The previous runtime is gone. Finish its private undo before rendering the replacement installation. */
export async function settleKeptSignIn(appId: string, installationId: string | undefined,
  store = appSignInStore, writeSecret = writeAppSecret): Promise<void> {
  const undo = await pendingSignInUndo(appId, installationId, store);
  if (!undo) return;
  if (!await restoreSignInValues(appId, undo, store, writeSecret)) throw new Error('The previous sign-in could not be recovered. Retry the install.');
  await store.remove(appId, PENDING_SIGN_IN);
}

/** The entries a render can name (`${credential.<id>.username}`): those with an id. */
function entriesWithId(manifest: Pick<AppManifest, 'credentials'>): Array<CredentialSpec & { id: string }> {
  return (manifest.credentials ?? []).filter((entry): entry is CredentialSpec & { id: string } => Boolean(entry.id));
}

/**
 * The render context's `credential`: for every entry with an id, the user name the owner chose (when the entry lets
 * it be chosen and one is stored), else the entry's own. Empty when no entry has an id (no file is read then).
 */
export async function readSignIn(
  appId: string, manifest: Pick<AppManifest, 'credentials'>, store: AppSignInStore = appSignInStore,
): Promise<Record<string, { username: string }>> {
  const result: Record<string, { username: string }> = {};
  for (const entry of entriesWithId(manifest)) {
    const chosen = entry.choose?.username ? await store.read(appId, entry.id) : null;
    result[entry.id] = { username: chosen ?? entry.username };
  }
  return result;
}

/** The user name an entry renders with now: chosen, else the entry's. */
export async function signInUsername(appId: string, entry: Pick<CredentialSpec, 'id' | 'username' | 'choose'>,
  store: AppSignInStore = appSignInStore): Promise<string> {
  if (!entry.id || !entry.choose?.username) return entry.username;
  return await store.read(appId, entry.id) ?? entry.username;
}

/** The entry `id` of an app that lets something be chosen; SignInValueError when there is none. */
export function choosableEntry(manifest: Pick<AppManifest, 'credentials'>, id: string): CredentialSpec & { id: string } {
  const entry = entriesWithId(manifest).find((item) => item.id === id);
  if (!entry?.choose) throw new SignInValueError(id, null, 'this app has no sign-in of that id that can be chosen');
  return entry;
}

/** What an install writes: chosen user names by entry id, chosen passwords by secret name. */
export interface InstallSignInPlan {
  usernames: Record<string, string>;
  passwords: Record<string, string>;
}

/**
 * The install's chosen sign-in, decided before anything is created: an unknown entry, a field the entry doesn't let
 * be chosen, or a bad value is refused (SignInValueError, naming the entry and field, never the value). Empty values
 * were dropped by `readSignInRequest`: they keep the generated password and the entry's user name.
 */
export function planInstallSignIn(
  manifest: Pick<AppManifest, 'credentials'>, given: Record<string, SignInValues> | undefined,
): InstallSignInPlan {
  const plan: InstallSignInPlan = { usernames: {}, passwords: {} };
  for (const [id, values] of Object.entries(given ?? {})) {
    const entry = choosableEntry(manifest, id);
    if (values.username !== undefined && values.username !== '') {
      plan.usernames[id] = checkSignInValue(entry.choose, 'username', values.username, id);
    }
    if (values.password !== undefined && values.password !== '') {
      const password = checkSignInValue(entry.choose, 'password', values.password, id);
      if (Object.hasOwn(plan.passwords, entry.passwordSecret) && plan.passwords[entry.passwordSecret] !== password) {
        throw new SignInValueError(id, 'password', 'is the same password as another sign-in of this app; give it once');
      }
      plan.passwords[entry.passwordSecret] = password;
    }
  }
  return plan;
}

/**
 * Over kept data (a restore, a reinstall from kept data) only an entry the app renders again (`change: restart`) takes
 * a new value: an account the app keeps in its own data stays as it was, so a value given for it is refused.
 */
export function assertKeptSignIn(manifest: Pick<AppManifest, 'credentials' | 'metadata'>, plan: InstallSignInPlan): void {
  for (const entry of manifest.credentials ?? []) {
    if (!entry.id || !entry.choose || entry.choose.change === 'restart') continue;
    if (Object.hasOwn(plan.usernames, entry.id) || Object.hasOwn(plan.passwords, entry.passwordSecret)) {
      throw new SignInValueError(entry.id, null, 'the app keeps this sign-in in its own data, which this install keeps; '
        + `change it in ${manifest.metadata.name} itself`);
    }
  }
}

/**
 * The install routes' answer before an install starts: 400 `sign-in-invalid` for a value this app cannot take. Null
 * when the install may start; the engine checks again before it creates anything.
 */
export function installSignInRefusal(
  manifest: Pick<AppManifest, 'credentials' | 'metadata'>,
  config: { signIn?: Record<string, SignInValues>; adoptRetainedData?: boolean },
): Response | null {
  try {
    const plan = planInstallSignIn(manifest, config.signIn);
    if (config.adoptRetainedData) assertKeptSignIn(manifest, plan);
    return null;
  } catch (error) {
    if (error instanceof SignInValueError) return Response.json({ error: error.message, code: error.code }, { status: 400 });
    throw error;
  }
}

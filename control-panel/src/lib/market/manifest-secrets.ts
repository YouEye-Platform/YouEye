/**
 * A manifest's secrets and credentials, as the install and the update write them.
 *
 * An update may add a secret (`secrets:` gains an entry, e.g. a new admin password) and change `credentials:`.
 * The updater generates each declared secret the installation lacks inside its update transaction, one journaled
 * step per secret (`generate-secret-<name>`), before the new configuration is rendered. A rollback, also one
 * resumed after a restart, deletes exactly the secrets those steps name: never a secret the app had before.
 */

import { lstat } from 'node:fs/promises';
import path from 'node:path';
import {
  generateHexToken, generatePassword, generateSecretKey, deleteAppSecret, readAppSecret, writeAppSecret,
  isAppSecretName, appSecretStoreAt, BASE_DIR,
} from '../infrastructure/secrets';
import type { AppManifest, CredentialMeta, SecretSpec } from './types';

/** The generator for a declared secret (an unknown kind is a password, as at install). */
export function secretGenerator(type: string, length: number): () => string {
  switch (type) {
    case 'password': return () => generatePassword(length);
    case 'secretKey': return () => generateSecretKey(length);
    case 'hexToken': return () => generateHexToken(length);
    default: return () => generatePassword(length);
  }
}

/** The install record's `credentials` for a manifest: what Settings → Apps → Credentials shows. */
export function credentialRecords(manifest: Pick<AppManifest, 'credentials'>): CredentialMeta[] | undefined {
  return manifest.credentials?.length
    ? manifest.credentials.map((c) => ({
      label: c.label, username: c.username, passwordSecret: c.passwordSecret,
      ...(c.id ? { id: c.id } : {}),
      ...(c.choose ? { choose: c.choose } : {}),
    }))
    : undefined;
}

/** The journal step that generated one secret during an update. */
export const GENERATED_SECRET_STEP = 'generate-secret-';

export function generatedSecretStep(name: string): string {
  if (!isAppSecretName(name)) throw new Error('Invalid app secret name');
  return `${GENERATED_SECRET_STEP}${name}`;
}

/**
 * The secrets the update may generate: declared by the target manifest, **never declared by the installed one**, and
 * without a value (no value was read and the read did not fail). A secret the installed version already declared is
 * never generated, even when it reads as missing or empty: its data (an encryption key, a session secret)
 * was made with the old value, so a new one would make it unreadable. See `lostInstalledSecrets`.
 */
export function missingSecrets(
  target: Pick<AppManifest, 'secrets'>, installed: Pick<AppManifest, 'secrets'>,
  existing: Record<string, string | undefined>, unreadable: ReadonlySet<string>,
): SecretSpec[] {
  const declared = new Set((installed.secrets ?? []).map((secret) => secret.name));
  return target.secrets.filter((secret) => !declared.has(secret.name) && !existing[secret.name] && !unreadable.has(secret.name));
}

/**
 * The secrets a manifest uses where a running install has used them: every `${secret.<name>}` in its environment,
 * containers and sidecars, jobs, config templates, routes and setup files, and every value that names a secret by
 * itself (`api_key.secret`, the database's password file). Not counted: `secrets:` (the declarations),
 * `credentials:` (only shown to admins), the listing, and the install setup file (`setup/install.yaml`, `for:
 * install`), which runs once, on a fresh install, never at an update or a restore that brings the data back.
 */
export function secretsInUse(manifest: Partial<AppManifest>): Set<string> {
  const declared = new Set((manifest.secrets ?? []).map((secret) => secret.name));
  const used = new Set<string>();
  const scan = (value: unknown): void => {
    if (typeof value === 'string') {
      for (const match of value.matchAll(/\$\{\s*secret\.([a-z0-9_]{1,40})\s*\}/g)) used.add(match[1]);
      if (declared.has(value)) used.add(value);
    } else if (Array.isArray(value)) {
      value.forEach(scan);
    } else if (value && typeof value === 'object') {
      Object.values(value).forEach(scan);
    }
  };
  for (const [key, value] of Object.entries(manifest)) {
    if (key === 'secrets' || key === 'credentials' || key === 'metadata' || key === 'frozen' || key === 'setups') continue;
    scan(value);
  }
  for (const setup of manifest.setups ?? []) if (setup.for !== 'install') scan(setup);
  if (manifest.database && manifest.database.mode !== 'none') used.add('db_password');
  return used;
}

/**
 * Whether a YouEye wrote a file for the secret, though it reads as missing: an empty or whitespace-only file in
 * today's place (`app-<id>/secrets/<name>`), or the place an install before 0.6.3 used (`app-<id>/<name>`).
 */
export async function secretFileWritten(appId: string, name: string, baseDir: string = BASE_DIR): Promise<boolean> {
  const today = appSecretStoreAt(baseDir).path(appId, name);
  for (const file of [today, path.join(path.dirname(path.dirname(today)), name)]) {
    try {
      await lstat(file);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return true;
    }
  }
  return false;
}

/**
 * Secrets the installed version declares that no YouEye ever wrote on this box, so the update generates them: before
 * 0.6.20 an update did not generate a secret its release added (its `${secret.x}` rendered empty), so a box that took
 * such a release as an update has it declared without a file. One is generated only when nothing a running install
 * ran could have used it: the target still declares it, it has no value, no file for it exists or could not be read
 * (`unusable`: unreadable, or `secretFileWritten`), and the installed version uses it nowhere but its install setup
 * (`secretsInUse`). Open WebUI's `admin_password` (0.13.4.1) is one: it feeds only `setup/install.yaml`. Everything
 * else the installed version declared stops the update (`lostInstalledSecrets`).
 */
export function neverWrittenSecrets(
  target: Pick<AppManifest, 'secrets'>, installed: Partial<AppManifest>,
  existing: Record<string, string | undefined>, unusable: ReadonlySet<string>,
): SecretSpec[] {
  const declared = new Set((installed.secrets ?? []).map((secret) => secret.name));
  const used = secretsInUse(installed);
  return target.secrets.filter((secret) => declared.has(secret.name) && !existing[secret.name]
    && !unusable.has(secret.name) && !used.has(secret.name));
}

/**
 * Secrets the installed version declared and the target still declares that have no usable value and that the update
 * may not generate (`neverWrittenSecrets`): missing, empty or whitespace only while the installed version uses them,
 * or unreadable. Before 0.6.3 an install kept its secrets at `app-<id>/<file>`, which today's store
 * (`app-<id>/secrets/<name>`) does not read, so such an app lands here. The update stops on these.
 */
export function lostInstalledSecrets(
  target: Pick<AppManifest, 'secrets'>, installed: Partial<AppManifest>,
  existing: Record<string, string | undefined>, unusable: ReadonlySet<string> = new Set(),
): string[] {
  const declared = new Set((installed.secrets ?? []).map((secret) => secret.name));
  const generated = new Set(neverWrittenSecrets(target, installed, existing, unusable).map((secret) => secret.name));
  return target.secrets
    .filter((secret) => declared.has(secret.name) && !existing[secret.name] && !generated.has(secret.name))
    .map((secret) => secret.name);
}

/**
 * The install record's `lateSecrets` after an update: the secrets an update generated that the new version uses
 * nowhere but its install setup. That setup never ran with them on this box, so a credential built on one (Open
 * WebUI's admin@localhost) was never set up: the Credentials card says so instead of offering it. A name stays until
 * the app no longer declares it (only a new install runs the install setup); a later release that uses it elsewhere
 * does not make the account.
 */
export function lateSecretRecords(
  target: Partial<AppManifest>, before: readonly string[] | undefined, generated: readonly string[],
): string[] | undefined {
  const declared = new Set((target.secrets ?? []).map((secret) => secret.name));
  const used = secretsInUse(target);
  const late = [...new Set([...(before ?? []), ...generated.filter((name) => !used.has(name))])]
    .filter((name) => declared.has(name)).sort();
  return late.length ? late : undefined;
}

/**
 * The secrets of an app a restore (or a reinstall from kept data) brings back, read from the restored files. As in an
 * update: a declared secret with no file, in neither place a YouEye ever kept one, that nothing a running install
 * used, is one an update before 0.6.20 never wrote (its release added it and `${secret.x}` rendered empty), so a
 * backup of that box has none. It is generated like a new one (`onGenerated` is awaited before it is written, so a
 * rollback, or the cleanup of an install a restart cut off, can remove it) and returned in `generated`. Any other missing one stops the restore: the app's data may
 * need the old value. A file that cannot be read safely throws in `store.read`.
 */
export async function restoredSecrets(
  appId: string, manifest: Pick<AppManifest, 'secrets'> & Partial<AppManifest>,
  onGenerated: (name: string) => void | Promise<void>,
  store: { read: typeof readAppSecret; write: typeof writeAppSecret } = { read: readAppSecret, write: writeAppSecret },
  baseDir: string = BASE_DIR,
): Promise<{ values: Record<string, string>; generated: string[] }> {
  const used = secretsInUse(manifest);
  const values: Record<string, string> = {};
  const missing: typeof manifest.secrets = [];
  for (const secret of manifest.secrets) {
    const value = await store.read(appId, secret.name);
    if (value !== null) {
      values[secret.name] = value;
      continue;
    }
    if (used.has(secret.name) || await secretFileWritten(appId, secret.name, baseDir)) {
      throw new Error(`Restored secret ${secret.name} is missing`);
    }
    missing.push(secret);
  }
  // Written only once nothing stops the restore.
  for (const secret of missing) {
    await onGenerated(secret.name);
    values[secret.name] = await createMissingSecret(appId, secret, store);
  }
  return { values, generated: missing.map((secret) => secret.name) };
}

/**
 * The install's recovery record names a secret the restore is about to generate, before it is written: `lateSecrets`
 * (the account it is for was never set up) and `restoreGeneratedSecrets` (the cleanup of an install a restart cut off
 * keeps the app's data, and removes these; see removeRestoreGeneratedSecrets).
 */
export function recordRestoreGeneratedSecret(
  record: { restoreGeneratedSecrets?: string[]; lateSecrets?: string[] }, manifest: Partial<AppManifest>, name: string,
): void {
  record.restoreGeneratedSecrets = [...new Set([...(record.restoreGeneratedSecrets ?? []), name])];
  record.lateSecrets = lateSecretRecords(manifest, record.lateSecrets, [name]);
}

/**
 * An install that keeps the app's data (a restore, a reinstall from kept data) and did not finish: the secrets it
 * generated go again, so the next restore sees them as never written and marks their account not set up, instead
 * of reading one as a restored value. Only declared secret names; the first failure throws.
 */
export async function removeRestoreGeneratedSecrets(
  appId: string, names: readonly string[] | undefined, remove: (appId: string, name: string) => Promise<unknown> = deleteAppSecret,
): Promise<void> {
  for (const name of names ?? []) {
    if (typeof name === 'string' && isAppSecretName(name)) await remove(appId, name);
  }
}

/** The update stops before changing anything: a secret the installed version uses has no usable value. */
export class InstalledSecretMissingError extends Error {
  readonly code = 'installed-secret-missing';
  constructor(appId: string, names: string[]) {
    const list = names.join(', ');
    const many = names.length > 1;
    super(`The update of ${appId} stopped before changing anything: the installed version uses the secret${many ? 's' : ''} `
      + `${list}, but ${many ? 'they are' : 'it is'} missing, empty or unreadable on this box. The app's data may need the old `
      + `value${many ? 's' : ''}, so YouEye makes no new one. Restore ${appId} from a backup made before ${many ? 'they' : 'it'} went missing; `
      + `or, if you know nothing used ${many ? 'them' : 'it'}, run youeye app secret generate ${appId} `
      + `${many ? '<name> for each of them' : names[0]} on the box, then update again.`);
    this.name = 'InstalledSecretMissingError';
  }
}

/** Generate and write one missing secret; refuses when it exists by now (a secret is never regenerated). */
export async function createMissingSecret(
  appId: string, secret: Pick<SecretSpec, 'name' | 'generator' | 'length'>,
  store: { read: typeof readAppSecret; write: typeof writeAppSecret } = { read: readAppSecret, write: writeAppSecret },
): Promise<string> {
  if (await store.read(appId, secret.name) !== null) throw new Error(`The secret ${secret.name} of ${appId} exists already`);
  const value = secretGenerator(secret.generator, secret.length)();
  await store.write(appId, secret.name, value);
  return value;
}

/** The secrets an update operation generated, from its journal steps (intended or completed). */
export function generatedSecretNames(record: { steps: ReadonlyArray<{ id?: string }> }): string[] {
  return record.steps
    .map((step) => step.id)
    .filter((id): id is string => typeof id === 'string' && id.startsWith(GENERATED_SECRET_STEP))
    .map((id) => id.slice(GENERATED_SECRET_STEP.length))
    .filter(isAppSecretName);
}

/** Rollback: delete the secrets this update generated (idempotent: an absent one is fine). */
export async function removeGeneratedSecrets(
  record: { appId: string; steps: ReadonlyArray<{ id?: string }> },
  remove: typeof deleteAppSecret = deleteAppSecret,
): Promise<string[]> {
  const names = generatedSecretNames(record);
  for (const name of names) await remove(record.appId, name);
  return names;
}

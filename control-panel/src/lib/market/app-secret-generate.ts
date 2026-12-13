/**
 * `youeye app secret generate <app> <name>`: the owner's way past an update that stopped on a secret the installed
 * version uses but the box has no value for (`InstalledSecretMissingError`). A new value can make data the app saved
 * with the old one unreadable, so the CLI asks for `--yes` first; this side refuses a secret that exists (or cannot
 * be read safely) and a name the installed version does not declare, and never returns the value.
 */

import { isAppSecretName, readAppSecret, writeAppSecret } from '../infrastructure/secrets';
import type { AppManifest } from './types';
import { createMissingSecret } from './manifest-secrets';

export class AppSecretGenerateError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) {
    super(message);
    this.name = 'AppSecretGenerateError';
  }
}

export interface AppSecretGenerateDeps {
  installed: (appId: string) => Promise<boolean>;
  manifest: (appId: string) => Promise<Pick<AppManifest, 'secrets'>>;
  store: { read: typeof readAppSecret; write: typeof writeAppSecret };
}

async function defaultDeps(): Promise<AppSecretGenerateDeps> {
  const { readInstallMetadata } = await import('./metadata');
  const { readFrozenUpdateManifest } = await import('./frozen-manifest');
  return {
    installed: async (appId) => Boolean(await readInstallMetadata(appId)),
    manifest: (appId) => readFrozenUpdateManifest(appId),
    store: { read: readAppSecret, write: writeAppSecret },
  };
}

/** Generate the installed version's declared secret `name` of `appId`, which has no value; returns its name only. */
export async function generateAppSecret(appId: string, name: string, deps?: AppSecretGenerateDeps): Promise<{ generated: string }> {
  if (!isAppSecretName(name)) throw new AppSecretGenerateError('Invalid secret name', 400, 'secret-invalid');
  const use = deps ?? await defaultDeps();
  if (!await use.installed(appId)) throw new AppSecretGenerateError(`${appId} is not installed`, 404, 'app-not-installed');
  const spec = (await use.manifest(appId)).secrets.find((secret) => secret.name === name);
  if (!spec) {
    throw new AppSecretGenerateError(`The installed version of ${appId} does not use a secret named ${name}`, 409, 'secret-not-declared');
  }
  let existing: string | null;
  try {
    existing = await use.store.read(appId, name);
  } catch {
    throw new AppSecretGenerateError(`The secret ${name} of ${appId} exists but cannot be read safely; fix or remove its file first`,
      409, 'secret-unreadable');
  }
  if (existing !== null) {
    throw new AppSecretGenerateError(`The secret ${name} of ${appId} has a value already; YouEye never replaces one`, 409, 'secret-exists');
  }
  await createMissingSecret(appId, spec, use.store);
  return { generated: name };
}

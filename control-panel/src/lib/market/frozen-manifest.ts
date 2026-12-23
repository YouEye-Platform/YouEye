import { execCommand } from '@/lib/incus/server';
import { loadFrozenApp } from './app-format/compile';
import { AppUpdatePreflightError } from './update-inventory';
import type { AppManifest, FrozenAppSource } from './types';

/**
 * Installed registration is the runtime contract; a mutable catalog is not.
 *
 * The registration (youeye_ui.apps.manifest) holds the compiled model the dashboard reads plus
 * `frozen`: the app's source `youeye-app.yaml` and setup files. The model is always rebuilt
 * from that source, read leniently (structure only), so a stricter validator never orphans an
 * installed app.
 */
/** The app model from a stored registration or backup manifest (its `frozen` source). */
export function appFromFrozenRegistration(registration: unknown): AppManifest {
  const frozen = (registration as { frozen?: Partial<FrozenAppSource> } | null)?.frozen;
  if (frozen?.schema !== 'youeye.frozen-app.v1' || typeof frozen.manifest !== 'string'
    || !frozen.setups || typeof frozen.setups !== 'object' || Array.isArray(frozen.setups)
    || Object.values(frozen.setups).some((text) => typeof text !== 'string')) {
    throw new Error('No frozen app source');
  }
  return loadFrozenApp({
    manifest: frozen.manifest,
    setups: frozen.setups as Record<string, string>,
    version: typeof frozen.version === 'string' ? frozen.version : undefined,
  });
}

/**
 * The installed app's model from its registration text. With `expectedDigest` (the install
 * record's `manifestDigest`), the digest recomputed from the frozen source must match it.
 */
export function parseFrozenAppManifest(raw: string, appId: string, installedVersion?: string, expectedDigest?: string): AppManifest {
  try {
    const manifest = appFromFrozenRegistration(JSON.parse(raw));
    if (manifest.metadata.id !== appId) throw new Error('Wrong app');
    if (installedVersion && manifest.version !== installedVersion) {
      throw new AppUpdatePreflightError('frozen-version-mismatch',
        'Installed manifest and recorded runtime version disagree.');
    }
    if (expectedDigest !== undefined && manifest.frozen?.digest !== expectedDigest) {
      throw new AppUpdatePreflightError('frozen-digest-mismatch',
        `The installed copy of ${appId}'s manifest does not match its install record `
        + `(copy ${manifest.frozen?.digest ?? 'none'}, record ${expectedDigest || 'none'}); it was changed after install.`);
    }
    return manifest;
  } catch (error) {
    if (error instanceof AppUpdatePreflightError) throw error;
    throw new AppUpdatePreflightError('frozen-manifest-unavailable',
      'A complete frozen installed manifest is required.');
  }
}

/** An installed app's model, rebuilt from its frozen copy (never the live catalog). */
export async function readInstalledAppManifest(appId: string): Promise<AppManifest> {
  return readFrozenUpdateManifest(appId);
}

/**
 * The model of an app that may or may not be installed: its frozen copy when it is installed,
 * otherwise the catalog's current manifest (`fromCatalog`).
 */
export async function installedOrCatalogManifest(
  appId: string,
  fromCatalog: () => Promise<AppManifest>,
): Promise<AppManifest> {
  const { readInstallMetadata } = await import('./metadata');
  return await readInstallMetadata(appId) ? readInstalledAppManifest(appId) : fromCatalog();
}

/**
 * An installed app's model from its registration's frozen copy, checked against the install
 * record: the copy's digest must equal the record's `manifestDigest`.
 */
export async function readFrozenUpdateManifest(appId: string, installedVersion?: string): Promise<AppManifest> {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(appId)) throw new Error('Invalid app identity');
  const { readInstallMetadata } = await import('./metadata');
  const meta = await readInstallMetadata(appId);
  if (!meta) {
    throw new AppUpdatePreflightError('frozen-manifest-unavailable', `${appId} has no install record.`);
  }
  if (!meta.manifestDigest) {
    throw new AppUpdatePreflightError('frozen-digest-mismatch',
      `The install record of ${appId} has no manifest digest, so its installed copy cannot be checked.`);
  }
  // A copy parsed and verified for this digest is cached: reading it on every reconcile pass cost two `psql` execs per
  // installed app every 30 s. The digest alone does not identify the copy: a native app's record digest is its Market
  // listing's, which stays the same when only its release changes (0.6.4 → 0.6.4-dev.2). So the cached copy must also
  // be of the version the caller expects, or, when the caller gives none, of the record's installed version; any other
  // copy is read again. (A stale copy failed every reopen and recovery of such an update, refused the next update of a
  // native app without a database, and could be posted back to the dashboard by a manifest sync.)
  const cached = frozenManifestCache().get(appId);
  const expectedVersion = installedVersion || meta.installedVersion;
  if (cached?.digest === meta.manifestDigest && (!expectedVersion || cached.manifest.version === expectedVersion)) {
    return structuredClone(cached.manifest);
  }
  const result = await execCommand('youeye-postgres', [
    'psql', '-U', 'youeye', '-d', 'youeye_ui', '-At', '-v', 'ON_ERROR_STOP=1', '-c',
    `SELECT manifest::text FROM apps WHERE id='${appId}'`,
  ], { timeout: 10_000, wholeStdout: true });
  if (result.exitCode !== 0) {
    // The database gave no answer: this says nothing of the copy itself.
    throw new AppUpdatePreflightError('frozen-manifest-unread',
      'The installed app manifest could not be read.');
  }
  const manifest = parseFrozenAppManifest(result.stdout, appId, installedVersion, meta.manifestDigest);
  // Its household folders at the places its install record keeps (the source names only the kinds).
  const { resolveInstalledFolders, hasUnresolvedFolders, readHouseholdRecord } = await import('./household-folders');
  if (hasUnresolvedFolders(manifest)) {
    resolveInstalledFolders(manifest, meta.householdFolders, await readHouseholdRecord().catch(() => undefined));
  }
  frozenManifestCache().set(appId, { digest: meta.manifestDigest, manifest: structuredClone(manifest) });
  return manifest;
}

/** Verified frozen manifests by app id, shared by every route bundle of this process. */
function frozenManifestCache(): Map<string, { digest: string; manifest: AppManifest }> {
  const registry = globalThis as typeof globalThis & { __youeyeFrozenManifests?: Map<string, { digest: string; manifest: AppManifest }> };
  registry.__youeyeFrozenManifests ??= new Map();
  return registry.__youeyeFrozenManifests;
}

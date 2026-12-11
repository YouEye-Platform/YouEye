import type { AppManifest } from '@/lib/market/types';
import { getContainerName } from '@/lib/market/engine-helpers';
import { resolveAppManifestValue, resolveOwnPostgres } from './manifest-values';

/** Frozen manifest binds the app's logical owner to its restored secret. */
export function resolveOwnPostgresRestore(manifest: AppManifest, appId: string) {
  const declaration = manifest.backup?.ownPostgres;
  if (manifest.database?.mode !== 'own' || !declaration) {
    throw new Error('Backup is missing own-database restore metadata');
  }
  const own = resolveOwnPostgres(declaration, appId);
  const databaseContainer = manifest.containers.find(spec =>
    getContainerName(appId, spec.name, manifest.containers.length) === own.container);
  if (!databaseContainer || databaseContainer.name !== manifest.database.container
    || own.container.startsWith('youeye-')
    || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(own.container)) {
    throw new Error('Application database restore target is outside its declared runtime');
  }
  // The app's env (env_mapping) belongs to its main container, as at install.
  const envOf = (spec: AppManifest['containers'][number]) => ({ ...(spec.primary ? manifest.env_mapping : {}), ...spec.environment });
  const databaseEnv = envOf(databaseContainer);
  const adminUser = resolveAppManifestValue(databaseEnv.POSTGRES_USER || 'postgres', appId);
  if ([own.database, own.user, adminUser].some(value => !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(value))
    || ['postgres', 'template0', 'template1', 'youeye', 'youeye_ui', 'youeye_id', 'pointer'].includes(own.database)) {
    throw new Error('Application database restore identity is unavailable');
  }
  if (own.user === adminUser) return { ...own, adminUser, passwordFile: undefined };
  const passwordSources = manifest.containers.flatMap(spec => {
    const env = envOf(spec);
    if (resolveAppManifestValue(env.PGUSER || '', appId) !== own.user) return [];
    const match = /^\$\{secret\.([a-z0-9_]+)\}$/.exec(env.PGPASSWORD || '');
    const secret = match && manifest.secrets.find(item => item.name === match[1]);
    if (!secret || secret.file !== `secrets/${secret.name}`) return [];
    return [secret.name];
  });
  const files = [...new Set(passwordSources)];
  if (files.length !== 1) throw new Error('Application database owner needs one declared restored password secret');
  // `passwordFile` is the secret's name in the app's secret store.
  return { ...own, adminUser, passwordFile: files[0] };
}

/**
 * Null when an app backup's own-database dump can be loaded into the engine that runs now (`server_version_num`):
 * its PostgreSQL major (`ownPostgresMajor` in backup-meta.json, since 0.6.22) is not newer. A backup without it
 * restores as before.
 */
export function ownPostgresBackupProblem(recordedMajor: unknown, serverVersion: number | undefined): string | null {
  if (typeof recordedMajor !== 'number' || !Number.isInteger(recordedMajor) || serverVersion === undefined) return null;
  const running = Math.floor(serverVersion / 10000);
  if (recordedMajor <= running) return null;
  return `This backup was made with PostgreSQL ${recordedMajor}; the app's database runs PostgreSQL ${running}. `
    + 'Update the app first, then restore the backup.';
}

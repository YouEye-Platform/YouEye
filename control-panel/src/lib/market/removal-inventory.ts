import { appSecretNameFromFile, readAppSecret } from '../infrastructure/secrets';
import { execCommand } from '../incus/server';
import { PLATFORM_DATABASES, PLATFORM_POSTGRES_CONTAINER, PLATFORM_POSTGRES_ADMIN } from '../backup/postgres';
import { inspectAppStorage } from './storage';
import type { InstallMetadata } from './types';
import type { MissingAppData } from './missing-data';

export function validateDatabaseNames(metadata: InstallMetadata) {
  for (const identifier of [metadata.databaseName, metadata.databaseUser]) {
    if (!identifier || !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(identifier)
      || ['postgres', 'template0', 'template1', 'youeye_id_owner', 'youeye_id_app', ...PLATFORM_DATABASES].includes(identifier)) {
      throw new Error('Invalid retained app database identity');
    }
  }
}

/** Inspect through the maintenance database even when an earlier DROP succeeded.
 * A role without its database may still hold the original credential. */
export async function inspectSharedDatabase(metadata: InstallMetadata) {
  validateDatabaseNames(metadata);
  const result = await execCommand(PLATFORM_POSTGRES_CONTAINER, [
    'psql', '-X', '-U', PLATFORM_POSTGRES_ADMIN, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-tAc',
    `WITH d AS (SELECT datdba FROM pg_database WHERE datname='${metadata.databaseName}'),
          r AS (SELECT * FROM pg_roles WHERE rolname='${metadata.databaseUser}')
     SELECT CASE
       WHEN EXISTS (SELECT FROM r WHERE rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls
          OR NOT rolcanlogin OR EXISTS (SELECT FROM pg_auth_members WHERE member=r.oid)
          OR EXISTS (SELECT FROM pg_database WHERE datdba=r.oid AND datname<>'${metadata.databaseName}')) THEN 'foreign'
       WHEN EXISTS (SELECT FROM d JOIN r ON d.datdba=r.oid) THEN 'owned'
       WHEN EXISTS (SELECT FROM d) THEN 'foreign'
       WHEN EXISTS (SELECT FROM r) THEN 'role'
       ELSE 'absent' END`,
  ], { timeout: 10_000 });
  const state = result.stdout.trim();
  if (result.exitCode !== 0 || !['owned', 'role', 'absent'].includes(state)) {
    throw new Error('Cannot verify the shared database and its owner. Check PostgreSQL and retry removal.');
  }
  const name = appSecretNameFromFile(metadata.databasePasswordFile ?? '');
  const credential = await readAppSecret(metadata.appId, name);
  return { database: state === 'owned', role: state !== 'absent', credential: !!credential };
}

/** Caller holds lifecycle admission and has checked the immutable resource owners. */
export async function inspectRemovalInventory(metadata: InstallMetadata): Promise<MissingAppData | undefined> {
  const volumes = metadata.storageVolumes ?? [];
  // Admission resources bind a volume by name. A second pool for that name
  // makes ownership ambiguous, even if one of the two is currently absent.
  const pools = new Map<string, string>();
  for (const volume of volumes) {
    if (pools.has(volume.name) && pools.get(volume.name) !== volume.pool) {
      throw new Error('App storage identity is ambiguous across storage locations');
    }
    pools.set(volume.name, volume.pool);
  }
  const status = await inspectAppStorage(volumes, true);
  const missing: MissingAppData = { volumes: [] };
  for (const item of status.unavailable) {
    const volume = volumes.find(v => !v.attachmentOnly && v.pool === item.pool && v.name === item.volume);
    if (!volume || volume.sharedGroup || item.reason !== 'volume-missing') {
      throw new Error('App storage is unavailable. Reconnect it and retry removal.');
    }
    missing.volumes.push(item.volume);
  }
  if (metadata.databaseMode === 'shared') {
    const db = await inspectSharedDatabase(metadata);
    if (!db.database) missing.database = true;
    if (!db.role) missing.role = true;
    if (!db.credential) missing.credential = true;
  }
  return missing.volumes.length || missing.database || missing.credential ? missing : undefined;
}

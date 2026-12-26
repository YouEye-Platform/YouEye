import { randomUUID } from 'node:crypto';
import { execCommand, incusUploadFile, getInstanceState, updateInstanceState } from '@/lib/incus/server';
import { beginContainerMaintenance } from '@/lib/maintenance/container-maintenance';
import { runOwnedPostgresBackup } from './owned-postgres-operation';
import { restoredAppOwnerSessionPolicy } from './postgres-owner-policy';
import { forgetUIRegistrations } from '@/lib/market/ui-registrations-cache';
import { requestAppIconsSync } from '@/lib/market/app-icons-sync';

export const PLATFORM_POSTGRES_CONTAINER = 'youeye-postgres';
export const PLATFORM_POSTGRES_ADMIN = 'youeye';
/** YouEye ID's own database and its two logins (lib/postgres/identity-database.ts). */
export const IDENTITY_DATABASE_NAME = 'youeye_id';
/**
 * The platform databases a core backup holds, each in `backup-meta.json`'s list. `pointer` and `youeye_id` are left out
 * where they do not exist yet (a box from before YouEye AI, a backup from before YouEye ID had its own database), so a
 * backup without them restores: YouEye ID's is then made again from the identity tables in `youeye`.
 */
export const PLATFORM_DATABASES = ['youeye', 'youeye_ui', 'pointer', IDENTITY_DATABASE_NAME] as const;
export const REQUIRED_PLATFORM_DATABASES = ['youeye', 'youeye_ui'] as const;

export function isPlatformDatabase(value: string): value is (typeof PLATFORM_DATABASES)[number] {
  return (PLATFORM_DATABASES as readonly string[]).includes(value);
}

export const IDENTITY_DATABASE_ROLES = ['youeye_id_owner', 'youeye_id_app'] as const;

/** The platform's own roles: its administrator, YouEye ID's logins and PostgreSQL's superuser. No app may name them. */
function isPlatformRole(value: string): boolean {
  return value === PLATFORM_POSTGRES_ADMIN || value === 'postgres' || (IDENTITY_DATABASE_ROLES as readonly string[]).includes(value);
}

/** The platform's databases and PostgreSQL's own (maintenance and templates). No app may name them. */
function isReservedDatabase(value: string): boolean {
  return isPlatformDatabase(value) || [IDENTITY_DATABASE_NAME, 'postgres', 'template0', 'template1'].includes(value);
}

export async function platformDatabaseExists(databaseInput: string): Promise<boolean> {
  const database = checkedIdentifier(databaseInput, 'Database name');
  const result = await checkedExec(PLATFORM_POSTGRES_CONTAINER, [
    'psql', '--username', PLATFORM_POSTGRES_ADMIN, '--dbname', 'postgres',
    '--tuples-only', '--no-align', '--command',
    `SELECT 1 FROM pg_database WHERE datname='${sqlLiteral(database)}'`,
  ], 10_000, `PostgreSQL database check for ${database}`);
  return result.stdout.trim() === '1';
}

/** The platform databases' size on disk together (a dump of each is about as large or smaller). */
export async function platformDatabasesBytes(): Promise<number> {
  const names = PLATFORM_DATABASES.map(name => `'${sqlLiteral(checkedIdentifier(name, 'Database name'))}'`).join(', ');
  const result = await checkedExec(PLATFORM_POSTGRES_CONTAINER, [
    'psql', '--username', PLATFORM_POSTGRES_ADMIN, '--dbname', 'postgres',
    '--tuples-only', '--no-align', '--command',
    `SELECT coalesce(sum(pg_database_size(datname)), 0) FROM pg_database WHERE datname IN (${names})`,
  ], 10_000, 'PostgreSQL platform database sizes');
  const bytes = Number(result.stdout.trim());
  return Number.isFinite(bytes) && bytes >= 0 ? bytes : 0;
}

const POSTGRES_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

function checkedIdentifier(value: string, label: string): string {
  if (!POSTGRES_IDENTIFIER.test(value)) {
    throw new Error(`${label} must be a safe PostgreSQL identifier`);
  }
  return value;
}

function quotedIdentifier(value: string, label: string): string {
  return `"${checkedIdentifier(value, label)}"`;
}

function sqlLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

// Logical app dumps omit role catalogs. Reconstruct the scoped owner's
// session privacy policy along with its credential, never arbitrary archived
// role settings, administrator privileges, or preload-library grants.
const PRIVATE_ROLE_SESSION = {
  PGOPTIONS: '-c log_statement=none -c log_min_error_statement=panic -c log_min_messages=panic -c log_min_duration_statement=-1 -c log_min_duration_sample=-1 -c log_duration=off -c log_statement_stats=off',
};

async function checkedExec(
  container: string,
  command: string[],
  timeout: number,
  operation: string,
) {
  // A dump is data: all of it, never only its last megabyte.
  const result = await execCommand(container, command, { timeout, wholeStdout: true });
  if (result.exitCode !== 0) {
    const reason = postgresFailureReason(result.stderr);
    throw new Error(reason ? `${operation} failed: ${reason}` : `${operation} failed`);
  }
  return result;
}

/**
 * PostgreSQL's own reason for a failure, for errors, restore events and logs: "failed" alone cannot be diagnosed.
 * Only its ERROR/FATAL/PANIC lines (and pg_dump's or psql's own `error:` lines) are kept, the last two, bounded. The
 * DETAIL, CONTEXT and HINT lines are dropped: while a dump is applied they quote rows (`Key (email)=(…)`, a COPY
 * line). Statements carrying a credential never come through here (they run from a private file).
 */
export function postgresFailureReason(stderr: string): string {
  return stderr.split('\n')
    .map(line => line.trim())
    .filter(line => /^(?:psql:\S*:\d+: )?(?:ERROR|FATAL|PANIC):|^(?:pg_dump|pg_restore|psql): error:/.test(line))
    .slice(-2)
    .map(line => line.length > 300 ? `${line.slice(0, 300)}…` : line)
    .join(' ');
}

/**
 * Drop a database even while clients hold or reopen connections. `WITH (FORCE)` locks the database
 * before it ends their sessions, so a client that reconnects at once (a pool) cannot slip in between a
 * separate terminate and the drop, which failed "is being accessed by other users" (PostgreSQL 13+).
 */
async function dropDatabaseForced(container: string, maintenance: string[], database: string): Promise<void> {
  await checkedExec(container, [
    ...maintenance, '--command', `DROP DATABASE IF EXISTS ${quotedIdentifier(database, 'Database name')} WITH (FORCE)`,
  ], 30_000, `Drop PostgreSQL database ${database}`);
}

export async function dumpPostgresDatabase(options: {
  container: string;
  database: string;
  user: string;
}): Promise<string> {
  const database = checkedIdentifier(options.database, 'Database name');
  const user = checkedIdentifier(options.user, 'Database user');
  const result = await checkedExec(options.container, [
    'pg_dump', '--username', user, '--dbname', database,
    '--no-owner', '--no-privileges',
  ], 120_000, `PostgreSQL dump for ${database}`);
  return result.stdout;
}

/**
 * The `server_version_num` of an app's own PostgreSQL (140019 for 14.19), read as `user`; undefined when it can't be
 * read (the value is a record for later restores, never a reason to fail a backup).
 */
export async function readPostgresServerVersion(container: string, user: string, database: string): Promise<number | undefined> {
  try {
    const result = await execCommand(container, ['psql', '--username', checkedIdentifier(user, 'Database user'),
      '--dbname', checkedIdentifier(database, 'Database name'), '--tuples-only', '--no-align', '--command', 'SHOW server_version_num'],
    { timeout: 10_000 });
    const value = result.stdout.trim();
    return result.exitCode === 0 && /^\d{5,7}$/.test(value) ? Number(value) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Caller holds the owning app lifecycle; never start a foreign/system database. The dump, and the engine's
 * `server_version_num` it was made with (see readPostgresServerVersion).
 */
export async function dumpAppOwnedPostgresDatabase(options: {
  container: string; database: string; user: string; ownedContainers: string[];
}): Promise<{ dump: string; serverVersion?: number }> {
  if (!options.ownedContainers.includes(options.container)
    || options.container.startsWith('youeye-')) throw new Error('Application database is not an owned backup target');
  const database = checkedIdentifier(options.database, 'Database name');
  const user = checkedIdentifier(options.user, 'Database user');
  const change = async (action: 'start' | 'stop') => {
    try {
      await updateInstanceState(options.container, action, false);
    } catch (error) {
      throw new Error('Application database backup state transition failed', { cause: error });
    }
  };
  return runOwnedPostgresBackup(async () => ({
    dump: await dumpPostgresDatabase({ ...options, database, user }),
    serverVersion: await readPostgresServerVersion(options.container, user, database),
  }), {
    state: async () => {
      const response = await getInstanceState(options.container);
      const state = (response.metadata as { status?: unknown } | undefined)?.status;
      return response.type === 'error' || typeof state !== 'string' ? 'Unknown' : state;
    },
    start: () => change('start'), stop: () => change('stop'),
    ready: async () => {
      for (let attempt = 0; attempt < 30; attempt++) {
        try {
          const result = await execCommand(options.container,
            ['pg_isready', '--username', user, '--dbname', database], { timeout: 5_000 });
          if (result.exitCode === 0) return;
        } catch { /* A newly started OCI database may not accept exec yet. */ }
        await new Promise(resolve => setTimeout(resolve, 1_000));
      }
      throw new Error('Application database did not become ready for backup');
    },
    maintenance: () => beginContainerMaintenance([options.container], { operation: 'backup-own-postgres-originally-stopped' }),
  });
}

async function applyPostgresDump(options: {
  container: string;
  database: string;
  user: string;
  dump: Buffer;
}): Promise<void> {
  const database = checkedIdentifier(options.database, 'Database name');
  const user = checkedIdentifier(options.user, 'Database user');
  const remotePath = `/tmp/youeye-restore-${randomUUID()}.sql`;
  await incusUploadFile(options.container, remotePath, options.dump, {
    timeout: 300_000,
    mode: '0600',
  });
  try {
    await checkedExec(options.container, [
      'psql', '--username', user, '--dbname', database,
      '--set', 'ON_ERROR_STOP=1', '--file', remotePath,
    ], 300_000, `PostgreSQL restore for ${database}`);
  } finally {
    await execCommand(options.container, ['rm', '-f', remotePath], { timeout: 5_000 })
      .catch(() => undefined);
  }
}

export async function replacePlatformDatabase(databaseInput: string, dump: Buffer): Promise<void> {
  const database = checkedIdentifier(databaseInput, 'Database name');
  const databaseIdentifier = quotedIdentifier(database, 'Database name');
  const adminIdentifier = quotedIdentifier(PLATFORM_POSTGRES_ADMIN, 'Database owner');
  const maintenance = ['psql', '--username', PLATFORM_POSTGRES_ADMIN, '--dbname', 'postgres', '--set', 'ON_ERROR_STOP=1'];

  await dropDatabaseForced(PLATFORM_POSTGRES_CONTAINER, maintenance, database);
  await checkedExec(PLATFORM_POSTGRES_CONTAINER, [
    ...maintenance, '--command', `CREATE DATABASE ${databaseIdentifier} OWNER ${adminIdentifier}`,
  ], 10_000, `Create PostgreSQL database ${database}`);
  try {
    await applyPostgresDump({
      container: PLATFORM_POSTGRES_CONTAINER,
      database,
      user: PLATFORM_POSTGRES_ADMIN,
      dump,
    });
  } finally {
    // The dashboard's registrations came back with its database: the reconciler reads them again, and the apps' icons
    // are the backup's until they are sent again.
    if (database === 'youeye_ui') {
      forgetUIRegistrations();
      requestAppIconsSync({ registered: true });
    }
  }
}

/**
 * YouEye ID's database from a backup: made again empty with its logins, grants and pg_hba lines, then the dump
 * applied as its owner login, so every object is the owner's as the move makes them. The schema step that follows
 * (`refreshIdentitySchemaAfterRestore`) finds the move's record in it and adds only this release's changes.
 */
export async function replaceIdentityDatabase(dump: Buffer): Promise<void> {
  await dropIdentityDatabase();
  const { ensureIdentityDatabase, identityDumpAsOwner } = await import('@/lib/postgres/identity-database');
  await ensureIdentityDatabase();
  await applyPostgresDump({
    container: PLATFORM_POSTGRES_CONTAINER,
    database: IDENTITY_DATABASE_NAME,
    user: PLATFORM_POSTGRES_ADMIN,
    dump: identityDumpAsOwner(dump),
  });
}

/**
 * A backup made before YouEye ID had its own database: the restored `youeye` holds its tables, so YouEye ID's database
 * goes and the schema step copies them again, as the System update's move did.
 */
export async function dropIdentityDatabase(): Promise<void> {
  const maintenance = ['psql', '--username', PLATFORM_POSTGRES_ADMIN, '--dbname', 'postgres', '--set', 'ON_ERROR_STOP=1'];
  await dropDatabaseForced(PLATFORM_POSTGRES_CONTAINER, maintenance, IDENTITY_DATABASE_NAME);
}

/** The apps the restored dashboard database holds a service credential for (active or revoked). */
export async function listRestoredAppCredentialIds(): Promise<string[]> {
  const query = ['psql', '--username', PLATFORM_POSTGRES_ADMIN, '--dbname', 'youeye_ui',
    '--set', 'ON_ERROR_STOP=1', '--tuples-only', '--no-align', '--command'];
  // A dashboard database from before the table existed has no rows to reconcile.
  const exists = await checkedExec(PLATFORM_POSTGRES_CONTAINER, [
    ...query, `SELECT to_regclass('public.app_service_credentials') IS NOT NULL`,
  ], 10_000, 'Inspect restored app credentials');
  if (exists.stdout.trim() !== 't') return [];
  const result = await checkedExec(PLATFORM_POSTGRES_CONTAINER, [
    ...query, 'SELECT app_id FROM public.app_service_credentials ORDER BY app_id',
  ], 10_000, 'List restored app credentials');
  return result.stdout.split('\n').map(line => line.trim()).filter(line => /^[a-z0-9][a-z0-9-]{0,62}$/.test(line));
}

/**
 * Remove the shared database and role a restore made for an app whose reinstall then failed. With no install
 * they belong to nothing, and an install refuses an app whose database or role already exists.
 */
export async function dropPlatformAppDatabase(options: { database: string; user: string }): Promise<void> {
  const database = checkedIdentifier(options.database, 'App database name');
  const user = checkedIdentifier(options.user, 'App database user');
  if (isReservedDatabase(database) || isPlatformRole(user)) throw new Error('Refusing to drop a platform database');
  const maintenance = ['psql', '--username', PLATFORM_POSTGRES_ADMIN, '--dbname', 'postgres', '--set', 'ON_ERROR_STOP=1'];
  await dropDatabaseForced(PLATFORM_POSTGRES_CONTAINER, maintenance, database);
  await checkedExec(PLATFORM_POSTGRES_CONTAINER, [
    ...maintenance, '--command', `DROP ROLE IF EXISTS ${quotedIdentifier(user, 'App database user')}`,
  ], 10_000, `Drop PostgreSQL role ${user}`);
}

/** UI must remain stopped until restored verifier rows are denied. */
export async function suspendRestoredAppCredentials(): Promise<void> {
  await checkedExec(PLATFORM_POSTGRES_CONTAINER, [
    'psql', '--username', PLATFORM_POSTGRES_ADMIN, '--dbname', 'youeye_ui',
    '--set', 'ON_ERROR_STOP=1', '--command',
    `DO $$ BEGIN
      IF to_regclass('public.app_service_credentials') IS NOT NULL THEN
        ALTER TABLE public.app_service_credentials ADD COLUMN IF NOT EXISTS ready BOOLEAN NOT NULL DEFAULT FALSE;
        UPDATE public.app_service_credentials SET ready = FALSE;
      END IF;
    END $$;`,
  ], 10_000, 'Suspend restored app credential readiness');
}

async function createAppRole(user: string, password: string | null) {
  const userIdentifier = quotedIdentifier(user, 'App database user');
  const ownerSessionPolicy = restoredAppOwnerSessionPolicy(user);
  const maintenance = ['psql', '--username', PLATFORM_POSTGRES_ADMIN, '--dbname', 'postgres', '--set', 'ON_ERROR_STOP=1'];
  const rolePath = `/tmp/youeye-role-${randomUUID()}.sql`;
  const passwordSql = password ? `'${sqlLiteral(password)}'` : 'NULL';
  const roleSql = `CREATE ROLE ${userIdentifier} LOGIN PASSWORD ${passwordSql};\n`
    + ownerSessionPolicy;
  await incusUploadFile(PLATFORM_POSTGRES_CONTAINER, rolePath, Buffer.from(roleSql, 'utf8'), {
    timeout: 10_000,
    mode: '0600',
  });
  try {
    const result = await execCommand(PLATFORM_POSTGRES_CONTAINER, [
      ...maintenance, '--single-transaction', '--file', rolePath,
    ], { timeout: 10_000, environment: PRIVATE_ROLE_SESSION });
    if (result.exitCode !== 0) throw new Error('Restore application database owner failed');
  } finally {
    await execCommand(PLATFORM_POSTGRES_CONTAINER, ['rm', '-f', rolePath], { timeout: 5_000 })
      .catch(() => undefined);
  }
}

/** Restore only verified survivors on a clean target. Never replace another
 * installation's role or database, or invent a missing password. */
export async function restoreIncompleteAppDatabase(options: {
  database: string; user: string; password: string | null; dump?: Buffer;
}) {
  const database = checkedIdentifier(options.database, 'App database name');
  const user = checkedIdentifier(options.user, 'App database user');
  if (isReservedDatabase(database) || isPlatformRole(user)) throw new Error('Refusing to restore a platform database');
  const maintenance = ['psql', '--username', PLATFORM_POSTGRES_ADMIN, '--dbname', 'postgres', '--set', 'ON_ERROR_STOP=1'];
  const present = await checkedExec(PLATFORM_POSTGRES_CONTAINER, [
    ...maintenance, '-tAc', `SELECT EXISTS (SELECT FROM pg_database WHERE datname='${database}')
      OR EXISTS (SELECT FROM pg_roles WHERE rolname='${user}')`,
  ], 10_000, 'Check retained database target');
  if (present.stdout.trim() !== 'f') throw new Error('Retained database target is not empty');
  await createAppRole(user, options.password);
  if (!options.dump) return;
  let created = false;
  try {
    await checkedExec(PLATFORM_POSTGRES_CONTAINER, [
      ...maintenance, '--command', `CREATE DATABASE "${database}" OWNER "${user}"`,
    ], 10_000, 'Restore retained database');
    created = true;
    await applyPostgresDump({ container: PLATFORM_POSTGRES_CONTAINER, database, user, dump: options.dump });
  } catch (error) {
    // Only roll back creates acknowledged during this attempt. In particular,
    // a racing CREATE must never cause a different database to be dropped.
    if (created) await dropDatabaseForced(PLATFORM_POSTGRES_CONTAINER, maintenance, database);
    await checkedExec(PLATFORM_POSTGRES_CONTAINER, [...maintenance, '--command', `DROP ROLE "${user}"`],
      10_000, 'Undo retained database role creation');
    throw error;
  }
}

export async function replacePlatformAppDatabase(options: {
  database: string;
  user: string;
  password: string;
  dump: Buffer;
}): Promise<void> {
  const database = checkedIdentifier(options.database, 'App database name');
  const user = checkedIdentifier(options.user, 'App database user');
  // An app's backup names its database and role; a corrupt or hostile one must not name the platform's, which this
  // would FORCE-drop (the Control Panel's own database) and replace.
  if (isReservedDatabase(database) || isPlatformRole(user)) throw new Error('Refusing to replace a platform database');
  const databaseIdentifier = quotedIdentifier(database, 'App database name');
  const userIdentifier = quotedIdentifier(user, 'App database user');
  const maintenance = ['psql', '--username', PLATFORM_POSTGRES_ADMIN, '--dbname', 'postgres', '--set', 'ON_ERROR_STOP=1'];

  await dropDatabaseForced(PLATFORM_POSTGRES_CONTAINER, maintenance, database);
  await checkedExec(PLATFORM_POSTGRES_CONTAINER, [
    ...maintenance, '--command', `DROP ROLE IF EXISTS ${userIdentifier}`,
  ], 10_000, `Drop PostgreSQL role ${user}`);

  await createAppRole(user, options.password);
  await checkedExec(PLATFORM_POSTGRES_CONTAINER, [
    ...maintenance, '--command', `CREATE DATABASE ${databaseIdentifier} OWNER ${userIdentifier}`,
  ], 10_000, `Create PostgreSQL database ${database}`);
  await applyPostgresDump({
    container: PLATFORM_POSTGRES_CONTAINER,
    database,
    // The dump deliberately carries no owner or grant statements. Restore it
    // as the app role so tables, sequences, and routines remain visible and
    // writable to the app instead of becoming platform-admin-owned objects.
    user,
    dump: options.dump,
  });
}

export async function restoreOwnPostgresDatabase(options: {
  container: string;
  database: string;
  user: string;
  adminUser?: string;
  password?: string;
  dump: Buffer;
}): Promise<void> {
  const database = checkedIdentifier(options.database, 'App database name');
  const user = checkedIdentifier(options.user, 'App database user');
  const admin = checkedIdentifier(options.adminUser ?? user, 'App database administrator');
  const ownerSessionPolicy = admin !== user ? restoredAppOwnerSessionPolicy(user) : '';
  if (admin !== user && !options.password) throw new Error('Application database owner credential is unavailable');
  const databaseIdentifier = quotedIdentifier(database, 'App database name');
  const userIdentifier = quotedIdentifier(user, 'App database user');
  const maintenance = ['psql', '--username', admin, '--dbname', 'postgres', '--set', 'ON_ERROR_STOP=1'];

  if (admin !== user) {
    const exists = await checkedExec(options.container, [...maintenance, '--tuples-only', '--no-align',
      '--command', `SELECT 1 FROM pg_roles WHERE rolname='${sqlLiteral(user)}'`], 10_000, 'Inspect application database owner');
    const rolePath = `/tmp/youeye-role-${randomUUID()}.sql`;
    // No grant/superuser/CREATEDB is restored. The administrator creates the
    // scoped database; logical objects are imported as their actual app owner.
    const statement = `${exists.stdout.trim() === '1' ? 'ALTER' : 'CREATE'} ROLE ${userIdentifier} LOGIN PASSWORD '${sqlLiteral(options.password!)}';\n`
      + ownerSessionPolicy;
    await incusUploadFile(options.container, rolePath, Buffer.from(statement), { timeout: 10_000, mode: '0600' });
    try {
      const result = await execCommand(options.container, [...maintenance, '--file', rolePath], {
        timeout: 10_000, environment: PRIVATE_ROLE_SESSION,
      });
      if (result.exitCode !== 0) throw new Error('Restore application database owner failed');
    } finally {
      const removed = await execCommand(options.container, ['rm', '-f', rolePath], { timeout: 5_000 });
      if (removed.exitCode !== 0) throw new Error('Restored application database owner credential cleanup failed');
    }
  }

  await dropDatabaseForced(options.container, maintenance, database);
  await checkedExec(options.container, [
    ...maintenance, '--command', `CREATE DATABASE ${databaseIdentifier} OWNER ${userIdentifier}`,
  ], 10_000, `Create PostgreSQL database ${database}`);
  await applyPostgresDump({ ...options, database, user });
}

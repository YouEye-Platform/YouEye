import { AsyncLocalStorage } from 'node:async_hooks';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { createPlatformDatabase, type PlatformDatabaseCredentials } from '@/lib/postgres/platform-transport';
import { platformDatabasePause, platformDatabasePauseThroughSpine } from '@/lib/postgres/platform';
import { identityStandalone } from './standalone';

/**
 * YouEye ID's own database, `youeye_id` (docs/youeye-id.md). Which connection a command takes depends on the process:
 *
 * - YouEye ID in its own container (`youeye-id`): the runtime login `youeye_id_app` (rows only, no schema changes),
 *   from the file Spine writes into the container when it places YouEye ID there. It holds no other login.
 * - The Control Panel: no connection at all, except inside `withIdentityDatabase` for the work that must reach the
 *   tables themselves: the schema step of a System update or a fresh install (which also moves the tables from the
 *   platform database), the check after it, and a full restore's same setup. There it uses the owner login
 *   `youeye_id_owner`, which only the Control Panel holds. Everything else asks YouEye ID through its internal API
 *   (lib/identity/internal-api.ts).
 */

export const IDENTITY_DATABASE = 'youeye_id';
export const IDENTITY_OWNER_ROLE = 'youeye_id_owner';
export const IDENTITY_APP_ROLE = 'youeye_id_app';
/** Where Spine puts the runtime login in youeye-id (spine/internal/identityhost: DatabaseURLFile). */
export const IDENTITY_DATABASE_URL_FILE = '/etc/youeye-id/database.url';
/** The owner login's password, in the Control Panel's data folder beside the platform one (Data/postgres). */
export const IDENTITY_OWNER_SECRET = '.youeye_id_owner_password';
/** The runtime login's password: Spine reads it to write youeye-id's file; the Control Panel never connects with it. */
export const IDENTITY_APP_SECRET = '.youeye_id_app_password';

/**
 * Why the Control Panel opens YouEye ID's database as its owner: the only reasons it may. `schema`: a System update's
 * schema step and a fresh install's (the tables, moved the first time); `health`: the check after that step that the
 * tables are there (no rows read: YouEye ID may not be placed yet); `restore`: a full restore's same setup. Backups
 * dump the database whole in the PostgreSQL container, without this login.
 */
export type IdentityDatabasePurpose = 'schema' | 'health' | 'restore' | 'test';

const scope = new AsyncLocalStorage<IdentityDatabasePurpose>();

/** Runs work with the Control Panel allowed to reach YouEye ID's database as its owner. */
export function withIdentityDatabase<T>(purpose: IdentityDatabasePurpose, work: () => Promise<T>): Promise<T> {
  return scope.run(purpose, work);
}

/** The purpose the current work runs under, or null outside withIdentityDatabase. */
export function identityDatabasePurpose(): IdentityDatabasePurpose | null {
  return scope.getStore() ?? null;
}

export class IdentityDatabaseRefused extends Error {
  constructor() {
    super('The Control Panel reaches YouEye ID only through its API');
    this.name = 'IdentityDatabaseRefused';
  }
}

/** YouEye ID in youeye-id, or the Control Panel (anything else). */
export type IdentityProcess = 'standalone' | 'control-panel';

export function identityProcess(env: NodeJS.ProcessEnv = process.env): IdentityProcess {
  return identityStandalone(env) ? 'standalone' : 'control-panel';
}

/** Reads `postgresql://user:password@host:port/database` from a small root-only file. */
export async function readIdentityDatabaseURL(path = IDENTITY_DATABASE_URL_FILE): Promise<PlatformDatabaseCredentials> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let raw: string;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 4096) throw new Error('YouEye ID\'s database address is not a small file');
    raw = await file.readFile('utf8');
  } finally {
    await file.close();
  }
  return parseIdentityDatabaseURL(raw.trim());
}

export function parseIdentityDatabaseURL(value: string): PlatformDatabaseCredentials {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('YouEye ID\'s database address is not readable');
  }
  const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
  const user = decodeURIComponent(url.username);
  if (url.protocol !== 'postgresql:' || !url.hostname || database !== IDENTITY_DATABASE || user !== IDENTITY_APP_ROLE || !url.password) {
    throw new Error('YouEye ID\'s database address is not its runtime login on its own database');
  }
  return { host: url.hostname, port: url.port || '5432', user, password: decodeURIComponent(url.password), database };
}

/** The owner login, for the Control Panel's own work on the tables (the schema step, backups, the copy). */
export async function identityOwnerCredentials(): Promise<PlatformDatabaseCredentials> {
  const [{ readSecret }, { spineClient }] = await Promise.all([
    import('@/lib/infrastructure/secrets'), import('@/lib/spine/client'),
  ]);
  const password = await readSecret('postgres', IDENTITY_OWNER_SECRET);
  if (!password) throw new Error('YouEye ID\'s database owner login is missing');
  const platform = await spineClient.getPostgresCredentials();
  return { host: platform.host, port: platform.port, user: IDENTITY_OWNER_ROLE, password, database: IDENTITY_DATABASE };
}

type Database = ReturnType<typeof createPlatformDatabase>;
const runtimeKey = Symbol.for('youeye.identity-postgres');
const ownerKey = Symbol.for('youeye.identity-postgres-owner');
const state = globalThis as typeof globalThis & { [runtimeKey]?: Database; [ownerKey]?: Database };

function runtimeDatabase(): Database {
  return state[runtimeKey] ??= createPlatformDatabase(() => readIdentityDatabaseURL(),
    { paused: () => platformDatabasePauseThroughSpine() });
}

function ownerDatabase(): Database {
  return state[ownerKey] ??= createPlatformDatabase(() => identityOwnerCredentials(), { paused: () => platformDatabasePause() });
}

/**
 * Runs one trusted SQL command on YouEye ID's tables, on the connection this process may hold (above). In the Control
 * Panel outside withIdentityDatabase it opens nothing and throws IdentityDatabaseRefused.
 */
export async function identityDatabaseCommand(command: string): Promise<string> {
  switch (identityProcess()) {
    case 'standalone':
      return runtimeDatabase().command(command);
    default:
      if (!identityDatabasePurpose()) throw new IdentityDatabaseRefused();
      return ownerDatabase().command(command);
  }
}

/** The move of the system database lets go of the owner connection with the platform one. */
export async function closeIdentityDatabase(): Promise<void> {
  const owner = state[ownerKey];
  if (owner) await owner.close().catch(() => undefined);
}

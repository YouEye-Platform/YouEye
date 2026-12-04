import { lstat, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { spineClient } from '@/lib/spine/client';
import { createPlatformDatabase } from './platform-transport';

/**
 * While the System update moves the system database to a newer PostgreSQL (postgres-system-move.ts), this file names
 * the request. Both Control Panel processes (the panel and YouEye ID) read it before each command: database work
 * waits until the move's record is no longer `started`. Spine's undo removes it too.
 */
export const PLATFORM_DATABASE_PAUSE = '/var/lib/youeye/postgres/upgrade/moving';
export const PLATFORM_DATABASE_MOVING = 'The database is moving to a newer PostgreSQL with the System update; try again in a few minutes.';

/** The pause's words while the named move is started; null without a pause file or once its move has ended. */
export async function platformDatabasePause(path = PLATFORM_DATABASE_PAUSE): Promise<string | null> {
  try {
    await lstat(path);
  } catch {
    return null;
  }
  const request = (await readFile(path, 'utf8').catch(() => '')).trim();
  if (!request) return null;
  const { postgresMoveRecordPath, readPostgresMoveRecord } = await import('@/lib/infrastructure/postgres-major');
  const record = await readPostgresMoveRecord(postgresMoveRecordPath(request, join(path, '..'))).catch(() => null);
  return record?.state === 'started' ? PLATFORM_DATABASE_MOVING : null;
}

// CP and ID each own at most one connection (two total), including when Next
// loads this module in several route bundles. Credentials remain server-side.
const key = Symbol.for('youeye.platform-postgres');
const state = globalThis as typeof globalThis & { [key]?: ReturnType<typeof createPlatformDatabase> };
const database = state[key] ??= createPlatformDatabase(() => spineClient.getPostgresCredentials(),
  { paused: () => platformDatabasePause() });
export const platformCommand = database.command;

/** The move begins: this process lets go of its connection; the other one stops at its next command. */
export async function pausePlatformDatabase(requestId: string): Promise<void> {
  const { writeFile, mkdir } = await import('node:fs/promises');
  await mkdir(join(PLATFORM_DATABASE_PAUSE, '..'), { recursive: true, mode: 0o700 });
  await writeFile(PLATFORM_DATABASE_PAUSE, `${requestId}\n`, { mode: 0o600 });
  await database.close();
}

export async function resumePlatformDatabase(): Promise<void> {
  await rm(PLATFORM_DATABASE_PAUSE, { force: true });
}

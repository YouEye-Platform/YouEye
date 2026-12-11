import { lstat, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { spineClient } from '@/lib/spine/client';
import { createPlatformDatabase } from './platform-transport';
import { identityStandalone } from '@/lib/identity/standalone';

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

/**
 * The pause as YouEye ID in its own container sees it: it has no data folder, so Spine's door reads the same file and
 * record. A door that cannot answer is no pause, as a missing file is.
 */
export async function platformDatabasePauseThroughSpine(now = Date.now()): Promise<string | null> {
  // Asked before every command: one answer serves the commands of the next second (a sign-in runs several).
  if (!doorPause || now - doorPause.at >= 1_000) {
    const answer = await spineClient.identityDatabasePause().catch(() => null);
    doorPause = { at: now, words: answer?.paused === true ? PLATFORM_DATABASE_MOVING : null };
  }
  return doorPause.words;
}
let doorPause: { at: number; words: string | null } | null = null;

// CP and ID each own at most one connection (two total), including when Next
// loads this module in several route bundles. Credentials remain server-side.
const key = Symbol.for('youeye.platform-postgres');
const state = globalThis as typeof globalThis & { [key]?: ReturnType<typeof createPlatformDatabase> };
// YouEye ID in its own container holds no platform login: its own database is lib/identity/database.ts.
const database = state[key] ??= createPlatformDatabase(async () => {
  if (identityStandalone()) throw new Error('YouEye ID reaches only its own database');
  return spineClient.getPostgresCredentials();
}, { paused: () => platformDatabasePause() });
export const platformCommand = database.command;

/** The move begins: this process lets go of its connection; the other one stops at its next command. */
export async function pausePlatformDatabase(requestId: string): Promise<void> {
  const { writeFile, mkdir } = await import('node:fs/promises');
  await mkdir(join(PLATFORM_DATABASE_PAUSE, '..'), { recursive: true, mode: 0o700 });
  await writeFile(PLATFORM_DATABASE_PAUSE, `${requestId}\n`, { mode: 0o600 });
  await database.close();
  // YouEye ID's database moves with the cluster: the owner connection goes too (youeye-id reads the pause itself).
  await (await import('@/lib/identity/database')).closeIdentityDatabase();
}

export async function resumePlatformDatabase(): Promise<void> {
  await rm(PLATFORM_DATABASE_PAUSE, { force: true });
}

/**
 * Which PostgreSQL major the system database's files belong to, and the guard that keeps `youeye-postgres` on it.
 *
 * PostgreSQL refuses to start on files made by another major, and nothing but the System update's `move-postgres`
 * step (postgres-system-move.ts) moves the files. So every path that creates or rebuilds the container (first deploy,
 * a missing container, an unhealthy repair, Settings' system update) takes its image from here: the pin of the major
 * in `PG_VERSION`, the newest pin for empty data, and a refusal for a major this release has no image for or while a
 * move is open (its `data` may be renamed: an empty one would be initialised over it).
 *
 * The move record (`upgrade/<sha256(request)>/move.json`) is shared with Spine, which reads it to undo a move during
 * the update's recovery (spine/internal/systemupdate/core_postgres_move.go): its fields are snake_case.
 */

import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { NEWEST_POSTGRES, postgresPinOfMajor, type PostgresPin } from './system-images';

/** The database's folder on Data, as the Control Panel and the host both see it. */
export const POSTGRES_ROOT = '/var/lib/youeye/postgres';
export const POSTGRES_DATA = `${POSTGRES_ROOT}/data`;
export const POSTGRES_UPGRADE_ROOT = `${POSTGRES_ROOT}/upgrade`;

export const POSTGRES_MOVE_SCHEMA = 'youeye.postgres-move.v1';

/**
 * Stages, written to the record before each effect. Spine's undo and the Control Panel's own use the same names:
 * `checking` and `dumping` change nothing; from `stopping` on, the container or the files may differ.
 */
export const POSTGRES_MOVE_STAGES = [
  'checking', 'dumping', 'stopping', 'renaming', 'rebuilding', 'starting', 'restoring', 'verifying', 'recording',
  'undoing', 'done',
] as const;
export type PostgresMoveStage = (typeof POSTGRES_MOVE_STAGES)[number];

/**
 * started: the move runs (or its process was lost). moved: the files are on the new major. kept: it did not happen
 * (not due, a check failed, or a failure that was undone) and the box stays on the old major. failed: the undo itself
 * failed. rolled-back: Spine's recovery undid it.
 */
export type PostgresMoveState = 'started' | 'moved' | 'kept' | 'failed' | 'rolled-back';

export interface PostgresMoveSide {
  major: number;
  version: string;
  image: string;
  /** The image's fingerprint in the box's image store: the undo rebuilds from it with no network. */
  fingerprint: string;
}

export interface PostgresMoveRecord {
  schema: typeof POSTGRES_MOVE_SCHEMA;
  request_id: string;
  state: PostgresMoveState;
  stage: PostgresMoveStage;
  /** Set once the move is due and its checks passed, before anything changes. */
  from?: PostgresMoveSide;
  to?: PostgresMoveSide;
  /** youeye-postgres's own config and devices before the move (no volatile keys): the undo puts them back. */
  instance?: { config: Record<string, string>; devices: Record<string, Record<string, string>> };
  /** Why it was kept or failed, in plain words. */
  reason?: string;
  /** What Spine's step shows: "moved 17.10 → 18.7: …" or "kept PostgreSQL 17: …". */
  evidence?: string;
  /** Sum of pg_database_size before the move, and of the dumps. */
  database_bytes?: number;
  dump_bytes?: number;
  started_at: string;
  updated_at: string;
  finished_at?: string;
  /** The old files and the dumps were removed (14 days after `moved`; at the next pass for kept or rolled back). */
  cleaned_at?: string;
}

/** The folder of one request's move: its record and its dumps. */
export function postgresMoveDir(requestId: string, root = POSTGRES_UPGRADE_ROOT): string {
  return join(root, createHash('sha256').update(requestId).digest('hex'));
}

export function postgresMoveRecordPath(requestId: string, root = POSTGRES_UPGRADE_ROOT): string {
  return join(postgresMoveDir(requestId, root), 'move.json');
}

/** The old files a move keeps beside `data`. */
export function postgresOldDataPath(major: number, root = POSTGRES_ROOT): string {
  if (!Number.isSafeInteger(major) || major < 10 || major > 99) throw new Error(`Invalid PostgreSQL major ${major}`);
  return join(root, `data-${major}`);
}

export async function readPostgresMoveRecord(path: string): Promise<PostgresMoveRecord | null> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const record = JSON.parse(raw) as PostgresMoveRecord;
  if (record.schema !== POSTGRES_MOVE_SCHEMA || typeof record.request_id !== 'string' || typeof record.state !== 'string') {
    throw new Error(`The PostgreSQL move record ${path} is not readable`);
  }
  return record;
}

/** Every move record on the box, newest first (by `started_at`). An unreadable one is reported, not skipped. */
export async function listPostgresMoveRecords(root = POSTGRES_UPGRADE_ROOT): Promise<Array<{ dir: string; record: PostgresMoveRecord }>> {
  let names: string[];
  try {
    names = await readdir(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const records: Array<{ dir: string; record: PostgresMoveRecord }> = [];
  for (const name of names) {
    if (!/^[a-f0-9]{64}$/.test(name)) continue;
    const record = await readPostgresMoveRecord(join(root, name, 'move.json'));
    if (record) records.push({ dir: join(root, name), record });
  }
  return records.sort((a, b) => b.record.started_at.localeCompare(a.record.started_at));
}

/** A move that is not finished: its `data` may be renamed, or its container on another image. */
export async function openPostgresMove(root = POSTGRES_UPGRADE_ROOT): Promise<PostgresMoveRecord | null> {
  return (await listPostgresMoveRecords(root)).find(({ record }) => record.state === 'started')?.record ?? null;
}

/** The major in `PG_VERSION`, or null when the folder has no database yet (a first deploy initialises it). */
export async function readPostgresDataMajor(dataDir = POSTGRES_DATA): Promise<number | null> {
  let raw: string;
  try {
    raw = await readFile(join(dataDir, 'PG_VERSION'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`The PostgreSQL files' version could not be read: ${(error as Error).message}`);
  }
  const value = raw.trim();
  if (!/^\d{1,3}$/.test(value)) throw new Error(`The PostgreSQL files' version "${value.slice(0, 16)}" is not readable`);
  return Number(value);
}

export class PostgresMajorError extends Error {
  constructor(message: string, readonly code: 'unknown-major' | 'move-open') {
    super(message);
    this.name = 'PostgresMajorError';
  }
}

/** The pin for files of `major` (null: empty data, the newest). Refuses a major this release has no image for. */
export function postgresPinFor(major: number | null): PostgresPin {
  if (major === null) return NEWEST_POSTGRES;
  const pin = postgresPinOfMajor(major);
  if (pin) return pin;
  throw new PostgresMajorError(major > NEWEST_POSTGRES.major
    ? `This database was made by a newer PostgreSQL (${major}) than this System knows (up to ${NEWEST_POSTGRES.major}); `
      + 'PostgreSQL is left as it is. Start the newer System again (Recovery → the other System).'
    : `This database was made by PostgreSQL ${major}, which this System has no image for; PostgreSQL is left as it is.`,
  'unknown-major');
}

/**
 * The image `youeye-postgres` may be created or rebuilt on now: the pin of its files' major. Refused while a move is
 * open, and for files of a major this release has no image for.
 */
export async function postgresPinForData(options: { dataDir?: string; upgradeRoot?: string } = {}): Promise<PostgresPin> {
  const open = await openPostgresMove(options.upgradeRoot);
  if (open) {
    throw new PostgresMajorError('The system database is moving to a newer PostgreSQL (System update '
      + `${open.request_id}); PostgreSQL is not recreated until the move has ended or been undone.`, 'move-open');
  }
  return postgresPinFor(await readPostgresDataMajor(options.dataDir));
}

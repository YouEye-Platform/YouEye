/**
 * After a move of the system database (postgres-system-move.ts) the old files (`data-<old>`) and the dumps stay on
 * Data: the box can still go back while they are there. The health monitor's 6-hour pass removes them 14 days after
 * a move that worked, and at the next pass for a move that was kept or rolled back (only dumps are left then). Never
 * while a System update runs or a move is open, and never for a move that failed (the update's recovery decides).
 */

import { lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { writeJsonAtomically } from '@/lib/bridges/atomic-json-store';
import type { CoreUpdateStatus } from '@/lib/spine/client';
import {
  listPostgresMoveRecords,
  POSTGRES_ROOT,
  postgresOldDataPath,
  readPostgresDataMajor,
  type PostgresMoveRecord,
} from './postgres-major';

export const POSTGRES_KEEP_DAYS = 14;
const DAY_MS = 24 * 3600_000;

/** The files a move leaves in its folder beside move.json. */
const DUMP_FILE = /^(globals\.sql|db-\d+\.dump|restore\.log|filter\.status)(\.partial)?$/;

export interface PostgresCleanupDeps {
  root: string;
  now: () => Date;
  /** A System update holds the box (Spine's journal has a request that has not ended). */
  coreBusy: () => Promise<boolean>;
  log: (line: string) => void;
}

/** When a moved record's old files go (14 days after the move ended). */
export function postgresKeptUntil(record: PostgresMoveRecord): Date | null {
  if (record.state !== 'moved' || record.cleaned_at || !record.finished_at) return null;
  return new Date(Date.parse(record.finished_at) + POSTGRES_KEEP_DAYS * DAY_MS);
}

async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function removeDumps(dir: string): Promise<void> {
  for (const name of await readdir(dir)) {
    if (DUMP_FILE.test(name)) await rm(join(dir, name), { force: true });
  }
}

/** One pass: what it removed, as lines for the log. */
export async function cleanPostgresMoves(deps: PostgresCleanupDeps): Promise<string[]> {
  const upgrade = join(deps.root, 'upgrade');
  const records = await listPostgresMoveRecords(upgrade);
  if (!records.some(({ record }) => !record.cleaned_at && record.state !== 'failed')) return [];
  if (records.some(({ record }) => record.state === 'started')) return [];
  if (await deps.coreBusy()) return [];
  const done: string[] = [];
  const now = deps.now();
  for (const [index, { dir, record }] of records.entries()) {
    if (record.cleaned_at || record.state === 'failed' || record.state === 'started') continue;
    if (record.state === 'moved') {
      const until = postgresKeptUntil(record);
      if (!until || now < until || !record.from || !record.to) continue;
      // A later move from the same major (after a way back by hand) made the data-<old> there now: it is that
      // move's way back, and this record has only its own dumps left.
      const from = record.from.major;
      const later = records.slice(0, index).some(({ record: newer }) => newer.from?.major === from);
      if (later) {
        done.push(`removed the dumps of an earlier move to ${record.to.major} (a later move keeps its own files)`);
      } else {
        // The files in use are the new major's: only then is data-<old> what the move left.
        if (await readPostgresDataMajor(join(deps.root, 'data')) !== record.to.major) continue;
        const old = postgresOldDataPath(from, deps.root);
        if (await exists(old)) await rm(old, { recursive: true, force: true });
        done.push(`removed PostgreSQL ${from}'s files and the dumps of the move to ${record.to.major}`);
      }
    } else {
      // kept or rolled back: the files in use are the old ones; only the dumps are left.
      done.push(`removed the dumps of a PostgreSQL move that was ${record.state === 'kept' ? 'kept' : 'rolled back'}`);
    }
    await removeDumps(dir);
    const cleaned: PostgresMoveRecord = { ...record, cleaned_at: now.toISOString(), updated_at: now.toISOString() };
    await writeJsonAtomically(join(dir, 'move.json'), cleaned);
  }
  for (const line of done) deps.log(line);
  return done;
}

/** The real box: Data at /var/lib/youeye, Spine's journal for a running System update. */
export async function cleanPostgresMovesOnBox(): Promise<string[]> {
  const { spineClient } = await import('@/lib/spine/client');
  return cleanPostgresMoves({
    root: POSTGRES_ROOT,
    now: () => new Date(),
    coreBusy: async () => {
      const status = await spineClient.getCoreUpdateStatus();
      return !!status.transaction && !status.transaction.complete;
    },
    log: line => console.log(`[postgres-cleanup] ${line}`),
  });
}

/** What Settings → System shows for the system database (postgres-status in the System route). */
export interface PostgresSystemStatus {
  /** The major of the files in use (null: none yet). */
  major: number | null;
  newestMajor: number;
  /** The next System update moves it. */
  moveDue: boolean;
  /** The newest move that did not happen, if the box is still on the old major: its reason. */
  lastKept?: { reason: string; at: string };
  /** Old files kept after a move: until when, and about how much room they take. */
  previousKept?: { major: number; until: string; bytes: number };
}

/** Settings' System update status, with the major the next update moves the system database from when it is due. */
export type CoreUpdateStatusWithPostgres = CoreUpdateStatus & { postgres_move?: { from: number } };

export async function readPostgresSystemStatus(root = POSTGRES_ROOT): Promise<PostgresSystemStatus> {
  const { NEWEST_POSTGRES } = await import('./system-images');
  const major = await readPostgresDataMajor(join(root, 'data'));
  const records = await listPostgresMoveRecords(join(root, 'upgrade'));
  const status: PostgresSystemStatus = { major, newestMajor: NEWEST_POSTGRES.major,
    moveDue: major !== null && major < NEWEST_POSTGRES.major };
  const newest = records[0]?.record;
  // The box is still on the old major and its newest move ended without moving (kept, rolled back, or failed).
  if (status.moveDue && newest && newest.state !== 'started' && newest.state !== 'moved' && newest.reason) {
    status.lastKept = { reason: newest.reason, at: newest.finished_at ?? newest.updated_at };
  }
  const moved = records.find(({ record }) => postgresKeptUntil(record))?.record;
  if (moved?.from && major === moved.to?.major && await exists(postgresOldDataPath(moved.from.major, root))) {
    status.previousKept = { major: moved.from.major, until: postgresKeptUntil(moved)!.toISOString(),
      bytes: (moved.database_bytes ?? 0) + (moved.dump_bytes ?? 0) };
  }
  return status;
}

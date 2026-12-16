/**
 * The System update's `move-postgres` step, run by the target release's Control Panel: the system database
 * (`youeye-postgres`) moves from its files' major to the newest pin (17 → 18) by dump and restore.
 *
 * Spine starts it once (`POST /api/appliance/core-postgres`) while its journal has `move-postgres` started, then reads
 * the record until it ends. Every stage is written to the record (`upgrade/<sha256(request)>/move.json`) before its
 * effect. The platform and the apps on the shared server are already stopped by the update's checkpoint; the Control
 * Panel closes its own connections and answers database work with "the database is moving" until the end.
 *
 *   moved        the files are on the new major; the old ones stay in `data-<old>` for 14 days (postgres-cleanup.ts)
 *   kept         not due, a check before any change failed, or a later failure that was undone: the box stays on the
 *                old major and the next System update tries again. The update goes on (installed boxes keep updating).
 *   failed       the undo failed too: Spine's step fails and the update's recovery undoes it (`recovery-postgres`)
 *
 * A Control Panel that restarts in the middle leaves the record `started` with no process behind it: Spine sees that,
 * fails the step, and its recovery puts the old files and image back the same way the undo here does.
 */

import { rename, rm, mkdir, lstat, readdir } from 'node:fs/promises';
import { stagingFreeBytes } from '@/lib/spine/free-space';
import { join } from 'node:path';
import {
  POSTGRES_MOVE_SCHEMA,
  POSTGRES_ROOT,
  postgresMoveDir,
  postgresMoveRecordPath,
  postgresOldDataPath,
  readPostgresDataMajor,
  readPostgresMoveRecord,
  type PostgresMoveRecord,
  type PostgresMoveSide,
  type PostgresMoveStage,
} from './postgres-major';
import { NEWEST_POSTGRES, postgresPinOfMajor, type PostgresPin } from './system-images';
import {
  contentScript,
  firstError,
  moveDifferences,
  moveIdentifier,
  moveLines,
  parseContent,
  type DatabaseMoveState,
} from '@/lib/market/update-database-move';
import { writeJsonAtomically } from '@/lib/bridges/atomic-json-store';

export const POSTGRES_CONTAINER = 'youeye-postgres';
/** The bootstrap superuser of the system database (POSTGRES_USER), which initdb makes on the new major. */
export const POSTGRES_ADMIN = 'youeye';
/** Where the request's folder (dumps) is mounted in `youeye-postgres` while the database moves. */
export const POSTGRES_MOVE_MOUNT = '/var/lib/youeye-pg-move';
export const POSTGRES_MOVE_DEVICE = 'youeye-pg-move';
/** PGDATA inside the container (postgresManifest). */
export const POSTGRES_PGDATA = '/var/lib/postgresql/data';
/** Room for the move beside the dumps and the new files: 2 × the databases + this. */
export const POSTGRES_MOVE_SPARE_BYTES = 512 * 1024 * 1024;
/**
 * Time. Spine's step waits 110 minutes for the move, inside the 2 hours its action process may run
 * (core_postgres_move.go). So the move undoes itself when it is not done 100 minutes after it began (the update then
 * goes on on the old major), and a database it expects to need more than 80 minutes for is not moved at all: a fixed
 * 5 minutes plus 4 MB/s over the databases' size for dumping, loading, analyzing and counting. That keeps a large
 * database from rolling every System update back.
 */
export const POSTGRES_MOVE_DEADLINE_MS = 100 * 60_000;
export const POSTGRES_MOVE_BUDGET_MS = 80 * 60_000;
export function postgresMoveEstimateMs(bytes: number): number {
  return 5 * 60_000 + Math.ceil(bytes / (4 * 1024 * 1024)) * 1000;
}

type Device = Record<string, string>;
export interface PostgresInstance {
  config: Record<string, string>;
  devices: Record<string, Device>;
  [key: string]: unknown;
}
export interface LocalImageRef { fingerprint: string; reference: string }

/** Everything the move touches, so tests can run it against a fake Incus and a temporary folder. */
export interface PostgresMoveDeps {
  root: string;
  now: () => Date;
  exec: (container: string, script: string, timeoutMs: number) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
  getInstance: (name: string) => Promise<PostgresInstance>;
  putInstance: (name: string, body: PostgresInstance) => Promise<void>;
  state: (name: string) => Promise<string>;
  stop: (name: string) => Promise<void>;
  start: (name: string) => Promise<void>;
  rebuild: (name: string, image: LocalImageRef) => Promise<void>;
  /** The image in the store, downloaded if needed (fetchImage). */
  fetch: (image: string) => Promise<LocalImageRef>;
  /** The image's own environment (its PATH names its major's binaries). */
  imageEnv: (image: string) => Promise<Record<string, string>>;
  /** Image volume devices (PostgreSQL 18 declares VOLUME /var/lib/postgresql) and regular network files. */
  prepareRebuilt: (name: string, image: string) => Promise<void>;
  record: (pin: PostgresPin) => Promise<void>;
  /** Free bytes on the dataset that holds `root`. */
  freeBytes: (path: string) => Promise<number>;
  /** Close this process's connections and answer database work with "moving" (and the end of it). */
  pause: (requestId: string) => Promise<void>;
  resume: () => Promise<void>;
  /** YouEye ID's pg_hba lines on the new engine (initdb wrote a pg_hba.conf of its own); its logins came with the roles. */
  identityAccess: () => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
}

const q = (database = 'postgres') => `psql -X -q -At -v ON_ERROR_STOP=1 -U ${POSTGRES_ADMIN} -d ${moveDatabase(database)}`;
/** A database name the scripts can quote with "…" (pg_database names on the shared server are app ids). */
function moveDatabase(name: string): string {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,62}$/.test(name)) throw new Error(`The database "${name.slice(0, 64)}" has a name the move can't handle`);
  return name;
}

/** The old engine: version, databases (every one but the templates), their total size, the clients still connected. */
export function inspectSystemScript(): string {
  return `set -e
printf 'version|%s\\n' "$(${q()} -c 'SHOW server_version')"
printf 'bytes|%s\\n' "$(${q()} -c 'SELECT COALESCE(sum(pg_catalog.pg_database_size(datname)), 0) FROM pg_catalog.pg_database')"
${q()} -c "SELECT 'database|' || datname FROM pg_catalog.pg_database WHERE datallowconn AND NOT datistemplate ORDER BY 1"
${q()} -c "SELECT 'client|' || COALESCE(NULLIF(application_name, ''), usename::text, '?') || '@' || COALESCE(datname::text, '?')
  FROM pg_catalog.pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_catalog.pg_backend_pid()"
`;
}

/** Ends the Control Panel's own connections (both of its processes name themselves youeye-platform). */
export function closePlatformConnectionsScript(): string {
  return `${q()} -c "SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity
  WHERE application_name = 'youeye-platform' AND pid <> pg_catalog.pg_backend_pid()" > /dev/null`;
}

export function parseSystemInspection(stdout: string) {
  const lines = moveLines(stdout);
  const value = (kind: string) => {
    const found = lines.filter(([k]) => k === kind).map(([, v]) => v);
    if (found.length !== 1 || !found[0]) throw new Error(`The database did not report its ${kind}`);
    return found[0];
  };
  const bytes = value('bytes');
  if (!/^\d{1,15}$/.test(bytes)) throw new Error('The database reported an invalid size');
  return {
    version: value('version').split(/\s/)[0],
    bytes: Number(bytes),
    databases: lines.filter(([k]) => k === 'database').map(([, v]) => moveDatabase(v)),
    clients: lines.filter(([k]) => k === 'client').map(([, v]) => v),
  };
}

/** The dump file of the n-th database (names stay out of file names). */
const dumpFile = (index: number) => `db-${index}.dump`;

/**
 * `pg_dumpall --globals-only` (roles, their passwords and memberships) and one `pg_dump --format=custom` per database
 * into the request's folder, then each file's size and sha256.
 */
export function systemDumpScript(databases: string[]): string {
  const lines = databases.map((database, index) => `pg_dump -U ${POSTGRES_ADMIN} --no-password --format=custom `
    + `-f ${dumpFile(index)}.partial -d "${moveDatabase(database)}"\nmv ${dumpFile(index)}.partial ${dumpFile(index)}`);
  return `set -e
cd ${POSTGRES_MOVE_MOUNT}
rm -f globals.sql globals.sql.partial db-*.dump db-*.dump.partial
pg_dumpall -U ${POSTGRES_ADMIN} --no-password --globals-only -f globals.sql.partial
mv globals.sql.partial globals.sql
${lines.join('\n')}
sync
for f in globals.sql ${databases.map((_, index) => dumpFile(index)).join(' ')}; do
  printf 'file|%s|%s|%s\\n' "$f" "$(wc -c < "$f")" "$(sha256sum "$f" | cut -d' ' -f1)"
done
`;
}

export interface SystemDumpFile { name: string; bytes: number; sha256: string }
export function parseSystemDump(stdout: string, databases: string[]): SystemDumpFile[] {
  const files = moveLines(stdout).filter(([k]) => k === 'file').map(([, v]) => {
    const [name, bytes, sha256] = v.split('|');
    if (!/^\d{1,15}$/.test(bytes ?? '') || !/^[a-f0-9]{64}$/.test(sha256 ?? '')) throw new Error(`The dump ${name} has no valid size or sha256`);
    return { name, bytes: Number(bytes), sha256 };
  });
  const wanted = ['globals.sql', ...databases.map((_, index) => dumpFile(index))];
  if (files.length !== wanted.length || files.some((file, i) => file.name !== wanted[i] || file.bytes === 0)) {
    throw new Error('The dump is incomplete');
  }
  return files;
}

/** The new engine, initialised: its version, where its files are, the databases initdb made. */
export function systemInitializedScript(): string {
  return `set -e
printf 'directory|%s\\n' "$(${q()} -c 'SHOW data_directory')"
printf 'version|%s\\n' "$(${q()} -c 'SHOW server_version')"
${q()} -c "SELECT 'database|' || datname FROM pg_catalog.pg_database WHERE NOT datistemplate ORDER BY 1"
${q()} -c "SELECT 'available|' || name FROM pg_catalog.pg_available_extensions ORDER BY 1"
`;
}

export function parseSystemInitialized(stdout: string) {
  const lines = moveLines(stdout);
  const one = (kind: string) => lines.find(([k]) => k === kind)?.[1] ?? '';
  return {
    directory: one('directory').replace(/\/+$/, ''),
    version: one('version').split(/\s/)[0],
    databases: lines.filter(([k]) => k === 'database').map(([, v]) => moveDatabase(v)),
    available: lines.filter(([k]) => k === 'available').map(([, v]) => v).sort(),
  };
}

/**
 * Load the dumps into the fresh engine: every file's sha256 first; the globals without `CREATE ROLE youeye` (initdb
 * made it; its ALTER ROLE still applies); the empty databases initdb made dropped (from template1); then each database
 * with `pg_restore --create --exit-on-error`.
 */
export function systemRestoreScript(files: SystemDumpFile[], fresh: string[]): string {
  const role = moveIdentifier(POSTGRES_ADMIN, 'administrator');
  const checks = files.map(f => `[ "$(sha256sum ${f.name} | cut -d' ' -f1)" = ${f.sha256} ] || { echo 'the dump ${f.name} changed' >&2; exit 11; }`);
  const drops = fresh.map(name => `psql -X -q -U ${role} -d template1 -v ON_ERROR_STOP=1 -c 'DROP DATABASE "${moveDatabase(name)}" WITH (FORCE)' `
    + `>> restore.log 2>&1 || { tail -n 3 restore.log >&2; exit 13; }`);
  const restores = files.filter(f => f.name !== 'globals.sql').map(f => `pg_restore -U ${role} --no-password --create `
    + `--exit-on-error -d template1 ${f.name} >> restore.log 2>&1 || { grep -m 3 -E 'error|ERROR|FATAL' restore.log >&2 || tail -n 3 restore.log >&2; exit 14; }`);
  return `cd ${POSTGRES_MOVE_MOUNT} || exit 10
${checks.join('\n')}
: > restore.log
{ grep -v -x -e 'CREATE ROLE ${role};' -e 'CREATE ROLE "${role}";' globals.sql; echo $? > filter.status; } \\
  | psql -X -q -U ${role} -d template1 -v ON_ERROR_STOP=1 -f - >> restore.log 2>&1
status=$?
[ "$(cat filter.status)" = 0 ] || { echo 'the roles could not be read' >&2; exit 12; }
[ "$status" = 0 ] || { grep -m 3 -E '^(psql:.*)?(ERROR|FATAL)' restore.log >&2 || tail -n 3 restore.log >&2; exit 13; }
${drops.join('\n')}
${restores.join('\n')}
`;
}

export function systemAnalyzeScript(): string {
  return `vacuumdb -q -U ${POSTGRES_ADMIN} --all --analyze-in-stages`;
}

/** The new engine answers on TCP (the entrypoint's initdb server listens on the socket only). */
export function systemReadyScript(): string {
  return `pg_isready -q -h 127.0.0.1 -p 5432 -U ${POSTGRES_ADMIN}`;
}

const majorOfVersion = (version: string) => Number(/^(\d+)/.exec(version)?.[1] ?? NaN);

/** "1.2 GB", "340 MB". */
export function sizeText(bytes: number): string {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(Math.ceil(bytes / 1e6), 0)} MB`;
}

/** The instance's own config and devices without Incus's volatile keys or the move's mount: what the undo puts back. */
export function savedInstance(instance: PostgresInstance): NonNullable<PostgresMoveRecord['instance']> {
  const config = Object.fromEntries(Object.entries(instance.config ?? {}).filter(([key]) => !key.startsWith('volatile.')));
  const devices = { ...(instance.devices ?? {}) };
  delete devices[POSTGRES_MOVE_DEVICE];
  return { config, devices };
}

/** The recorded config and devices on the current instance, its volatile keys kept. */
export function restoredInstance(current: PostgresInstance, saved: NonNullable<PostgresMoveRecord['instance']>): PostgresInstance {
  const volatile = Object.fromEntries(Object.entries(current.config ?? {}).filter(([key]) => key.startsWith('volatile.')));
  const body: PostgresInstance = { ...current, config: { ...saved.config, ...volatile }, devices: { ...saved.devices } };
  delete body.expanded_devices;
  delete body.expanded_config;
  return body;
}

class Kept extends Error {}

export class PostgresSystemMove {
  /** When the running move undoes itself (ms since the epoch); null outside a move and during its undo. */
  private deadline: number | null = null;

  constructor(private readonly deps: PostgresMoveDeps) {}

  private get root() { return this.deps.root; }
  private path(requestId: string) { return postgresMoveRecordPath(requestId, join(this.root, 'upgrade')); }
  private dir(requestId: string) { return postgresMoveDir(requestId, join(this.root, 'upgrade')); }
  private data() { return join(this.root, 'data'); }

  async read(requestId: string): Promise<PostgresMoveRecord | null> {
    return readPostgresMoveRecord(this.path(requestId));
  }

  private async save(record: PostgresMoveRecord): Promise<void> {
    record.updated_at = this.deps.now().toISOString();
    await writeJsonAtomically(this.path(record.request_id), record);
  }

  private async stage(record: PostgresMoveRecord, stage: PostgresMoveStage): Promise<void> {
    record.stage = stage;
    await this.save(record);
  }

  /** Write the first record (state started). A record that exists already is returned as it is: never a second run. */
  async begin(requestId: string): Promise<{ record: PostgresMoveRecord; fresh: boolean }> {
    const existing = await this.read(requestId);
    if (existing) return { record: existing, fresh: false };
    const now = this.deps.now().toISOString();
    const record: PostgresMoveRecord = { schema: POSTGRES_MOVE_SCHEMA, request_id: requestId, state: 'started', stage: 'checking',
      started_at: now, updated_at: now };
    await this.save(record);
    return { record, fresh: true };
  }

  /** The time an exec may take: its own bound, cut to what is left before the move's deadline. */
  private bounded(timeoutMs: number): number {
    if (this.deadline === null) return timeoutMs;
    const left = this.deadline - this.deps.now().getTime();
    if (left <= 0) {
      throw new Error(`the move was not done ${Math.round(POSTGRES_MOVE_DEADLINE_MS / 60_000)} minutes after it began`);
    }
    return Math.min(timeoutMs, left);
  }

  private async exec(script: string, timeoutMs: number, what: string): Promise<string> {
    const result = await this.deps.exec(POSTGRES_CONTAINER, script, this.bounded(timeoutMs));
    if (result.exitCode !== 0) {
      const detail = firstError(result.stderr);
      throw new Error(`${what} failed (exit ${result.exitCode})${detail ? `: ${detail}` : ''}`);
    }
    return result.stdout;
  }

  private async content(databases: string[]): Promise<Pick<DatabaseMoveState, 'databases' | 'extensions' | 'rows'>> {
    const extensions: Record<string, string[]> = {};
    const rows: Record<string, number> = {};
    for (const database of databases) {
      const parsed = parseContent(await this.exec(contentScript(POSTGRES_ADMIN, database), 6 * 3600_000,
        `Counting the rows of ${database}`), database);
      extensions[database] = parsed.extensions;
      Object.assign(rows, parsed.rows);
    }
    return { databases, extensions, rows };
  }

  /** `data-<major>` folders beside `data`: what earlier moves kept. */
  private async oldDataFolders(): Promise<string[]> {
    const names = await readdir(this.root).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [] as string[];
      throw error;
    });
    return names.filter(name => /^data-\d+$/.test(name)).sort();
  }

  private async waitReady(timeoutMs = 15 * 60_000): Promise<void> {
    const deadline = this.deps.now().getTime() + this.bounded(timeoutMs);
    for (;;) {
      try {
        if ((await this.deps.exec(POSTGRES_CONTAINER, systemReadyScript(), 10_000)).exitCode === 0) return;
      } catch { /* exec may fail right after the start */ }
      if (this.deps.now().getTime() > deadline) throw new Error('PostgreSQL did not accept connections after its start');
      await this.deps.sleep(2_000);
    }
  }

  private async exists(path: string): Promise<boolean> {
    try { await lstat(path); return true; } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  private async attachMount(requestId: string): Promise<void> {
    const instance = await this.deps.getInstance(POSTGRES_CONTAINER);
    // The host path of the request's folder: the Control Panel sees Data at the same path as the host.
    const device = { type: 'disk', source: this.dir(requestId), path: POSTGRES_MOVE_MOUNT, shift: 'true' };
    if (JSON.stringify(instance.devices[POSTGRES_MOVE_DEVICE]) === JSON.stringify(device)) return;
    await this.deps.putInstance(POSTGRES_CONTAINER, { ...instance, devices: { ...instance.devices, [POSTGRES_MOVE_DEVICE]: device } });
  }

  private async detachMount(): Promise<void> {
    const instance = await this.deps.getInstance(POSTGRES_CONTAINER);
    if (!instance.devices[POSTGRES_MOVE_DEVICE]) return;
    const devices = { ...instance.devices };
    delete devices[POSTGRES_MOVE_DEVICE];
    await this.deps.putInstance(POSTGRES_CONTAINER, { ...instance, devices });
  }

  /**
   * Run the move for a record `begin` wrote. Ends with the record moved, kept or failed (never throws for the move's
   * own failures); database work in this process is paused from the client check to the end.
   */
  async run(requestId: string): Promise<PostgresMoveRecord> {
    const record = await this.read(requestId);
    if (!record) throw new Error('This move has no record: begin writes it first');
    if (record.state !== 'started' || record.stage !== 'checking' || record.from) {
      throw new Error('This move was started before; its record says how it ended');
    }
    const startedAt = this.deps.now().getTime();
    this.deadline = startedAt + POSTGRES_MOVE_DEADLINE_MS;
    let paused = false;
    let fromMajor: number | null = null;
    try {
      fromMajor = await readPostgresDataMajor(this.data());
      const keep = (reason: string) => { throw new Kept(reason); };
      if (fromMajor === null) keep('there are no PostgreSQL files to move');
      const major = fromMajor as number;
      if (major >= NEWEST_POSTGRES.major) keep(`already PostgreSQL ${major}`);
      const fromPin = postgresPinOfMajor(major);
      if (!fromPin) keep(`this System has no image for PostgreSQL ${major}`);
      // Any old files, not only this major's: after a way back by hand `data-<newer>` is there, and moving again
      // would leave it on Data for good while the cleanup of the earlier record removed the new move's way back.
      const earlier = await this.oldDataFolders();
      if (earlier.length) keep(`the files of an earlier move (${earlier.join(', ')}) are still on the disk`);
      // Both images in the store before anything stops: the undo must never need the network.
      let fromLocal: LocalImageRef;
      let toLocal: LocalImageRef;
      let imageEnv: Record<string, string>;
      try {
        fromLocal = await this.deps.fetch(fromPin!.image);
        toLocal = await this.deps.fetch(NEWEST_POSTGRES.image);
        imageEnv = await this.deps.imageEnv(NEWEST_POSTGRES.image);
      } catch (error) {
        return await this.keep(record, major, `the PostgreSQL images could not be downloaded: ${(error as Error).message}`, false);
      }
      if (await this.deps.state(POSTGRES_CONTAINER) !== 'Running') keep('PostgreSQL is not running');

      // Nobody else may write: the Control Panel's own connections end, and no other client may remain.
      await this.deps.pause(requestId);
      paused = true;
      await this.exec(closePlatformConnectionsScript(), 60_000, 'Closing the Control Panel\'s connections');
      await this.deps.sleep(1_000);
      const before = parseSystemInspection(await this.exec(inspectSystemScript(), 120_000, 'Reading the database'));
      if (majorOfVersion(before.version) !== major) keep(`PostgreSQL runs ${before.version}, not ${major}`);
      if (before.clients.length) {
        keep(`a program still uses the database (${[...new Set(before.clients)].slice(0, 3).join(', ')})`);
      }
      const free = await this.deps.freeBytes(this.root);
      const need = 2 * before.bytes + POSTGRES_MOVE_SPARE_BYTES;
      if (free < need) keep(`it needs ${sizeText(need)} free on the data disk and ${sizeText(free)} is free`);
      if (postgresMoveEstimateMs(before.bytes) > POSTGRES_MOVE_BUDGET_MS) {
        keep(`the database (${sizeText(before.bytes)}) is too large to move within a System update`);
      }

      const instance = await this.deps.getInstance(POSTGRES_CONTAINER);
      record.from = { major, version: before.version, image: fromPin!.image, fingerprint: fromLocal.fingerprint };
      record.to = { major: NEWEST_POSTGRES.major, version: NEWEST_POSTGRES.version, image: NEWEST_POSTGRES.image,
        fingerprint: toLocal.fingerprint };
      record.instance = savedInstance(instance);
      record.database_bytes = before.bytes;
      this.deps.log(`moving PostgreSQL ${before.version} → ${NEWEST_POSTGRES.version}: ${before.databases.length} databases, `
        + `${sizeText(before.bytes)}`);

      // From here on a failure is undone.
      await this.stage(record, 'dumping');
      await this.attachMount(requestId);
      const content = await this.content(before.databases);
      const files = parseSystemDump(await this.exec(systemDumpScript(before.databases), 6 * 3600_000, 'Saving the database'),
        before.databases);
      record.dump_bytes = files.reduce((sum, file) => sum + file.bytes, 0);

      await this.stage(record, 'stopping');
      await this.deps.stop(POSTGRES_CONTAINER);

      await this.stage(record, 'renaming');
      await rename(this.data(), postgresOldDataPath(major, this.root));
      await mkdir(this.data(), { mode: 0o700 });

      await this.stage(record, 'rebuilding');
      await this.deps.rebuild(POSTGRES_CONTAINER, toLocal);
      await this.deps.prepareRebuilt(POSTGRES_CONTAINER, NEWEST_POSTGRES.image);
      // A rebuild keeps the old image's environment (its PATH names 17's binaries): the new image's own variables,
      // with YouEye's (POSTGRES_*, PGDATA) kept as postgresManifest sets them.
      const rebuilt = await this.deps.getInstance(POSTGRES_CONTAINER);
      const own = new Set(['POSTGRES_USER', 'POSTGRES_DB', 'POSTGRES_PASSWORD', 'PGDATA']);
      const config = { ...rebuilt.config };
      for (const [key, value] of Object.entries(imageEnv)) if (!own.has(key)) config[`environment.${key}`] = value;
      if (JSON.stringify(config) !== JSON.stringify(rebuilt.config)) {
        await this.deps.putInstance(POSTGRES_CONTAINER, { ...rebuilt, config });
      }

      await this.stage(record, 'starting');
      await this.deps.start(POSTGRES_CONTAINER);
      await this.waitReady();
      const fresh = parseSystemInitialized(await this.exec(systemInitializedScript(), 120_000, 'Reading the new PostgreSQL'));
      if (majorOfVersion(fresh.version) !== NEWEST_POSTGRES.major) {
        throw new Error(`The new engine runs PostgreSQL ${fresh.version}, not ${NEWEST_POSTGRES.major}`);
      }
      if (fresh.directory !== POSTGRES_PGDATA) throw new Error(`PostgreSQL ${NEWEST_POSTGRES.major} keeps its files in ${fresh.directory}`);
      const missing = [...new Set(Object.values(content.extensions ?? {}).flat())]
        .filter(name => name !== 'plpgsql' && !fresh.available.includes(name)).sort();
      if (missing.length) {
        throw new Error(`the database uses ${missing.join(', ')}, which PostgreSQL ${NEWEST_POSTGRES.major} does not offer`);
      }
      record.to.version = fresh.version;

      await this.stage(record, 'restoring');
      await this.exec(systemRestoreScript(files, fresh.databases), 6 * 3600_000,
        `Loading the database into PostgreSQL ${NEWEST_POSTGRES.major}`);
      if (before.databases.includes('youeye_id')) await this.deps.identityAccess(); // lib/identity/database.ts IDENTITY_DATABASE

      await this.stage(record, 'verifying');
      await this.exec(systemAnalyzeScript(), 6 * 3600_000, 'Analyzing the moved database');
      const after = parseSystemInspection(await this.exec(inspectSystemScript(), 120_000, 'Reading the moved database'));
      const differences = moveDifferences({ schema: 'youeye.app-database-move.v1', ...content },
        await this.content(after.databases));
      if (differences.length) {
        throw new Error(`the moved database differs from the old one: ${differences.slice(0, 3).join('; ')}`
          + `${differences.length > 3 ? ` (and ${differences.length - 3} more)` : ''}`);
      }

      await this.stage(record, 'recording');
      await this.detachMount();
      await this.deps.record(NEWEST_POSTGRES);
      const tables = Object.keys(content.rows ?? {}).length;
      const seconds = Math.round((this.deps.now().getTime() - startedAt) / 1000);
      record.state = 'moved';
      record.stage = 'done';
      record.finished_at = this.deps.now().toISOString();
      record.evidence = `moved ${record.from.version} → ${record.to.version}: ${before.databases.length} databases, `
        + `${tables} tables, rows match (${sizeText(before.bytes)} in ${seconds} s)`;
      await this.save(record);
      this.deps.log(record.evidence);
      return record;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (error instanceof Kept || !record.from) {
        return await this.keep(record, fromMajor, reason, false);
      }
      this.deps.log(`the move failed at ${record.stage}: ${reason}; putting PostgreSQL ${record.from.major} back`);
      this.deadline = null;
      try {
        await this.undo(record);
      } catch (undoError) {
        const why = undoError instanceof Error ? undoError.message : String(undoError);
        record.state = 'failed';
        record.reason = `${reason}; putting PostgreSQL ${record.from.major} back failed too: ${why}`;
        record.evidence = `PostgreSQL move failed at ${record.stage}: ${record.reason}`;
        record.finished_at = this.deps.now().toISOString();
        await this.save(record);
        this.deps.log(record.evidence);
        return record;
      }
      return await this.keep(record, record.from.major, reason, true);
    } finally {
      this.deadline = null;
      if (paused) await this.deps.resume().catch(() => undefined);
    }
  }

  private async keep(record: PostgresMoveRecord, major: number | null, reason: string, undone: boolean): Promise<PostgresMoveRecord> {
    record.state = 'kept';
    record.stage = 'done';
    record.reason = reason;
    record.finished_at = this.deps.now().toISOString();
    record.evidence = major === null ? `kept PostgreSQL: ${reason}`
      : `kept PostgreSQL ${major}: ${reason}${undone ? `; PostgreSQL ${major} and its files were put back` : ''}`;
    await this.save(record);
    this.deps.log(record.evidence);
    return record;
  }

  /**
   * Put the old files and image back (Spine's `recovery-postgres` does the same): stop, the new `data` deleted and
   * `data-<old>` renamed back, a rebuild on the old image's fingerprint, the saved config and devices, a start, and the
   * old major checked. Each part looks first, so it can run again after an interruption.
   */
  async undo(record: PostgresMoveRecord): Promise<void> {
    const from = record.from as PostgresMoveSide;
    if (!from || !record.instance) throw new Error('The move record has nothing to put back');
    await this.stage(record, 'undoing');
    await this.deps.stop(POSTGRES_CONTAINER);
    const old = postgresOldDataPath(from.major, this.root);
    if (await this.exists(old)) {
      await rm(this.data(), { recursive: true, force: true });
      await rename(old, this.data());
    }
    const current = await this.deps.getInstance(POSTGRES_CONTAINER);
    if (current.config['volatile.base_image'] !== from.fingerprint) {
      await this.deps.rebuild(POSTGRES_CONTAINER, { fingerprint: from.fingerprint, reference: from.image });
    }
    await this.deps.putInstance(POSTGRES_CONTAINER, restoredInstance(await this.deps.getInstance(POSTGRES_CONTAINER), record.instance));
    await this.deps.start(POSTGRES_CONTAINER);
    await this.waitReady(5 * 60_000);
    const major = await readPostgresDataMajor(this.data());
    if (major !== from.major) throw new Error(`the files are PostgreSQL ${major}, not ${from.major}`);
    const pin = postgresPinOfMajor(from.major);
    if (pin) await this.deps.record(pin);
  }
}

/** The real box: Incus over its socket, Data at /var/lib/youeye. */
export async function defaultPostgresMoveDeps(): Promise<PostgresMoveDeps> {
  const { incusRequest, execShell } = await import('@/lib/incus/server');
  const snapshot = await import('@/lib/incus/snapshot');
  const { waitForIncusOperation } = await import('@/lib/incus/operations');
  const { readOCIImageConfig } = await import('@/lib/market/update-oci');
  const { applyImageVolumeDevices } = await import('@/lib/incus/oci-image-volumes');
  const { replaceSymlinkedNetworkFiles } = await import('./oci-network-files');
  const { recordSystemContainerImage } = await import('./system-images');
  const { pausePlatformDatabase, resumePlatformDatabase } = await import('@/lib/postgres/platform');
  const read = async (name: string): Promise<PostgresInstance> => {
    const response = await incusRequest<PostgresInstance>('GET', `/1.0/instances/${name}`, undefined, { timeout: 30_000 });
    if (response.type === 'error' || response.error || !response.metadata) throw new Error(`${name} could not be read: ${response.error}`);
    return response.metadata;
  };
  const put = async (name: string, body: PostgresInstance) => {
    const clean = { ...body };
    delete clean.expanded_devices;
    delete clean.expanded_config;
    const response = await incusRequest<Record<string, unknown>>('PUT', `/1.0/instances/${name}`, clean, { timeout: 120_000 });
    if (response.type === 'error' || response.error) throw new Error(`${name} could not be changed: ${response.error}`);
    await waitForIncusOperation(response, 120, `Changing ${name}`);
  };
  return {
    root: POSTGRES_ROOT,
    now: () => new Date(),
    exec: async (container, script, timeout) => {
      const result = await execShell(container, script, { timeout });
      return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
    },
    getInstance: read,
    putInstance: put,
    state: snapshot.containerState,
    stop: name => snapshot.stopContainerOrForce(name, { timeoutSec: snapshot.stopTimeoutSec('database') }),
    start: async name => { await snapshot.startContainer(name); await snapshot.waitForRunning(name, 60); await snapshot.waitForContainerExec(name); },
    rebuild: (name, image) => snapshot.rebuildContainer(name, image),
    fetch: async image => (await snapshot.findLocalImage(image)) ?? await snapshot.fetchImage(image),
    imageEnv: async image => (await readOCIImageConfig(image)).env,
    prepareRebuilt: async (name, image) => {
      await replaceSymlinkedNetworkFiles(name);
      await applyImageVolumeDevices(name, image);
    },
    record: pin => recordSystemContainerImage('postgresql', pin),
    // The copy may not use the system reserve kept for the running box.
    freeBytes: path => stagingFreeBytes(path),
    pause: pausePlatformDatabase,
    resume: resumePlatformDatabase,
    identityAccess: async () => (await import('@/lib/postgres/identity-database')).ensureIdentityHba(),
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    log: line => console.log(`[postgres-move] ${line}`),
  };
}

/** What Spine reads: the record's state and words, and whether this process still runs the move. */
export interface PostgresMoveReceipt {
  managed: true;
  request_id: string;
  /** `absent`: no record for this request. */
  state: PostgresMoveRecord['state'] | 'absent';
  stage?: PostgresMoveStage;
  evidence?: string;
  reason?: string;
  /** A `started` record without its process (the Control Panel restarted): the move's outcome is unknown. */
  running: boolean;
}

const runningKey = Symbol.for('youeye.postgres-system-move');
const running: Map<string, Promise<unknown>> = ((globalThis as Record<symbol, unknown>)[runningKey] ??= new Map()) as Map<string, Promise<unknown>>;

export function postgresMoveReceipt(requestId: string, record: PostgresMoveRecord | null): PostgresMoveReceipt {
  if (!record) return { managed: true, request_id: requestId, state: 'absent', running: false };
  return { managed: true, request_id: requestId, state: record.state, stage: record.stage, evidence: record.evidence,
    reason: record.reason, running: running.has(requestId) };
}

/** Spine's journal has `move-postgres` started for exactly this request (the only time the move may begin). */
export async function spineStartedMove(requestId: string): Promise<boolean> {
  const { spineClient } = await import('@/lib/spine/client');
  const status = await spineClient.getCoreUpdateStatus();
  const transaction = status.transaction;
  return !!transaction && transaction.request_id === requestId && transaction.phase === 'applying'
    && transaction.steps.some(step => step.name === 'move-postgres' && step.state === 'started');
}

export async function readPostgresMoveReceipt(requestId: string, deps?: PostgresMoveDeps): Promise<PostgresMoveReceipt> {
  const move = new PostgresSystemMove(deps ?? await defaultPostgresMoveDeps());
  return postgresMoveReceipt(requestId, await move.read(requestId));
}

/**
 * Begin the move once for this request and run it in the background; a second call returns the same receipt. Refused
 * unless Spine's step for this request is started (`allowed`).
 */
export async function startPostgresSystemMove(requestId: string, options: { deps?: PostgresMoveDeps; allowed?: (id: string) => Promise<boolean> } = {}):
  Promise<PostgresMoveReceipt> {
  const move = new PostgresSystemMove(options.deps ?? await defaultPostgresMoveDeps());
  const existing = await move.read(requestId);
  if (existing) return postgresMoveReceipt(requestId, existing);
  if (!await (options.allowed ?? spineStartedMove)(requestId)) {
    throw new Error('The database moves only inside a System update whose move-postgres step has started');
  }
  const { record, fresh } = await move.begin(requestId);
  if (fresh && !running.has(requestId)) {
    const run = move.run(requestId)
      .catch(error => console.error('[postgres-move] the move stopped:', error))
      .finally(() => running.delete(requestId));
    running.set(requestId, run);
  }
  return postgresMoveReceipt(requestId, record);
}

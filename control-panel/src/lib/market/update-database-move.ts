/**
 * Moving an app's own PostgreSQL to the engine image a new version declares (`database.engine_upgrade: dump-restore`),
 * inside the app update, after its restore point: the scripts that run in the database container and the checks of
 * what they print. The provider (update-provider.ts) runs the stages; each is one step of the update's journal, and
 * any failure rolls the update back to its runtime copy and volume snapshots (the old image and the old files).
 *
 * Nothing here talks to Incus. Scripts run with the image's PATH (`execShell`), as root, and connect over the local
 * socket as the engine's bootstrap superuser (`POSTGRES_USER`), which the official images trust locally.
 */

import { AppUpdatePreflightError, type UpdateInventoryObservations } from './update-inventory';

export const DATABASE_MOVE_STAGES = ['inspect', 'dump', 'check', 'empty', 'initialize', 'restore', 'verify'] as const;
export type DatabaseMoveStage = (typeof DATABASE_MOVE_STAGES)[number];

/** What the update's progress says while a stage runs. */
export const DATABASE_MOVE_STAGE_LABELS: Record<DatabaseMoveStage, string> = {
  inspect: 'checking the database',
  dump: 'saving the database',
  check: 'checking the new database engine',
  empty: 'emptying the old database files',
  initialize: 'starting the new database engine',
  restore: 'loading the database',
  verify: 'checking the moved database',
};

/** Where the update's own staging volume is mounted in the database container while the database moves. */
export const DATABASE_MOVE_STAGING_PATH = '/var/lib/youeye-db-move';
/** The disk device that mounts it (removed again before the app starts). */
export const DATABASE_MOVE_STAGING_DEVICE = 'youeye-db-move';
/** `user.youeye.kind` of the staging volume; `user.youeye.update_operation` names the update that owns it. */
export const DATABASE_MOVE_STAGING_KIND = 'app-update-staging';

const DUMP = `${DATABASE_MOVE_STAGING_PATH}/dump.sql`;
const MIB = 1024 * 1024;

/** What the move needs from the recovery plan; written at preflight, covered by the plan's digest. */
export interface DatabaseMovePlan {
  /** The database container (`app-<id>-<sidecar>`). */
  container: string;
  /** Its name in the manifest (the `database.sidecar`). */
  spec: string;
  /** The data volume mounted at `dataPath` (PGDATA), and its pool. */
  pool: string;
  volume: string;
  dataPath: string;
  /** The engine's bootstrap superuser (`POSTGRES_USER`), the same before and after. */
  adminUser: string;
  /** Pool space reserved at preflight for the dump and the new files (the snapshot keeps the old ones). */
  reservedBytes: number;
}

/** What the stages learn and keep (the update's encrypted workspace, `database-move`). */
export interface DatabaseMoveState {
  schema: 'youeye.app-database-move.v1';
  /** `server_version_num` of the old engine, and of the new one once it runs. */
  fromVersion?: number;
  toVersion?: number;
  /** The new image's major, from `postgres --version` before anything is emptied. */
  toMajor?: number;
  databases?: string[];
  /** Extension names per database (plpgsql included). */
  extensions?: Record<string, string[]>;
  /** Exact row counts per table, `<database>|<schema>.<table>`. */
  rows?: Record<string, number>;
  databaseBytes?: number;
  dump?: { sha256: string; bytes: number };
}

export function emptyDatabaseMoveState(): DatabaseMoveState {
  return { schema: 'youeye.app-database-move.v1' };
}

/** The update's staging volume for the dump (in the data volume's pool): the data volume's name with the update's id. */
export function databaseMoveStagingVolume(dataVolume: string, operationId: string): string {
  return `${dataVolume}-move-${operationId.replaceAll('-', '').slice(0, 12)}`.slice(-63).replace(/^-+/, '');
}

/**
 * Space the move needs in the data volume's pool: the dump (1.2 × what the data volume holds now, which is never less
 * than `pg_database_size` of its databases, + 64 MB) and the restored files (1 ×: the update's snapshot keeps the old
 * ones until the update is finished).
 */
export function databaseMoveReserveBytes(dataVolumeBytes: number): number {
  return Math.ceil(dataVolumeBytes * 1.2) + 64 * MIB + dataVolumeBytes;
}

/**
 * Preflight: the move's space joins its pool's checkpoint space, so the inventory refuses the update before anything
 * stops when the pool can't hold the snapshots, the dump and the new files together.
 */
export function reserveDatabaseMove(pools: UpdateInventoryObservations['pools'], move: Pick<DatabaseMovePlan, 'pool' | 'reservedBytes'>): void {
  const capacity = pools.find((p) => p.name === move.pool);
  if (!capacity) throw new AppUpdatePreflightError('unknown-recovery-capacity', 'The database volume\'s pool was not measured.');
  capacity.checkpointBytes += move.reservedBytes;
}

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;
/** A role or database name the scripts may name without quoting (and that pg_dumpall writes unquoted). */
export function moveIdentifier(value: string, what: string): string {
  if (!IDENTIFIER.test(value)) throw new Error(`The database's ${what} "${value.slice(0, 64)}" can't be moved automatically`);
  return value;
}
/** A database name the move can pass to `psql -d` and `DROP DATABASE "…"`. */
const DATABASE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,62}$/;
function databaseName(value: string): string {
  if (!DATABASE_NAME.test(value)) throw new Error(`The database "${value.slice(0, 64)}" has a name the move can't handle`);
  return value;
}
/** An absolute path without quotes, spaces or `..` (PGDATA). */
export function movePath(value: string): string {
  if (!/^\/[A-Za-z0-9_./-]*$/.test(value) || value.split('/').includes('..')) throw new Error(`Unsupported database path ${value}`);
  return value.replace(/\/+$/, '') || '/';
}

function psql(user: string, database = 'postgres'): string {
  return `psql -X -q -At -v ON_ERROR_STOP=1 -U ${moveIdentifier(user, 'administrator')} -d ${databaseName(database)}`;
}

/** The old engine, running: its version, that the user is a superuser, its databases and their total size. */
export function inspectScript(user: string): string {
  const q = psql(user);
  return `set -e
printf 'version|%s\\n' "$(${q} -c 'SHOW server_version_num')"
printf 'superuser|%s\\n' "$(${q} -c 'SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user')"
printf 'bytes|%s\\n' "$(${q} -c 'SELECT COALESCE(sum(pg_catalog.pg_database_size(datname)), 0) FROM pg_catalog.pg_database')"
${q} -c "SELECT 'database|' || datname FROM pg_catalog.pg_database WHERE datallowconn AND NOT datistemplate ORDER BY 1"
`;
}

/**
 * One database: its extensions and the exact row count of each ordinary table (`count(*)`), leaving out the tables
 * that belong to an extension (a newer extension version may keep other ones).
 */
export function contentScript(user: string, database: string): string {
  const q = psql(user, database);
  return `set -e
${q} -c "SELECT 'extension|' || extname FROM pg_catalog.pg_extension ORDER BY 1"
${q} -c "SELECT pg_catalog.format('SELECT %L || count(*) FROM %I.%I;', 'rows|' || n.nspname || '.' || c.relname || '|', n.nspname, c.relname)
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_toast%'
    AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
      WHERE d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.objid = c.oid AND d.deptype = 'e')
  ORDER BY 1" | ${q}
`;
}

/** `pg_dumpall` of the whole engine (roles, every database) into the staging volume, then its size and sha256. */
export function dumpScript(user: string): string {
  return `set -e
cd ${DATABASE_MOVE_STAGING_PATH}
rm -f dump.sql dump.sql.partial
pg_dumpall -U ${moveIdentifier(user, 'administrator')} --no-password -f dump.sql.partial
sync dump.sql.partial 2>/dev/null || sync
mv dump.sql.partial dump.sql
printf 'bytes|%s\\n' "$(wc -c < dump.sql)"
printf 'sha256|%s\\n' "$(sha256sum dump.sql | cut -d' ' -f1)"
`;
}

/**
 * The new image, started idle (its entrypoint replaced, nothing touches the data): its PostgreSQL version and the
 * extensions it carries (the `.control` files `pg_available_extensions` lists), before anything is emptied.
 */
export function imageScript(): string {
  return `set -e
v=$(postgres --version)
printf 'postgres|%s\\n' "$v"
m=$(printf '%s' "$v" | sed -n 's/.*PostgreSQL[^0-9]*\\([0-9][0-9]*\\).*/\\1/p')
s=$(pg_config --sharedir 2>/dev/null || true)
for d in "$s/extension" "/usr/share/postgresql/$m/extension" /usr/local/share/postgresql/extension /usr/share/postgresql/extension; do
  if [ -n "$m" ] && [ -d "$d" ] && ls "$d" | grep -q '[.]control$'; then
    ls "$d" | sed -n 's/^\\(.*\\)[.]control$/extension|\\1/p'
    exit 0
  fi
done
echo 'no extension directory' >&2
exit 3
`;
}

/** Empty PGDATA (the data volume's mount point stays): the new engine initialises it on its first start. */
export function emptyScript(dataPath: string): string {
  const path = movePath(dataPath);
  // Only ever the data volume's mount point (checked at preflight), never the container's root.
  if (path === '/') throw new Error(`Refusing to empty ${path}`);
  return `set -e
cd ${path}
find . -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
[ -z "$(ls -A .)" ]
`;
}

/**
 * The new engine accepts TCP connections on its own address: the official images' entrypoint initialises an empty
 * PGDATA with a temporary server that listens on the local socket only, so the socket alone would answer too early.
 */
export function readyScript(user: string): string {
  return `pg_isready -q -h 127.0.0.1 -p 5432 -U ${moveIdentifier(user, 'administrator')}`;
}

// Check the cluster before the image entrypoint can run initdb. Some
// images keep it in a versioned directory below the mounted PGDATA.
export function savedClustersScript(directory: string): string {
  const path = movePath(directory);
  if (path === '/') throw new Error('The database volume cannot be the root');
  return `set -e
for d in '${path}' '${path}'/* '${path}'/*/*; do
  if [ -s "$d/PG_VERSION" ] && [ -s "$d/global/pg_control" ]; then
    id=$(LC_ALL=C pg_controldata "$d" | sed -n 's/^Database system identifier: *//p')
    printf '%s|%s|%s\\n' "$d" "$(cat "$d/PG_VERSION")" "$id"
  fi
done`;
}

export function clusterIdentifierScript(user: string): string {
  return `${psql(user)} -c 'SELECT system_identifier FROM pg_catalog.pg_control_system()'`;
}

/** The new engine, initialised: where it keeps its files, its version, the extensions it offers, its databases. */
export function initializedScript(user: string): string {
  const q = psql(user);
  return `set -e
printf 'directory|%s\\n' "$(${q} -c 'SHOW data_directory')"
printf 'version|%s\\n' "$(${q} -c 'SHOW server_version_num')"
${q} -c "SELECT 'available|' || name FROM pg_catalog.pg_available_extensions ORDER BY 1"
${q} -c "SELECT 'database|' || datname FROM pg_catalog.pg_database WHERE NOT datistemplate AND datname <> 'postgres' ORDER BY 1"
`;
}

/** Drop a database the fresh engine created (`POSTGRES_DB`): the dump creates it again with its content. */
export function dropScript(user: string, database: string): string {
  return `${psql(user)} -c 'DROP DATABASE "${databaseName(database)}"'`;
}

/**
 * Load the dump: its sha256 first, then `psql` with ON_ERROR_STOP. The fresh engine already has its bootstrap
 * superuser, so the dump's `CREATE ROLE <it>;` line (and only that one) is left out; its `ALTER ROLE` still applies.
 */
export function restoreScript(user: string, dump: { sha256: string }): string {
  const role = moveIdentifier(user, 'administrator');
  if (!/^[a-f0-9]{64}$/.test(dump.sha256)) throw new Error('Database dump digest is invalid');
  return `cd ${DATABASE_MOVE_STAGING_PATH} || exit 10
[ "$(sha256sum dump.sql | cut -d' ' -f1)" = ${dump.sha256} ] || { echo 'the dump changed' >&2; exit 11; }
{ grep -v -x -e 'CREATE ROLE ${role};' -e 'CREATE ROLE "${role}";' dump.sql; echo $? > filter.status; } \\
  | psql -X -q -U ${role} -d postgres -v ON_ERROR_STOP=1 -f - > restore.log 2>&1
status=$?
[ "$(cat filter.status)" = 0 ] || { echo 'the dump could not be read' >&2; exit 12; }
[ "$status" = 0 ] || { grep -m 3 -E '^(psql:.*)?(ERROR|FATAL)' restore.log >&2 || tail -n 3 restore.log >&2; exit 13; }
`;
}

/** Fresh statistics for the planner (a restored database has none). */
export function analyzeScript(user: string): string {
  return `vacuumdb -q -U ${moveIdentifier(user, 'administrator')} --all --analyze-in-stages`;
}

/** `kind|value` lines; values keep any further `|`. */
export function moveLines(stdout: string): Array<[string, string]> {
  return stdout.split('\n').filter((line) => line.includes('|'))
    .map((line) => [line.slice(0, line.indexOf('|')), line.slice(line.indexOf('|') + 1).trim()]);
}
function one(lines: Array<[string, string]>, kind: string): string {
  const values = lines.filter(([k]) => k === kind).map(([, v]) => v);
  if (values.length !== 1 || !values[0]) throw new Error(`The database did not report its ${kind}`);
  return values[0];
}
function all(lines: Array<[string, string]>, kind: string): string[] {
  return lines.filter(([k]) => k === kind).map(([, v]) => v);
}
function integer(value: string, what: string): number {
  if (!/^\d{1,15}$/.test(value)) throw new Error(`The database reported an invalid ${what}`);
  return Number(value);
}

/** A path on the database volume mounted at `dataPath`: the mount point itself or a folder in it. */
export function onDatabaseVolume(directory: string, dataPath: string): boolean {
  const path = directory.replace(/\/+$/, '');
  return path === dataPath || (path.startsWith(`${dataPath}/`) && !path.split('/').includes('..'));
}

/** The PostgreSQL major of a `server_version_num` (140019 → 14, 180001 → 18). */
export function majorOf(serverVersion: number): number {
  return Math.floor(serverVersion / 10000);
}

export function parseInspection(stdout: string) {
  const lines = moveLines(stdout);
  const version = integer(one(lines, 'version'), 'version');
  if (version < 100000) throw new Error('PostgreSQL before 10 is not supported by the move');
  return {
    version,
    superuser: one(lines, 'superuser') === 't',
    bytes: integer(one(lines, 'bytes'), 'size'),
    databases: all(lines, 'database').map(databaseName),
  };
}

export function parseContent(stdout: string, database: string) {
  const lines = moveLines(stdout);
  const rows: Record<string, number> = {};
  for (const [, value] of lines.filter(([kind]) => kind === 'rows')) {
    const split = value.lastIndexOf('|');
    rows[`${database}|${value.slice(0, split)}`] = integer(value.slice(split + 1), 'row count');
  }
  return { extensions: all(lines, 'extension').sort(), rows };
}

export function parseDump(stdout: string) {
  const lines = moveLines(stdout);
  const sha256 = one(lines, 'sha256');
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error('The dump has no valid sha256');
  const bytes = integer(one(lines, 'bytes'), 'dump size');
  if (bytes === 0) throw new Error('The dump is empty');
  return { sha256, bytes };
}

/** `postgres (PostgreSQL) 18.1 (Debian 18.1-1.pgdg13+2)` → 18; the image's extensions. */
export function parseImage(stdout: string) {
  const lines = moveLines(stdout);
  const text = one(lines, 'postgres');
  const match = /PostgreSQL\)?\s+(\d+)(?:\.(\d+))?/.exec(text);
  if (!match) throw new Error(`The new image's PostgreSQL version is unreadable: ${text.slice(0, 80)}`);
  return { major: Number(match[1]), version: text, extensions: all(lines, 'extension').sort() };
}

export function parseInitialized(stdout: string) {
  const lines = moveLines(stdout);
  return {
    directory: movePath(one(lines, 'directory')),
    version: integer(one(lines, 'version'), 'version'),
    available: all(lines, 'available').sort(),
    databases: all(lines, 'database').map(databaseName),
  };
}

/** The extensions the databases use that `available` lacks (plpgsql is part of every engine). */
export function missingExtensions(used: Record<string, string[]>, available: string[]): string[] {
  const offered = new Set(available);
  return [...new Set(Object.values(used).flat())].filter((name) => name !== 'plpgsql' && !offered.has(name)).sort();
}

/**
 * What differs between the database before and after the move: a database, a table or an extension that is gone, or
 * a table whose row count changed. Empty when the move kept everything.
 */
export function moveDifferences(before: DatabaseMoveState, after: Pick<DatabaseMoveState, 'databases' | 'extensions' | 'rows'>): string[] {
  const differences: string[] = [];
  for (const database of before.databases ?? []) {
    if (!after.databases?.includes(database)) differences.push(`database ${database} is missing`);
  }
  for (const [database, names] of Object.entries(before.extensions ?? {})) {
    for (const name of names) {
      if (!after.extensions?.[database]?.includes(name)) differences.push(`extension ${name} is missing in ${database}`);
    }
  }
  for (const [table, count] of Object.entries(before.rows ?? {})) {
    const now = after.rows?.[table];
    if (now === undefined) differences.push(`table ${table.replace('|', ' ')} is missing`);
    else if (now !== count) differences.push(`table ${table.replace('|', ' ')} has ${now} rows, not ${count}`);
  }
  for (const table of Object.keys(after.rows ?? {})) {
    if (!Object.hasOwn(before.rows ?? {}, table)) differences.push(`table ${table.replace('|', ' ')} is new`);
  }
  return differences;
}

/** The first error line of a script's stderr, for the journal (never the dump's content beyond psql's own line). */
export function firstError(stderr: string): string {
  const line = stderr.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  return line.slice(0, 240);
}

export const DATABASE_MOVE_DUMP_PATH = DUMP;

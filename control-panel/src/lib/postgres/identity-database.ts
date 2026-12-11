import { randomBytes } from 'node:crypto';
import {
  IDENTITY_APP_ROLE, IDENTITY_APP_SECRET, IDENTITY_DATABASE, IDENTITY_OWNER_ROLE, IDENTITY_OWNER_SECRET,
} from '@/lib/identity/database';

/**
 * YouEye ID's own database `youeye_id` and its two logins, made and kept by the Control Panel (docs/youeye-id.md):
 *
 * - `youeye_id` is owned by `youeye`, as every platform database (a System update's checkpoint requires it); its
 *   schema `public` and every object in it are owned by `youeye_id_owner`.
 * - `youeye_id_owner` (LOGIN): the schema and the tables. Only the Control Panel holds its password (Data/postgres),
 *   and only for the schema step of a System update, backups, restores and the independent copy.
 * - `youeye_id_app` (LOGIN): rows only (SELECT, INSERT, UPDATE, DELETE on the tables, the sequences), no CREATE,
 *   owns nothing. YouEye ID in its own container holds this one and no other.
 * - Nobody else may connect (`REVOKE ALL … FROM PUBLIC`), and pg_hba ties each login to one container's address:
 *   the runtime login to youeye-id's, the owner to youeye-control's; from anywhere else both are rejected, and from
 *   youeye-id's address every other login is rejected.
 *
 * Every step is idempotent. A password is set only when its role is made or its file is missing: the roles' rows are
 * part of what a System update's checkpoint compares before it restores.
 */

/** The 31 tables YouEye ID owns: copied from the platform database `youeye` when a backup from before 0.8.0 is restored. */
export const IDENTITY_TABLES = [
  'identity_app_consents', 'identity_appliance_claim', 'identity_auth_codes', 'identity_clients',
  'identity_copy_preparations', 'identity_held_names', 'identity_logout_deliveries', 'identity_refresh_families',
  'identity_refresh_tokens', 'identity_revoked_access_tokens', 'identity_revoked_before', 'identity_secrets',
  'identity_session_clients', 'identity_sessions', 'identity_setup_handoffs', 'identity_users',
  'admission_audit', 'admission_client_cutoffs', 'admission_clients', 'admission_copy_bindings', 'admission_groups',
  'admission_logout_outbox', 'admission_machine_callbacks', 'admission_outbox', 'admission_policies',
  'admission_principals', 'admission_resources', 'admission_routes', 'admission_shares', 'admission_ui_mappings',
  'admission_user_data_contracts',
] as const;

/** The row youeye_id keeps of where its tables came from: present once the move (or a fresh start) is complete. */
export const IDENTITY_ORIGIN_TABLE = 'identity_database_origin';

const POSTGRES_CONTAINER = 'youeye-postgres';
const HBA_BEGIN = '# youeye-id begin: managed by YouEye (YouEye ID\'s database logins), first so they match first';
const HBA_END = '# youeye-id end';

export interface IdentityAddresses { identity: string; control: string }

/** What the steps run on the box; tests replace it. */
export interface IdentityDatabaseHost {
  /** psql as the platform superuser over youeye-postgres's own socket; returns stdout, throws on failure. */
  psql(database: string, sql: string, environment?: Record<string, string>): Promise<string>;
  /** sh -c in youeye-postgres with args as $1…; returns stdout, throws on failure. */
  shell(script: string, environment?: Record<string, string>, timeoutMs?: number, ...args: string[]): Promise<string>;
  readSecret(name: string): Promise<string | null>;
  writeSecret(name: string, value: string): Promise<void>;
  /** youeye-id's and youeye-control's static addresses on incusbr0. */
  addresses(): Promise<IdentityAddresses>;
}

function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function validAddress(value: string): boolean {
  return /^(\d{1,3})(\.\d{1,3}){3}$/.test(value) && value.split('.').every(part => Number(part) <= 255);
}

/** The roles, made when missing, their passwords (base64 in the session's settings, never in the text) set when asked. */
export function identityRolesSql(): string {
  const role = (name: string, setting: string) => `
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${quoteLiteral(name)}) THEN
    EXECUTE format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD %L',
      ${quoteLiteral(name)}, convert_from(decode(current_setting('youeye.${setting}'), 'base64'), 'UTF8'));
  ELSIF current_setting('youeye.${setting}_reset') = 'true' THEN
    EXECUTE format('ALTER ROLE %I PASSWORD %L', ${quoteLiteral(name)},
      convert_from(decode(current_setting('youeye.${setting}'), 'base64'), 'UTF8'));
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${quoteLiteral(name)} AND (rolsuper OR rolcreatedb OR rolcreaterole
      OR rolreplication OR rolbypassrls OR rolinherit OR NOT rolcanlogin)) THEN
    EXECUTE format('ALTER ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS', ${quoteLiteral(name)});
  END IF;`;
  return `DO $youeye_id$
BEGIN${role(IDENTITY_OWNER_ROLE, 'owner_password')}${role(IDENTITY_APP_ROLE, 'app_password')}
  IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member
      WHERE r.rolname IN (${quoteLiteral(IDENTITY_OWNER_ROLE)}, ${quoteLiteral(IDENTITY_APP_ROLE)})) THEN
    RAISE EXCEPTION 'YouEye ID''s logins must belong to no other role';
  END IF;
END
$youeye_id$;`;
}

/** Who may connect to youeye_id: only its two logins. Run in any database of the cluster. */
export function identityDatabaseAccessSql(): string {
  return `REVOKE ALL ON DATABASE ${IDENTITY_DATABASE} FROM PUBLIC;
GRANT CONNECT ON DATABASE ${IDENTITY_DATABASE} TO ${IDENTITY_OWNER_ROLE}, ${IDENTITY_APP_ROLE};`;
}

/**
 * Inside youeye_id: the schema is the owner's; the runtime login gets rows on every table and sequence, now and for
 * every table the owner makes later. Run as the superuser (the schema's owner changes).
 */
export function identityGrantsSql(): string {
  return `ALTER SCHEMA public OWNER TO ${IDENTITY_OWNER_ROLE};
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO ${IDENTITY_APP_ROLE};
ALTER DEFAULT PRIVILEGES FOR ROLE ${IDENTITY_OWNER_ROLE} IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${IDENTITY_APP_ROLE};
ALTER DEFAULT PRIVILEGES FOR ROLE ${IDENTITY_OWNER_ROLE} IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO ${IDENTITY_APP_ROLE};
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${IDENTITY_APP_ROLE};
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO ${IDENTITY_APP_ROLE};
DO $youeye_id$
DECLARE stray text;
BEGIN
  SELECT string_agg(c.relname, ', ') INTO stray FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relowner <> (SELECT oid FROM pg_roles WHERE rolname = ${quoteLiteral(IDENTITY_OWNER_ROLE)});
  IF stray IS NOT NULL THEN RAISE EXCEPTION 'YouEye ID''s database holds objects of another owner: %', stray; END IF;
  -- Where the tables came from is the owner's record: YouEye ID reads it and changes nothing there.
  IF to_regclass('public.${IDENTITY_ORIGIN_TABLE}') IS NOT NULL THEN
    EXECUTE format('REVOKE INSERT, UPDATE, DELETE ON public.%I FROM %I', ${quoteLiteral(IDENTITY_ORIGIN_TABLE)}, ${quoteLiteral(IDENTITY_APP_ROLE)});
  END IF;
END
$youeye_id$;`;
}

/**
 * The pg_hba lines: each login from its one container, rejected from everywhere else, and from youeye-id no other login
 * at all (not the platform's, not Pointer's), whatever password it might come by. `host` covers TLS and plain
 * connections alike; a `hostssl` line would be an error on a server without TLS, and one error keeps the whole file out.
 */
export function identityHbaBlock(addresses: IdentityAddresses): string {
  if (!validAddress(addresses.identity) || !validAddress(addresses.control)) throw new Error('YouEye ID\'s container addresses are unknown');
  return [
    HBA_BEGIN,
    `host ${IDENTITY_DATABASE} ${IDENTITY_APP_ROLE} ${addresses.identity}/32 scram-sha-256`,
    `host all all ${addresses.identity}/32 reject`,
    `host all ${IDENTITY_APP_ROLE} all reject`,
    `host ${IDENTITY_DATABASE} ${IDENTITY_OWNER_ROLE} ${addresses.control}/32 scram-sha-256`,
    `host all ${IDENTITY_OWNER_ROLE} all reject`,
    `local all ${IDENTITY_APP_ROLE} reject`,
    `local all ${IDENTITY_OWNER_ROLE} reject`,
    HBA_END,
  ].join('\n');
}

/** The file with our block first and any earlier block of ours gone; the rest stays as it was. */
export function withIdentityHbaBlock(current: string, block: string): string {
  const lines = current.split('\n');
  const kept: string[] = [];
  let inside = false;
  for (const line of lines) {
    if (line.startsWith('# youeye-id begin')) { inside = true; continue; }
    if (inside) { if (line === HBA_END) inside = false; continue; }
    kept.push(line);
  }
  return `${block}\n${kept.join('\n').replace(/^\n+/, '')}`;
}

/**
 * Replaces the block in the cluster's pg_hba.conf (its path from the server), keeping the file's owner and mode. The
 * PostgreSQL container is Alpine: BusyBox's chown and chmod take no --reference, so the owner and mode come from stat.
 * The staged file never outlives the script.
 */
export const HBA_SCRIPT = `set -eu
file="$1"
tmp="$file.youeye-new"
trap 'rm -f "$tmp"' EXIT
[ -f "$file" ] || { echo "pg_hba.conf is missing" >&2; exit 2; }
owner=$(stat -c '%u:%g' "$file")
mode=$(stat -c '%a' "$file")
(umask 077; printf '%s\\n' "$YOUEYE_HBA" > "$tmp")
chown "$owner" "$tmp"
chmod "$mode" "$tmp"
mv "$tmp" "$file"`;

function password(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Makes youeye_id, its logins, who may connect and the pg_hba lines, or puts back what is missing. Safe to run again
 * at any time (the schema step of each System update, the Control Panel's reconcile, after the system database moved
 * to a newer PostgreSQL).
 */
export async function ensureIdentityDatabase(host: IdentityDatabaseHost = nativeIdentityDatabaseHost()): Promise<void> {
  const ownerExisting = await host.readSecret(IDENTITY_OWNER_SECRET);
  const appExisting = await host.readSecret(IDENTITY_APP_SECRET);
  const owner = ownerExisting || password();
  const app = appExisting || password();
  const encode = (value: string) => Buffer.from(value, 'utf8').toString('base64');
  await host.psql('postgres', identityRolesSql(), {
    PGOPTIONS: [`-c youeye.owner_password=${encode(owner)}`, `-c youeye.owner_password_reset=${ownerExisting ? 'false' : 'true'}`,
      `-c youeye.app_password=${encode(app)}`, `-c youeye.app_password_reset=${appExisting ? 'false' : 'true'}`].join(' '),
  });
  // Written once the roles have them: a file never names a password its role lacks.
  if (!ownerExisting) await host.writeSecret(IDENTITY_OWNER_SECRET, owner);
  if (!appExisting) await host.writeSecret(IDENTITY_APP_SECRET, app);

  const exists = (await host.psql('postgres', `SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = ${quoteLiteral(IDENTITY_DATABASE)}`)).trim();
  if (!exists) await host.psql('postgres', `CREATE DATABASE ${IDENTITY_DATABASE} OWNER youeye`);
  // Made by this code, always owned by `youeye`: one owned by anyone else is not YouEye ID's, and nothing here touches it.
  else if (exists !== 'youeye') throw new Error(`A database named ${IDENTITY_DATABASE} exists that YouEye did not make; YouEye ID cannot use it`);
  await host.psql('postgres', identityDatabaseAccessSql());
  await host.psql(IDENTITY_DATABASE, identityGrantsSql());
  await ensureIdentityHba(host);
}

/** The pg_hba block, applied and checked in what the server reads. */
export async function ensureIdentityHba(host: IdentityDatabaseHost = nativeIdentityDatabaseHost()): Promise<void> {
  const block = identityHbaBlock(await host.addresses());
  const file = (await host.psql('postgres', 'SHOW hba_file')).trim();
  if (!file.startsWith('/')) throw new Error('PostgreSQL did not say where its pg_hba.conf is');
  const current = await host.shell('cat "$1"', undefined, undefined, file);
  const next = withIdentityHbaBlock(current, block);
  if (next !== current) await host.shell(HBA_SCRIPT, { YOUEYE_HBA: next.replace(/\n$/, '') }, undefined, file);
  const rules = await host.psql('postgres', `SELECT pg_reload_conf();
SELECT count(*) FILTER (WHERE error IS NOT NULL) || '|' || count(*) FILTER (WHERE ${quoteLiteral(IDENTITY_APP_ROLE)} = ANY(user_name)
  AND auth_method = 'scram-sha-256' AND database = ARRAY[${quoteLiteral(IDENTITY_DATABASE)}]) FROM pg_hba_file_rules`);
  const [errors, ours] = rules.trim().split('\n').pop()!.split('|');
  if (errors !== '0' || ours !== '1') throw new Error('PostgreSQL did not take YouEye ID\'s pg_hba lines');
}

/** The host's own: psql and sh in youeye-postgres, the secrets in Data/postgres, the static addresses. */
export function nativeIdentityDatabaseHost(): IdentityDatabaseHost {
  async function platformPassword(): Promise<string> {
    const { readSecret } = await import('@/lib/infrastructure/secrets');
    const value = await readSecret('postgres', '.pg_password');
    if (!value) throw new Error('PostgreSQL credential is unavailable');
    return value;
  }
  async function exec(command: string[], environment: Record<string, string>, timeout: number): Promise<string> {
    const { execCommand } = await import('@/lib/incus/server');
    const result = await execCommand(POSTGRES_CONTAINER, command, { environment, timeout });
    if (result.exitCode !== 0) {
      // stderr names objects, never a password: those travel only in the environment.
      throw new Error(`YouEye ID's database step failed (exit ${result.exitCode}): ${result.stderr.trim().split('\n').slice(-2).join(' ')}`);
    }
    return result.stdout;
  }
  return {
    async psql(database, sql, environment = {}) {
      return exec(['/usr/local/bin/psql', '-X', '-q', '-U', 'youeye', '-d', database, '-v', 'ON_ERROR_STOP=1', '-tA', '-c', sql],
        { ...environment, PGPASSWORD: await platformPassword() }, 60_000);
    },
    async shell(script, environment = {}, timeoutMs = 60_000, ...args) {
      return exec(['/bin/sh', '-c', script, 'youeye-id', ...args], { ...environment, PGPASSWORD: await platformPassword() }, timeoutMs);
    },
    async readSecret(name) {
      const { readSecret } = await import('@/lib/infrastructure/secrets');
      return readSecret('postgres', name);
    },
    async writeSecret(name, value) {
      const { writeSecret } = await import('@/lib/infrastructure/secrets');
      await writeSecret('postgres', name, value);
    },
    async addresses() {
      const { getSystemStaticIP } = await import('@/lib/incus/static-ips');
      const [identity, control] = await Promise.all([getSystemStaticIP('youeye-id'), getSystemStaticIP('youeye-control')]);
      if (!identity || !control) throw new Error('YouEye ID\'s container addresses are unknown');
      return { identity, control };
    },
  };
}

/** Splits one `pg_restore -l` line: `<id>; <tableoid> <oid> <TYPE…> <schema> <name…> <owner>`. */
export function parseRestoreListLine(line: string): { type: string; schema: string; name: string } | null {
  const match = /^\d+; \d+ \d+ (TABLE DATA|TABLE|SEQUENCE OWNED BY|SEQUENCE SET|SEQUENCE|FK CONSTRAINT|CONSTRAINT|INDEX|DEFAULT|TRIGGER|COMMENT|[A-Z][A-Z ]*?) (\S+) (.+) \S+$/.exec(line);
  if (!match) return null;
  return { type: match[1], schema: match[2], name: match[3] };
}

/**
 * The restore list of the move: every entry must belong to one of the 31 tables (their columns' sequences, indexes,
 * keys, defaults, data); anything else refuses the move. Triggers stay out: they call functions the schema step makes
 * after the copy (and a trigger must not fire on the copied rows).
 */
export function identityRestoreList(list: string, tables: readonly string[] = IDENTITY_TABLES): string {
  const allowed = new Set<string>(tables);
  const owned = (name: string) => /^(identity|admission)_[a-z0-9_]+$/.test(name);
  const out: string[] = [];
  for (const line of list.split('\n')) {
    if (!line.trim() || line.startsWith(';')) continue;
    const entry = parseRestoreListLine(line);
    if (!entry || (entry.schema !== 'public' && entry.type !== 'COMMENT')) throw new Error(`YouEye ID's move met an entry it does not move: ${line}`);
    const table = entry.name.split(' ')[0];
    switch (entry.type) {
      case 'TABLE': case 'TABLE DATA':
        if (!allowed.has(entry.name)) throw new Error(`YouEye ID's move met a table it does not move: ${entry.name}`);
        break;
      case 'CONSTRAINT': case 'FK CONSTRAINT': case 'DEFAULT':
        if (!allowed.has(table)) throw new Error(`YouEye ID's move met a constraint of another table: ${entry.name}`);
        break;
      case 'TRIGGER':
        if (!allowed.has(table)) throw new Error(`YouEye ID's move met a trigger of another table: ${entry.name}`);
        out.push(`;${line}`);
        continue;
      case 'SEQUENCE': case 'SEQUENCE OWNED BY': case 'SEQUENCE SET': case 'INDEX':
        if (!owned(table)) throw new Error(`YouEye ID's move met an object it does not move: ${entry.name}`);
        break;
      default:
        throw new Error(`YouEye ID's move met an entry it does not move: ${line}`);
    }
    out.push(line);
  }
  return out.join('\n');
}

const MOVE_DIR = '/tmp/youeye-identity-move';

function countsSql(tables: readonly string[]): string {
  return `SELECT json_object_agg(name, n)::text FROM (${tables.map(t => `SELECT ${quoteLiteral(t)} AS name, (SELECT count(*) FROM public.${t}) AS n`).join(' UNION ALL ')}) c`;
}

export type IdentityTablesState = 'moved' | 'present' | 'new';

/**
 * YouEye ID's tables in youeye_id, run by the schema step (the Control Panel, owner login), after
 * ensureIdentityDatabase:
 * - present already (an earlier update moved them, or a fresh box made them): the schema runs, the grants follow;
 * - not yet: the tables of the platform database `youeye` are copied with their rows (allow-listed, triggers left
 *   out), every table's row count is compared (a difference fails the step before anything is switched), the schema
 *   runs (functions, triggers, columns this release adds) and the grants follow. The tables in `youeye` stay as they
 *   are: a System update's checkpoint compares them, and a rolled-back update runs on them again;
 * - a box with none (a fresh install): the schema makes them.
 * The last step records where the tables came from (IDENTITY_ORIGIN_TABLE). A youeye_id without that record is an
 * attempt that did not finish: it is dropped and made again.
 */
export async function prepareIdentityTables(applySchema: () => Promise<void>, host: IdentityDatabaseHost = nativeIdentityDatabaseHost(),
  log: (line: string) => void = line => console.log(`[youeye-id] ${line}`)): Promise<IdentityTablesState> {
  const origin = (await host.psql(IDENTITY_DATABASE,
    `SELECT CASE WHEN to_regclass('public.${IDENTITY_ORIGIN_TABLE}') IS NULL THEN 'none' ELSE 'table' END`)).trim();
  if (origin === 'table' && (await host.psql(IDENTITY_DATABASE, `SELECT count(*) FROM public.${IDENTITY_ORIGIN_TABLE}`)).trim() !== '0') {
    await applySchema();
    await host.psql(IDENTITY_DATABASE, identityGrantsSql());
    return 'present';
  }
  const leftover = (await host.psql(IDENTITY_DATABASE,
    `SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public'`)).trim();
  if (leftover !== '0') {
    log('an earlier move did not finish: its database is made again');
    await host.psql('postgres', `DROP DATABASE ${IDENTITY_DATABASE} WITH (FORCE)`);
    await ensureIdentityDatabase(host);
  }
  const sourceTables = (await host.psql('youeye', `SELECT string_agg(tablename, ',' ORDER BY tablename) FROM pg_tables
    WHERE schemaname = 'public' AND tablename IN (${IDENTITY_TABLES.map(quoteLiteral).join(', ')})`)).trim().split(',').filter(Boolean);
  let counts: Record<string, number> = {};
  if (sourceTables.length) {
    const list = await host.shell(`set -eu
rm -rf ${MOVE_DIR}
mkdir -m 0700 ${MOVE_DIR}
pg_dump -U youeye -d youeye --format=custom --no-owner --no-acl --no-publications --no-subscriptions ${sourceTables.map(t => `--table=public.${t}`).join(' ')} --file=${MOVE_DIR}/identity.dump
pg_restore --list ${MOVE_DIR}/identity.dump`, undefined, 10 * 60_000);
    const keep = identityRestoreList(list);
    await host.shell(`set -eu
printf '%s\\n' "$YOUEYE_LIST" > ${MOVE_DIR}/identity.list
pg_restore -U youeye --dbname=${IDENTITY_DATABASE} --no-owner --role=${IDENTITY_OWNER_ROLE} --single-transaction --exit-on-error --use-list=${MOVE_DIR}/identity.list ${MOVE_DIR}/identity.dump
rm -rf ${MOVE_DIR}`, { YOUEYE_LIST: keep }, 30 * 60_000);
    const before = JSON.parse((await host.psql('youeye', countsSql(sourceTables))).trim()) as Record<string, number>;
    const after = JSON.parse((await host.psql(IDENTITY_DATABASE, countsSql(sourceTables))).trim()) as Record<string, number>;
    const differ = sourceTables.filter(t => Number(before[t]) !== Number(after[t]));
    if (differ.length) {
      throw new Error(`YouEye ID's copied tables differ from the platform database's: ${differ.map(t => `${t} ${before[t]} → ${after[t]}`).join(', ')}`);
    }
    counts = before;
    log(`copied ${sourceTables.length} tables (${Object.values(before).reduce((a, b) => a + Number(b), 0)} rows) from the platform database`);
  }
  await applySchema();
  await host.psql(IDENTITY_DATABASE, `SET ROLE ${IDENTITY_OWNER_ROLE};
CREATE TABLE IF NOT EXISTS public.${IDENTITY_ORIGIN_TABLE} (
  source text NOT NULL, tables jsonb NOT NULL, recorded_at timestamptz NOT NULL DEFAULT now());
INSERT INTO public.${IDENTITY_ORIGIN_TABLE} (source, tables)
  VALUES (${quoteLiteral(sourceTables.length ? 'youeye' : 'new')}, ${quoteLiteral(JSON.stringify(counts))}::jsonb);
RESET ROLE;
${identityGrantsSql()}`);
  return sourceTables.length ? 'moved' : 'new';
}

/**
 * A core backup's dump of `youeye_id` (plain SQL, no owners or grants) as it is applied on restore: as the owner login,
 * so every object it makes is the owner's, and the runtime login gets its rights by the default privileges.
 */
export function identityDumpAsOwner(dump: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`SET ROLE ${IDENTITY_OWNER_ROLE};\n`, 'utf8'), dump]);
}

/**
 * Everything the Control Panel does so YouEye ID has its database: the logins, the database, its pg_hba lines, the
 * tables (moved from the platform database the first time) and this release's schema, as the owner login. The schema
 * step of a System update, a fresh install's deployment and a full restore run it; it is safe to run again.
 */
export async function setUpIdentityDatabase(purpose: 'schema' | 'restore' = 'schema',
  host: IdentityDatabaseHost = nativeIdentityDatabaseHost()): Promise<IdentityTablesState> {
  const [{ withIdentityDatabase }, { applyIdentitySchema }] = await Promise.all([
    import('@/lib/identity/database'), import('@/lib/identity/store'),
  ]);
  return withIdentityDatabase(purpose, async () => {
    await ensureIdentityDatabase(host);
    return prepareIdentityTables(applyIdentitySchema, host);
  });
}

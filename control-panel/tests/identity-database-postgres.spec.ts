import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { chownSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  IDENTITY_ORIGIN_TABLE, IDENTITY_TABLES, ensureIdentityDatabase, ensureIdentityHba, prepareIdentityTables, type IdentityDatabaseHost,
} from '../src/lib/postgres/identity-database';
import { IDENTITY_SCHEMA_SQL } from '../src/lib/identity/store';

// YouEye ID's database on a real PostgreSQL 17 (the major boxes run): the two logins, what each may do, the pg_hba
// lines from each container's address, and the move of the tables from the platform database with their rows.
// Loopback stands in for the containers: every connection here comes from 127.0.0.1, so the test makes that the
// address of one container, then of the other (which also checks the block follows a changed address).

const run = promisify(execFile);
const BIN = '/usr/lib/postgresql/17/bin';
const HERE = '127.0.0.1';
const ELSEWHERE = '127.0.0.3';
let addresses = { identity: HERE, control: ELSEWHERE };
const PORT = String(55000 + (process.pid % 400));
const usable = existsSync(`${BIN}/initdb`) && process.getuid?.() === 0 && process.platform === 'linux';

let dir = '';
let server: ChildProcess | undefined;
const secrets = new Map<string, string>();
// The PostgreSQL container is Alpine: BusyBox's chown and chmod refuse GNU's long options (--reference). These stand-ins
// refuse them the same way, so a script that only works with GNU coreutils fails here too.
const BUSYBOX_LIKE = `#!/bin/sh
for arg in "$@"; do case "$arg" in --*) echo "busybox: unrecognized option '$arg'" >&2; exit 1;; esac; done
exec /bin/$(basename "$0") "$@"
`;
let shims = '';
const env = (extra: Record<string, string> = {}) => ({ ...process.env, PATH: `${shims}:${BIN}:${process.env.PATH}`, PGHOST: dir, PGPORT: PORT, ...extra });

const host: IdentityDatabaseHost = {
  async psql(database, sql, environment = {}) {
    const { stdout } = await run(`${BIN}/psql`, ['-X', '-q', '-U', 'youeye', '-d', database, '-v', 'ON_ERROR_STOP=1', '-tA', '-c', sql],
      { env: env(environment), maxBuffer: 1 << 24 });
    return stdout;
  },
  async shell(script, environment = {}, timeoutMs = 60_000, ...args) {
    const { stdout } = await run('/bin/sh', ['-c', script.replaceAll('/tmp/youeye-identity-move', `${dir}/move`), 'youeye-id', ...args],
      { env: env(environment), timeout: timeoutMs, maxBuffer: 1 << 24 });
    return stdout;
  },
  async readSecret(name) { return secrets.get(name) ?? null; },
  async writeSecret(name, value) { secrets.set(name, value); },
  async addresses() { return addresses; },
};

/** As one of YouEye ID's logins, over TCP from 127.0.0.1. */
async function as(role: 'youeye_id_app' | 'youeye_id_owner', sql: string, database = 'youeye_id') {
  const secret = role === 'youeye_id_app' ? '.youeye_id_app_password' : '.youeye_id_owner_password';
  const { stdout } = await run(`${BIN}/psql`, ['-X', '-q', '-h', HERE, '-U', role, '-d', database, '-v', 'ON_ERROR_STOP=1', '-tA', '-c', sql],
    { env: env({ PGPASSWORD: secrets.get(secret) ?? '', PGCONNECT_TIMEOUT: '5' }) });
  return stdout.trim();
}

const applySchema = async () => { await host.psql('youeye_id', `SET ROLE youeye_id_owner;\n${IDENTITY_SCHEMA_SQL}`); };

before(async () => {
  if (!usable) return;
  dir = mkdtempSync(path.join(tmpdir(), 'youeye-id-pg-'));
  shims = path.join(dir, 'busybox-like');
  mkdirSync(shims);
  for (const command of ['chown', 'chmod']) writeFileSync(path.join(shims, command), BUSYBOX_LIKE, { mode: 0o755 });
  const owner = { uid: Number((await run('id', ['-u', 'postgres'])).stdout), gid: Number((await run('id', ['-g', 'postgres'])).stdout) };
  chownSync(dir, owner.uid, owner.gid);
  writeFileSync(`${dir}/pw`, 'platform-secret\n');
  chownSync(`${dir}/pw`, owner.uid, owner.gid);
  await run('runuser', ['-u', 'postgres', '--', `${BIN}/initdb`, '-D', `${dir}/data`, '-U', 'youeye', `--pwfile=${dir}/pw`,
    '--auth-local=trust', '--auth-host=scram-sha-256'], { env: env() });
  server = spawn('runuser', ['-u', 'postgres', '--', `${BIN}/postgres`, '-D', `${dir}/data`, '-p', PORT, '-k', dir,
    '-c', `listen_addresses=${HERE}`], { stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    try { await run(`${BIN}/pg_isready`, ['-h', dir, '-p', PORT]); break; } catch { await new Promise(r => setTimeout(r, 100)); }
  }
  // The platform database as a box before the move has it: the identity tables and their rows.
  await host.psql('postgres', 'CREATE DATABASE youeye OWNER youeye');
  await host.psql('youeye', IDENTITY_SCHEMA_SQL);
  await host.psql('youeye', `INSERT INTO identity_users (username, password_hash, first_name, is_admin) VALUES ('owner', 'x', 'Owner', true), ('ana', 'y', 'Ana', false);
INSERT INTO identity_clients (client_id, client_secret, name) VALUES ('notes', 'h', 'Notes');`);
});

after(async () => {
  if (!server) return;
  const exited = new Promise(r => server!.once('exit', r));
  await run('runuser', ['-u', 'postgres', '--', `${BIN}/pg_ctl`, 'stop', '-D', `${dir}/data`, '-m', 'fast', '-w']).catch(() => server!.kill('SIGKILL'));
  await exited;
  rmSync(dir, { recursive: true, force: true });
});

test('the move copies every table with its rows; each login may do only its part, from its own container', { skip: !usable }, async () => {
  await ensureIdentityDatabase(host);
  assert.equal(await prepareIdentityTables(applySchema, host, () => undefined), 'moved');

  // Same rows, every object the owner's, the origin recorded.
  assert.equal(await host.psql('youeye_id', 'SELECT count(*) FROM identity_users').then(s => s.trim()), '2');
  assert.equal(await host.psql('youeye_id', 'SELECT count(*) FROM identity_clients').then(s => s.trim()), '1');
  const others = await host.psql('youeye_id', `SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND pg_get_userbyid(c.relowner) <> 'youeye_id_owner'`);
  assert.equal(others.trim(), '0');
  const tables = (await host.psql('youeye_id', `SELECT count(*) FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY('{${IDENTITY_TABLES.join(',')}}')`)).trim();
  assert.equal(tables, String(IDENTITY_TABLES.length));
  assert.equal(await host.psql('youeye_id', `SELECT source FROM ${IDENTITY_ORIGIN_TABLE}`).then(s => s.trim()), 'youeye');
  // The platform database keeps its tables: a rolled-back update runs on them.
  assert.equal(await host.psql('youeye', 'SELECT count(*) FROM identity_users').then(s => s.trim()), '2');

  // The runtime login: rows, and the triggers that come with them; no schema, no origin record, no other database.
  await as('youeye_id_app', `INSERT INTO identity_users (username, password_hash, first_name) VALUES ('ben', 'z', 'Ben')`);
  assert.equal(await as('youeye_id_app', `SELECT count(*) FROM admission_principals WHERE id = (SELECT id FROM identity_users WHERE username = 'ben')`), '1');
  await assert.rejects(as('youeye_id_app', 'CREATE TABLE stray (id int)'), /permission denied/);
  await assert.rejects(as('youeye_id_app', 'ALTER TABLE identity_users ADD COLUMN stray int'), /must be owner/);
  await assert.rejects(as('youeye_id_app', `DELETE FROM ${IDENTITY_ORIGIN_TABLE}`), /permission denied/);
  await assert.rejects(as('youeye_id_app', 'SELECT 1', 'youeye'), /pg_hba\.conf rejects/);
  await assert.rejects(as('youeye_id_owner', 'SELECT 1'), /pg_hba\.conf rejects/, 'the owner, not from the Control Panel');
  // From youeye-id's address no other login gets in, the platform's included (with its password, if it had one).
  await assert.rejects(run(`${BIN}/psql`, ['-X', '-w', '-h', HERE, '-U', 'youeye', '-d', 'youeye', '-tA', '-c', 'SELECT 1'],
    { env: env({ PGCONNECT_TIMEOUT: '5' }) }), /pg_hba\.conf rejects/, 'the platform login, from youeye-id');

  // The owner: from the Control Panel's address only, and only youeye_id.
  addresses = { identity: ELSEWHERE, control: HERE };
  await ensureIdentityHba(host);
  await assert.rejects(as('youeye_id_app', 'SELECT 1'), /pg_hba\.conf rejects/, 'the runtime login, not from youeye-id');
  assert.equal(await as('youeye_id_owner', 'SELECT current_user'), 'youeye_id_owner');
  await as('youeye_id_owner', 'CREATE TABLE identity_later (id int); INSERT INTO identity_later VALUES (1)');
  await assert.rejects(as('youeye_id_owner', 'SELECT 1', 'youeye'), /pg_hba\.conf rejects/);
  addresses = { identity: HERE, control: ELSEWHERE };
  await ensureIdentityHba(host);
  assert.equal(await as('youeye_id_app', 'SELECT count(*) FROM identity_later'), '1', 'a table the owner adds later is the runtime login\'s too');
  await host.psql('youeye_id', 'DROP TABLE identity_later');
});

test('a second run keeps the rows; a move that did not finish is made again from the platform database', { skip: !usable }, async () => {
  await ensureIdentityDatabase(host);
  assert.equal(await prepareIdentityTables(applySchema, host, () => undefined), 'present');
  assert.equal(await host.psql('youeye_id', 'SELECT count(*) FROM identity_users').then(s => s.trim()), '3');

  // No origin record: an attempt that stopped half-way. Its rows are not trusted; the copy runs again.
  await host.psql('youeye_id', `DROP TABLE ${IDENTITY_ORIGIN_TABLE}`);
  assert.equal(await prepareIdentityTables(applySchema, host, () => undefined), 'moved');
  assert.equal(await host.psql('youeye_id', 'SELECT count(*) FROM identity_users').then(s => s.trim()), '2');
  assert.equal(await as('youeye_id_app', 'SELECT count(*) FROM identity_clients'), '1');
});

test('the logins keep their passwords on a later run; a lost password file gives the login a new one', { skip: !usable }, async () => {
  const app = secrets.get('.youeye_id_app_password');
  await ensureIdentityDatabase(host);
  assert.equal(secrets.get('.youeye_id_app_password'), app);
  secrets.delete('.youeye_id_app_password');
  await ensureIdentityDatabase(host);
  assert.notEqual(secrets.get('.youeye_id_app_password'), app);
  assert.equal(await as('youeye_id_app', 'SELECT current_user'), 'youeye_id_app');
  // The block is in the file once, first.
  const file = (await host.psql('postgres', 'SHOW hba_file')).trim();
  const { stdout } = await run('cat', [file]);
  assert.equal(stdout.split('\n')[0].startsWith('# youeye-id begin'), true);
  assert.equal(stdout.match(/# youeye-id begin/g)?.length, 1);
  // Its owner and mode are the server's, and no staged copy is left beside it, also after a run that stopped half-way.
  const { uid, gid, mode } = statSync(file);
  writeFileSync(`${file}.youeye-new`, 'left by a run that stopped');
  addresses = { identity: ELSEWHERE, control: HERE };
  await ensureIdentityHba(host);
  addresses = { identity: HERE, control: ELSEWHERE };
  await ensureIdentityHba(host);
  const after = statSync(file);
  assert.deepEqual([after.uid, after.gid, after.mode & 0o777], [uid, gid, mode & 0o777]);
  assert.equal(existsSync(`${file}.youeye-new`), false);
});

test('a backup made after the move restores as the owner\'s; one made before is copied again from the platform database', { skip: !usable }, async () => {
  const { identityDumpAsOwner } = await import('../src/lib/postgres/identity-database');
  const before = (await host.psql('youeye_id', 'SELECT count(*) FROM identity_users')).trim();
  // The core backup's dump: pg_dump as the platform login, no owners, no grants.
  const { stdout: dump } = await run(`${BIN}/pg_dump`, ['-U', 'youeye', '-d', 'youeye_id', '--no-owner', '--no-privileges'],
    { env: env(), maxBuffer: 1 << 26 });
  await as('youeye_id_app', `INSERT INTO identity_users (username, password_hash, first_name) VALUES ('after-backup', 'z', 'Later')`);

  // replaceIdentityDatabase: dropped, made again with its logins, the dump applied as the owner.
  await host.psql('postgres', 'DROP DATABASE youeye_id WITH (FORCE)');
  await ensureIdentityDatabase(host);
  writeFileSync(`${dir}/restore.sql`, identityDumpAsOwner(Buffer.from(dump)));
  await run(`${BIN}/psql`, ['-X', '-q', '-U', 'youeye', '-d', 'youeye_id', '-v', 'ON_ERROR_STOP=1', '-f', `${dir}/restore.sql`], { env: env() });
  assert.equal(await prepareIdentityTables(applySchema, host, () => undefined), 'present', 'the backup holds the move\'s record');
  assert.equal((await host.psql('youeye_id', 'SELECT count(*) FROM identity_users')).trim(), before);
  const others = await host.psql('youeye_id', `SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND pg_get_userbyid(c.relowner) <> 'youeye_id_owner'`);
  assert.equal(others.trim(), '0');
  await as('youeye_id_app', `INSERT INTO identity_users (username, password_hash, first_name) VALUES ('after-restore', 'z', 'Later')`);
  assert.equal(await as('youeye_id_app', 'SELECT count(*) FROM admission_principals'), String(Number(before) + 1), 'the triggers came back with it');

  // A backup from before the move: `youeye` holds the tables; the restore drops youeye_id and the schema step copies.
  await host.psql('postgres', 'DROP DATABASE youeye_id WITH (FORCE)');
  await ensureIdentityDatabase(host);
  assert.equal(await prepareIdentityTables(applySchema, host, () => undefined), 'moved');
  const platform = (await host.psql('youeye', 'SELECT count(*) FROM identity_users')).trim();
  assert.equal((await host.psql('youeye_id', 'SELECT count(*) FROM identity_users')).trim(), platform);
});

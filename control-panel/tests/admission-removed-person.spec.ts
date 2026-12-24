import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { chownSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { withIdentityDatabase } from '../src/lib/identity/database';
import { createPlatformDatabase } from '../src/lib/postgres/platform-transport';

// Who may enter an app, on a real PostgreSQL 17 (the major boxes run), after somebody chosen, or its owner, was removed.

const run = promisify(execFile);
const BIN = '/usr/lib/postgresql/17/bin';
const PORT = 55400 + (process.pid % 400);
const usable = existsSync(`${BIN}/initdb`) && process.getuid?.() === 0 && process.platform === 'linux';

type Box = { people: string[]; change(more: object): Promise<{ mode: string; ownerId: string; publicAccess?: boolean }>;
  enters(who: string): Promise<boolean>; settle(): Promise<unknown>; identityCommand(sql: string): Promise<unknown> };

/** App "app-a", owned by the administrator anna, with ben and cleo active and dan not. */
const onBox = (work: (box: Box) => Promise<void>) => withIdentityDatabase('test', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'admission-pg-'));
  const journal = mkdtempSync(path.join(tmpdir(), 'admission-journal-'));
  const id = async (flag: string) => Number((await run('id', [flag, 'postgres'])).stdout);
  chownSync(dir, await id('-u'), await id('-g'));
  await run('runuser', ['-u', 'postgres', '--', `${BIN}/initdb`, '-D', `${dir}/data`, '-U', 'youeye', '--auth=trust']);
  const server = spawn('runuser', ['-u', 'postgres', '--', `${BIN}/postgres`, '-D', `${dir}/data`, '-p', String(PORT), '-k', dir,
    '-c', 'listen_addresses=127.0.0.1'], { stdio: 'ignore' });
  const exited = new Promise(done => server.once('exit', done));
  const key = Symbol.for('youeye.identity-postgres-owner');
  const state = globalThis as unknown as Record<symbol, ReturnType<typeof createPlatformDatabase> | undefined>;
  const env = { ...process.env };
  try {
    for (let i = 0; i < 100; i++) {
      try { await run(`${BIN}/pg_isready`, ['-h', dir, '-p', String(PORT)]); break; } catch { await new Promise(done => setTimeout(done, 100)); }
    }
    state[key] = createPlatformDatabase(async () => ({ host: '127.0.0.1', port: String(PORT), user: 'youeye', password: 'none', database: 'postgres' }));
    process.env.YOUEYE_APP_UPDATE_JOURNAL_DIR = journal;
    const { applyIdentitySchema, identityCommand } = await import('../src/lib/identity/store');
    const { ensureAppAdmission, evaluateAppAdmission, getAdmissionPolicy, updateAdmissionPolicy } = await import('../src/lib/admission/store');
    const [anna, ben, cleo, dan] = [1, 2, 3, 4].map(n => `10000000-0000-4000-8000-00000000000${n}`);
    await applyIdentitySchema();
    await identityCommand(`INSERT INTO identity_users (id, username, password_hash, first_name, groups, is_admin, is_active) VALUES
      ('${anna}','anna','x','Anna','["admin"]',true,true), ('${ben}','ben','x','Ben','[]',false,true),
      ('${cleo}','cleo','x','Cleo','[]',false,true), ('${dan}','dan','x','Dan','[]',false,false);
      UPDATE identity_appliance_claim SET owner_user_id = '${anna}'`);
    const settle = () => identityCommand('UPDATE admission_outbox SET acknowledged_revision = revision');
    await ensureAppAdmission({ appId: 'app-a', mode: 'owner', routes: [{ host: 'a.example.test' }] });
    await settle();
    const change = async (more: object) => {
      const policy = (await getAdmissionPolicy('app-a'))!;
      const now = await updateAdmissionPolicy({ actorId: anna, expectedRevision: policy.revision, policy: { ...policy, ...more } });
      await settle();
      return now;
    };
    const enters = async (who: string) => (await evaluateAppAdmission('app-a', who)).allowed;
    await work({ people: [anna, ben, cleo, dan], change, enters, settle, identityCommand });
  } finally {
    await state[key]?.close().catch(() => undefined);
    state[key] = undefined;
    process.env = env;
    await run('runuser', ['-u', 'postgres', '--', `${BIN}/pg_ctl`, 'stop', '-D', `${dir}/data`, '-m', 'fast', '-w']).catch(() => server.kill('SIGKILL'));
    await exited;
    for (const made of [dir, journal]) rmSync(made, { recursive: true, force: true });
  }
});

test('somebody chosen and then removed keeps nobody from changing who may enter', { skip: !usable }, () => onBox(async ({ people, change, enters, settle, identityCommand }) => {
  const [, ben, cleo, dan] = people;
  await change({ mode: 'users', userIds: [ben, cleo], publicAccess: true });
  assert.equal(await enters(cleo), true);

  await identityCommand(`UPDATE identity_users SET is_active = false WHERE id = '${cleo}'`);
  await settle();
  assert.equal((await change({ publicAccess: false })).publicAccess, false, 'the switch closes the app');
  assert.equal((await change({ mode: 'all_users' })).mode, 'all_users');
  assert.equal(await enters(cleo), false, 'removed: let in nowhere');
  await change({ mode: 'users' });
  // Nobody inactive is added, not even beside one who is there.
  await assert.rejects(change({ userIds: [ben, cleo, dan] }), /invalid principal/);
  // Restored, they may enter as before.
  await identityCommand(`UPDATE identity_users SET is_active = true WHERE id = '${cleo}'`);
  await settle();
  assert.equal(await enters(cleo), true);
  // Taken off while removed, they are not put back.
  await identityCommand(`UPDATE identity_users SET is_active = false WHERE id = '${cleo}'`);
  await change({ userIds: [ben] });
  await assert.rejects(change({ userIds: [ben, cleo] }), /invalid principal/);
  // Gone for good, still chosen.
  await identityCommand(`UPDATE identity_users SET is_active = true WHERE id = '${cleo}'`);
  await change({ userIds: [ben, cleo] });
  await identityCommand(`UPDATE identity_users SET is_active = false WHERE id = '${cleo}'; DELETE FROM identity_users WHERE id = '${cleo}'`);
  await settle();
  assert.equal((await change({ mode: 'owner' })).mode, 'owner');
}));

test('an owner whose account is turned off keeps nobody from changing who may enter', { skip: !usable }, () => onBox(async ({ people, change, enters, settle, identityCommand }) => {
  const [anna, ben, cleo, dan] = people;
  await change({ ownerId: ben, mode: 'owner', publicAccess: true });
  assert.equal(await enters(ben), true);
  await identityCommand(`UPDATE identity_users SET is_active = false WHERE id = '${ben}'`);
  await settle();
  assert.equal((await change({ publicAccess: false })).publicAccess, false, 'the switch closes the app');
  assert.equal(await enters(ben), false, 'turned off: let in nowhere, their own app included');
  assert.equal((await change({ mode: 'all_users' })).mode, 'all_users');
  assert.equal(await enters(ben), false);
  assert.equal(await enters(cleo), true);
  const chosen = await change({ mode: 'users', userIds: [cleo] });
  assert.deepEqual([chosen.mode, chosen.ownerId], ['users', ben]);
  // It is handed to somebody who can sign in, and to nobody else.
  await assert.rejects(change({ ownerId: dan }), /invalid principal/);
  await assert.rejects(change({ ownerId: '10000000-0000-4000-8000-000000000009' }), /invalid principal/);
  assert.equal((await change({ ownerId: anna })).ownerId, anna);
  // No longer theirs, it is not given back while the account is off.
  await assert.rejects(change({ ownerId: ben }), /invalid principal/);
  await identityCommand(`UPDATE identity_users SET is_active = true WHERE id = '${ben}'`);
  await settle();
  assert.equal((await change({ ownerId: ben })).ownerId, ben);
}));

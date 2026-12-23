// The client's issuer kind (`identity_clients.public_issuer`) in the real store SQL: false for every client made
// without it, set by an app client that asks for it, kept by a write that omits it (a domain-change resync, a kept
// client written back), changed only by an explicit value or `setClientPublicIssuer`.
// Run against a throwaway database: YOUEYE_ADMISSION_TEST_DB_URL=postgresql://…/youeye_admission_test_<x>.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPlatformDatabase } from '../src/lib/postgres/platform-transport';
import { withIdentityDatabase } from '../src/lib/identity/database';

const databaseURL = process.env.YOUEYE_ADMISSION_TEST_DB_URL;
test('public_issuer: default false, set on request, kept when a write omits it', { skip: !databaseURL }, async () => {
  const target = new URL(databaseURL!);
  const databaseName = target.pathname.slice(1);
  assert.match(databaseName, /^youeye_admission_test_[a-z0-9_]+$/);
  const database = createPlatformDatabase(async () => ({ host: target.hostname, port: target.port || '5432',
    user: decodeURIComponent(target.username), password: decodeURIComponent(target.password), database: databaseName }));
  // The Control Panel's owner connection to YouEye ID's database, opened for a test (`withIdentityDatabase`).
  const key = Symbol.for('youeye.identity-postgres-owner');
  const state = globalThis as typeof globalThis & { [key]?: typeof database };
  assert.equal(state[key], undefined);
  state[key] = database;
  const table = await database.command(`SELECT to_regclass('identity_clients') IS NULL`);
  assert.match(table, /t/, 'a fresh, empty database');
  const { applyIdentitySchema, ensureClient, getClient, setClientPublicIssuer, identityCommand } = await import('../src/lib/identity/store');
  const client = (clientId: string, publicIssuer?: boolean) => ({ clientId, clientSecret: 's', name: clientId,
    scopes: ['openid'], redirectUris: [`https://${clientId}.box.example.test/cb`], ...(publicIssuer === undefined ? {} : { publicIssuer }) });
  try {
    await withIdentityDatabase('test', async () => {
    await applyIdentitySchema();
    // A row from before the column: the column's default.
    await identityCommand(`INSERT INTO identity_clients (client_id, client_secret, name) VALUES ('youeye-app-old', 's', 'Old')`);
    assert.equal((await getClient('youeye-app-old'))?.public_issuer, false);
    assert.equal((await ensureClient(client('youeye-app-notes'))).public_issuer, false);
    assert.equal((await ensureClient(client('youeye-app-siyuan', true))).public_issuer, true);
    // A write without the field keeps what the client has (redirects follow a rename, the issuer kind stays).
    const renamed = await ensureClient({ ...client('youeye-app-siyuan'), redirectUris: ['https://siyuan.next.example.test/cb'] });
    assert.equal(renamed.public_issuer, true);
    assert.deepEqual(renamed.redirect_uris, ['https://siyuan.next.example.test/cb']);
    // An explicit value changes it, both ways.
    assert.equal((await ensureClient(client('youeye-app-siyuan', false))).public_issuer, false);
    assert.equal((await ensureClient(client('youeye-app-notes', true))).public_issuer, true);
    // The update step's write, and its rollback.
    await setClientPublicIssuer('youeye-app-notes', false);
    assert.equal((await getClient('youeye-app-notes'))?.public_issuer, false);
    await setClientPublicIssuer('youeye-app-notes', true);
    assert.equal((await getClient('youeye-app-notes'))?.public_issuer, true);
    await assert.rejects(setClientPublicIssuer('youeye-app-notes', 'yes' as never), /Invalid public issuer flag/);
    });
  } finally {
    await database.command('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await database.close();
    delete state[key];
  }
});

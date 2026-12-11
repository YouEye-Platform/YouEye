/**
 * YouEye ID in its own container: the Control Panel's own calls go there, and the standalone service reads what it
 * needs through Spine's narrow door, never Incus or the data folder.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { identityContainer, identityInternalOrigin } from '../src/lib/identity/location';
import { identityStandalone } from '../src/lib/identity/standalone';
import { oauthServerUrls } from '../src/lib/auth/oauth';
import { loadPeerRolesThroughSpine } from '../src/lib/auth/client-address';

test('YouEye ID runs in its own container; the Control Panel reaches it at that container\'s address', async () => {
  assert.equal(await identityContainer(), 'youeye-id');
  assert.equal(await identityInternalOrigin(async (name) => (name === 'youeye-id' ? '10.20.30.18' : null)), 'http://10.20.30.18:3001');
  await assert.rejects(identityInternalOrigin(async () => null), /address is unknown/);
});

test('the Control Panel\'s token exchange and userinfo go to YouEye ID\'s container', async () => {
  assert.deepEqual(await oauthServerUrls(async () => 'http://10.20.30.18:3001'), {
    tokenUrl: 'http://10.20.30.18:3001/application/o/token', userinfoUrl: 'http://10.20.30.18:3001/application/o/userinfo',
  });
});

test('standalone needs both switches: the Control Panel\'s own process is never standalone', () => {
  assert.equal(identityStandalone({ IDENTITY_SERVICE: 'true', IDENTITY_STANDALONE: 'true' } as never), true);
  assert.equal(identityStandalone({ IDENTITY_SERVICE: 'true' } as never), false);
  assert.equal(identityStandalone({ IDENTITY_STANDALONE: 'true' } as never), false);
});

test('peer roles through the door: Caddy\'s addresses and the shared ones, loopback dropped; no Caddy, no roles', async () => {
  const roles = await loadPeerRolesThroughSpine(async () => ({ caddy: ['10.20.30.13', '::ffff:10.20.30.14', '127.0.0.1', 7], shared: ['10.20.30.1', '::1'] }));
  assert.deepEqual([...roles!.caddy].sort(), ['10.20.30.13', '10.20.30.14']);
  assert.deepEqual([...roles!.shared], ['10.20.30.1']);
  assert.equal(await loadPeerRolesThroughSpine(async () => ({ caddy: [], shared: ['10.20.30.1'] })), null);
  assert.equal(await loadPeerRolesThroughSpine(async () => { throw new Error('door closed'); }), null);
});

test('the standalone service writes no schema and no settings; the Control Panel delivers sign-out notices', () => {
  const store = readFileSync('src/lib/identity/store.ts', 'utf8');
  // No schema at runtime anywhere: the owner login applies it in the schema step (lib/postgres/identity-database.ts).
  assert.match(store, /schemaSetup = psql\('SELECT 1'\)\.then\(\(\) => undefined\)/);
  const ensure = store.slice(store.indexOf('export async function ensureIdentitySchema'), store.indexOf('export async function applyIdentitySchema'));
  assert.doesNotMatch(ensure, /IDENTITY_SCHEMA_SQL|CREATE TABLE/);
  const provider = readFileSync('src/lib/identity/provider.ts', 'utf8');
  assert.match(provider, /providerRepairAttempted = true;\s*(\/\/[^\n]*\n\s*)?if \(identityStandalone\(\)\) return 'youeye-id';/);
  const boot = readFileSync('src/instrumentation.ts', 'utf8');
  const identity = boot.indexOf('IDENTITY_SERVICE === "true"');
  const delivery = boot.indexOf('deliverDueLogouts');
  assert.ok(identity > 0 && delivery > identity, 'delivery starts in the Control Panel\'s process, after the identity branch returned');
  assert.doesNotMatch(boot.slice(identity, delivery), /deliverDueLogouts/);
});

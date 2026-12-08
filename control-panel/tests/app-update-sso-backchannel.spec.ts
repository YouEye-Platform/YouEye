// Run: node --import tsx --test tests/app-update-sso-backchannel.spec.ts
// An app update gives the app's YouEye ID client the back-channel logout URI of its new release (`sso.backchannel_logout`
// added, changed or dropped), in one journaled step a rollback undoes; an app without a client is left alone. YouEye ID
// takes a query string in a Market app's endpoint (FreshRSS's mod_auth_openidc), never credentials or a fragment.
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { loadSource } from './fixtures/update-provider-harness';
import {
  applyBackchannelLogoutChange, backchannelLogoutChange, releaseBackchannelLogoutUri, SSO_BACKCHANNEL_STEP, ssoBackchannelBefore,
} from '../src/lib/market/update-sso';

const SRC = join(import.meta.dirname, '../src');
const meta = { appId: 'immich', subdomain: 'photos', domain: 'box.example', enableSSO: true, ssoClientId: 'youeye-app-immich' };
const release = (path?: string) => ({ sso: path === undefined ? undefined : {
  callback_path: '/auth/login', additional_callbacks: [], admin_group: 'admins', backchannel_logout_path: path || undefined } });

function clientStore(uri: string | null | undefined) {
  const clients = new Map<string, { backchannel_logout_uri: string | null }>();
  if (uri !== undefined) clients.set('youeye-app-immich', { backchannel_logout_uri: uri });
  const writes: Array<[string, string | null]> = [];
  return {
    clients, writes,
    io: {
      client: async (id: string) => clients.get(id) ?? null,
      set: async (id: string, next: string | null) => { writes.push([id, next]); clients.get(id)!.backchannel_logout_uri = next; },
      restore: async (id: string, next: string | null) => { writes.push([id, next]); },
    },
  };
}

/** The update's part: read the client, compare with the release, set it when it differs. */
async function update(stored: string | null | undefined, target: ReturnType<typeof release>, appMeta = meta) {
  const store = clientStore(stored);
  const change = backchannelLogoutChange(await ssoBackchannelBefore(appMeta, store.io), target, appMeta);
  if (change) await applyBackchannelLogoutChange(change, store.io);
  return { change, writes: store.writes, now: store.clients.get('youeye-app-immich')?.backchannel_logout_uri };
}

test('a release that adds the endpoint gives the client its URI on the app host', async () => {
  const result = await update(null, release('/api/oauth/backchannel-logout'));
  assert.deepEqual(result.writes, [['youeye-app-immich', 'https://photos.box.example/api/oauth/backchannel-logout']]);
  assert.deepEqual(result.change, { clientId: 'youeye-app-immich', uri: null,
    next: 'https://photos.box.example/api/oauth/backchannel-logout' });
});

test('a release that changes the endpoint changes it, the query string kept', async () => {
  const result = await update('https://photos.box.example/old', release('/i/oidc/?logout=backchannel'));
  assert.equal(result.now, 'https://photos.box.example/i/oidc/?logout=backchannel');
});

test('a release that drops the endpoint clears it', async () => {
  const result = await update('https://photos.box.example/api/oauth/backchannel-logout', release());
  assert.deepEqual(result.writes, [['youeye-app-immich', null]]);
  const noSso = await update('https://photos.box.example/api/oauth/backchannel-logout', release(undefined));
  assert.deepEqual(noSso.writes, [['youeye-app-immich', null]]);
});

test('a release with the URI the client has writes nothing (no journal step)', async () => {
  const result = await update('https://photos.box.example/api/oauth/backchannel-logout', release('/api/oauth/backchannel-logout'));
  assert.equal(result.change, null);
  assert.deepEqual(result.writes, []);
  assert.equal((await update(null, release())).change, null);
});

test('an app without a YouEye ID client is left alone: sign-in off, never set up, or the client gone', async () => {
  assert.equal((await update(undefined, release('/logout'))).change, null, 'no client');
  assert.equal((await update(null, release('/logout'), { ...meta, enableSSO: false })).change, null, 'sign-in off');
  assert.equal((await update(null, release('/logout'), { ...meta, ssoClientId: undefined as unknown as string })).change, null);
  // The slug is the client id on records that have no ssoClientId.
  const bySlug = await update(null, release('/logout'), { ...meta, ssoClientId: '', ssoSlug: 'youeye-app-immich' } as typeof meta);
  assert.equal(bySlug.now, 'https://photos.box.example/logout');
  assert.equal(releaseBackchannelLogoutUri(release('/x'), meta), 'https://photos.box.example/x');
});

test('the updater sets the URI as one journal step before the new release starts; the preflight keeps the old one', () => {
  const updater = readFileSync(join(SRC, 'lib/market/updater.ts'), 'utf8');
  const step = updater.indexOf('transaction.mutate(SSO_BACKCHANNEL_STEP');
  assert.ok(step > 0);
  assert.ok(step < updater.indexOf("transaction.mutate('apply-generated-configuration'"), 'before the configuration and the start');
  assert.ok(step < updater.indexOf('const waitHealthy'), 'before the health checks a rollback follows');
  assert.match(updater, /backchannelLogoutChange\(preflight\.ssoBackchannel, manifest, installMeta\)/);
  assert.equal(SSO_BACKCHANNEL_STEP, 'set-sso-backchannel-logout');
  const source = readFileSync(join(SRC, 'lib/market/update-provider.ts'), 'utf8');
  assert.match(source, /ssoBackchannel: await import\('\.\/update-sso'\)\.then\(\(\{ ssoBackchannelBefore \}\) => ssoBackchannelBefore\(metadata\)\)/);
  // Restored with the other values the update wrote, before the data and containers.
  const provider = source.slice(source.indexOf('async restore(record: AppUpdateRecord)'));
  assert.ok(provider.indexOf('restoreBackchannelLogout(record, plan.ssoBackchannel)') > provider.indexOf('await removeSetInputs(record)'));
  assert.ok(provider.indexOf('restoreBackchannelLogout(record, plan.ssoBackchannel)') < provider.indexOf('await this.bootFence(record, true)'));
});

function identityProvider(client: { client_secret: string; redirect_uris: string[] } | null) {
  const written: Array<[string, string | null]> = [];
  const created: Array<Record<string, unknown>> = [];
  const identity = loadSource('lib/identity/provider.ts', (name) => {
    if (name === 'crypto') return crypto;
    if (name === './config') return { getIdentityConfig: async () => ({ domain: 'box.example' }) };
    if (name === './store') return {
      getClient: async () => client,
      setClientBackchannelLogoutUri: async (id: string, uri: string | null) => { written.push([id, uri]); },
      ensureClient: async (input: Record<string, unknown>) => { created.push(input); return { client_id: input.clientId, client_secret: 's' }; },
    };
    return {};
  });
  return { module: identity, written, created };
}

test('YouEye ID takes a query string in a Market app endpoint, and refuses credentials, fragments and other hosts', async () => {
  const client = { client_secret: 'secret', redirect_uris: ['https://rss.box.example/i/oidc/'] };
  const { module, written } = identityProvider(client);
  await module.setOAuthClientBackchannelLogout('youeye-app-freshrss', 'https://rss.box.example/i/oidc/?logout=backchannel');
  await module.setOAuthClientBackchannelLogout('youeye-app-freshrss', null);
  assert.deepEqual(written, [['youeye-app-freshrss', 'https://rss.box.example/i/oidc/?logout=backchannel'], ['youeye-app-freshrss', null]]);
  for (const uri of ['https://u:p@rss.box.example/logout', 'https://rss.box.example/logout#x', 'https://rss.example.org/logout',
    'https://other.box.example/logout', 'https://rss.box.example:8443/logout']) {
    await assert.rejects(module.setOAuthClientBackchannelLogout('youeye-app-freshrss', uri), /back-channel logout URI/i, uri);
  }
  // Only a Market app's endpoint may carry a query string.
  const ui = identityProvider({ client_secret: 'secret', redirect_uris: ['https://box.example/callback'] });
  await assert.rejects(ui.module.setOAuthClientBackchannelLogout('youeye-ui', 'https://box.example/logout?x=1'), /Invalid back-channel/);
  // A public client never gets one; an unknown client is an error.
  const pub = identityProvider({ client_secret: '', redirect_uris: ['https://rss.box.example/'] });
  await assert.rejects(pub.module.setOAuthClientBackchannelLogout('youeye-app-freshrss', 'https://rss.box.example/logout'), /Public clients/);
  await assert.rejects(identityProvider(null).module.setOAuthClientBackchannelLogout('youeye-app-x', null), /no client/);
  assert.deepEqual(written.length, 2);
});

test('an install (and a domain change) registers an endpoint with a query string', async () => {
  const { module, created } = identityProvider(null);
  await module.createOAuthClient({ clientId: 'youeye-app-freshrss', name: 'FreshRSS',
    redirectUris: ['https://rss.box.example/i/oidc/'], backchannelLogoutUri: 'https://rss.box.example/i/oidc/?logout=backchannel' });
  assert.equal(created[0].backchannelLogoutUri, 'https://rss.box.example/i/oidc/?logout=backchannel');
});

// Run: node --import tsx --test tests/platform-env-sso-issuer.spec.ts
// ${sso.issuer} and ${sso.discovery_url}: the internal issuer for an app's client, the public https one for a client
// with `sso.public_issuer`. ${identity.internal_url} and the browser's URLs are the same for both. And
// ${opens.wopi_host}, which only an office app has. And the AI values of an app whose AI Settings are on, for an update.
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadSource } from './fixtures/update-provider-harness';
import * as aiJobs from '../src/lib/market/ai-jobs';
import { aiSettingsOn, assertAIValues, updateConfigurationContext, updateEnvironment } from '../src/lib/market/update-configuration';
import * as registry from '../src/lib/market/app-format/variables';

function platformEnv() {
  return loadSource('lib/market/platform-env.ts', (name) => {
    if (/pointer/i.test(name)) throw new Error('YouEye AI is stopped');
    if (name === './ai-jobs') return aiJobs;
    if (name === '@/lib/updates/auto-settings') return { readPlatformTimezone: async () => 'UTC', timezoneWriteCount: () => 0 };
    if (name === '@/lib/settings') return { settingsService: { getAll: async () => ({ siteName: 'Cabin', domain: 'box.example', language: 'en' }) } };
    if (name === '@/lib/releases/installed-release') return { installedRelease: async () => ({ version: '0.10.0' }) };
    if (name === './engine-helpers') return { getContainerName: (appId: string) => `app-${appId}` };
    if (name === '@/lib/identity/provider') {
      return { getIdentityProviderConfig: async () => ({ name: 'Cabin ID', externalUrl: 'https://id.box.example', internalUrl: 'http://youeye-id.youeye:3002' }) };
    }
    if (name === '@/lib/identity/issuer') return { getAppInternalIdentityBase: (id: string) => id.startsWith('youeye-app-') ? 'http://id.youeye:3002' : null };
    if (name === '@/lib/incus/app-network') return { getAppBridgeGatewayIP: async () => '10.76.3.1', recordedAppNetwork: async () => ({ cidr: '10.76.3.0/24' }) };
    if (name === './app-format/variables') return registry;
    return {};
  });
}

const manifest = (publicIssuer?: boolean) => ({
  metadata: { name: 'SiYuan' }, containers: [{ name: 'main', primary: true, port: 6806 }],
  sso: { callback_path: '/api/system/oidc/callback', additional_callbacks: [], admin_group: 'admin',
    ...(publicIssuer === undefined ? {} : { public_issuer: publicIssuer }) },
});
const client = { clientId: 'youeye-app-siyuan', clientSecret: 'secret', slug: 'youeye-app-siyuan' };

test('an app client\'s ${sso.issuer} and ${sso.discovery_url}: internal by default, https with public_issuer', async () => {
  const env = platformEnv();
  const config = { appId: 'siyuan', subdomain: 'siyuan', domain: 'box.example' };
  for (const kind of [undefined, false]) {
    const ctx = await env.buildCanonicalContext(manifest(kind), config, client, undefined, undefined, true);
    assert.equal(ctx.sso.issuer, 'http://id.youeye:3002/application/o/youeye-app-siyuan/');
    assert.equal(ctx.sso.discovery_url, 'http://id.youeye:3002/application/o/youeye-app-siyuan/.well-known/openid-configuration');
    assert.equal(ctx.identity.internal_url, 'http://id.youeye:3002');
  }
  const strict = await env.buildCanonicalContext(manifest(true), config, client, undefined, undefined, true);
  assert.equal(strict.sso.issuer, 'https://id.box.example/application/o/youeye-app-siyuan/');
  assert.equal(strict.sso.discovery_url, 'https://id.box.example/application/o/youeye-app-siyuan/.well-known/openid-configuration');
  assert.equal(strict.identity.internal_url, 'http://id.youeye:3002', '${identity.internal_url} is unchanged');
  assert.equal(strict.sso.authorize_url, 'https://id.box.example/application/o/authorize');
  assert.equal(strict.sso.logout_url, 'https://id.box.example/application/o/youeye-app-siyuan/end-session/');
  assert.equal(strict.sso.callback_url, 'https://siyuan.box.example/api/system/oidc/callback');
  // Without a client (sign-in off) every client value is empty, as before.
  const off = await env.buildCanonicalContext(manifest(true), config, undefined, undefined, undefined, true);
  assert.equal(off.sso.issuer, '');
  assert.equal(off.sso.discovery_url, '');
});

test('an installed client\'s own issuer kind wins over the manifest\'s, so the app renders the issuer its tokens carry', async () => {
  const env = platformEnv();
  const config = { appId: 'siyuan', subdomain: 'siyuan', domain: 'box.example' };
  // A setup-file app keeps its client's kind through an update that flips `public_issuer` (update-sign-in.ts): a later
  // setup run (an address change) renders that kind, not the frozen manifest's.
  const keptInternal = await env.buildCanonicalContext(manifest(true), config, { ...client, publicIssuer: false }, undefined, undefined, true);
  assert.equal(keptInternal.sso.issuer, 'http://id.youeye:3002/application/o/youeye-app-siyuan/');
  const keptPublic = await env.buildCanonicalContext(manifest(false), config, { ...client, publicIssuer: true }, undefined, undefined, true);
  assert.equal(keptPublic.sso.issuer, 'https://id.box.example/application/o/youeye-app-siyuan/');
  assert.equal(keptPublic.sso.discovery_url, 'https://id.box.example/application/o/youeye-app-siyuan/.well-known/openid-configuration');
});

test('an office app learns the address Drive answers its server on; any other app has no such value', async () => {
  const env = platformEnv();
  const config = { appId: 'office', subdomain: 'office', domain: 'box.example' };
  const office = await env.buildCanonicalContext({ ...manifest(), opens: { wopi: { discovery: '/hosting/discovery' } } }, config, undefined, undefined, undefined, true);
  assert.deepEqual({ ...office.opens }, { wopi_host: '10.76.3.1' });
  assert.equal((await env.buildCanonicalContext(manifest(), config, undefined, undefined, undefined, true)).opens, undefined);
});

test('an update of an app with AI on takes every AI value from the box itself, also ones the app never had, with YouEye AI stopped', async () => {
  const env = platformEnv();
  const record = { aiConnection: { state: 'active' }, aiModels: { embedding: 'bge', image: 'default' } } as never;
  const old = { ...manifest(), env_mapping: { KEY: '${ai.api_key}', MODEL: '${ai.default_model}' }, containers: [{ name: 'main', primary: true, port: 80, environment: {} }] };
  const installed = { KEY: 'stored-key', MODEL: 'default' };
  // As the updater does: the stored key and the record, nothing else.
  const context = async (key: string | null) => updateConfigurationContext(old as never, { main: installed }, aiJobs.withAIModels(
    await env.buildCanonicalContext(old, { appId: 'chat', subdomain: 'chat', domain: 'box.example',
      ...(key ? { aiSettings: { enabled: true, runtimeCredential: key } } : {}) }, undefined, undefined, undefined, true), record),
  undefined, aiSettingsOn(record));
  const target = { ...old, env_mapping: { ...old.env_mapping, SMALL: '${ai.utility_model}', URL: '${ai.openai_base_url}',
    AUTH: 'Bearer ${ai.api_key}', IMAGES: '${ai.image_model}', SEARCH: '${ai.embedding_model}', VOICE: '${ai.tts_voice}' } };
  const ctx = await context('stored-key');
  assert.doesNotThrow(() => assertAIValues(old as never, target as never, ctx));
  assert.deepEqual(updateEnvironment(old.env_mapping, target.env_mapping, installed, ctx), { ...installed, SMALL: 'utility',
    URL: 'http://10.76.3.1:3003/v1', AUTH: 'Bearer stored-key', IMAGES: 'default', SEARCH: 'bge', VOICE: '' });
  // The key can't be read: refused before the app is stopped. A release that adds only a job goes on.
  const lost = await context(null);
  assert.throws(() => assertAIValues(old as never, target as never, lost), /unavailable/);
  assert.doesNotThrow(() => assertAIValues(old as never,
    { ...old, env_mapping: { ...old.env_mapping, IMAGES: '${ai.image_model}' } } as never, lost));
});

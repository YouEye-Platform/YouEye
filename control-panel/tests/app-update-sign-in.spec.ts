// Run: node --import tsx --test tests/app-update-sign-in.spec.ts
// An app update and the YouEye ID sign-in its new release asks for (update-sign-in.ts): a release that adds `sso:` to
// an app installed without it gives the app its client, binding, CA bundle and doorway as journaled steps; one whose
// sign-in needs a setup file keeps it off; a release that sets or clears `sso.public_issuer` changes the client's
// issuer kind. A rollback undoes what the journal names, and nothing else.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { loadSource } from './fixtures/update-provider-harness';
import { resolveUpdateTemplate, updateConfigurationContext, updateEnvironment, withSignInOff } from '../src/lib/market/update-configuration';
import type { AppManifest } from '../src/lib/market/types';

const SRC = join(import.meta.dirname, '../src');
const TRUST_PATH = '/etc/youeye/trust/ca-bundle.crt';

/** The module over a fake identity store, admission store, trust staging and Incus. */
function fixture(options: { bindFails?: boolean; removeFails?: boolean; devices?: Record<string, Record<string, string>> } = {}) {
  const clients = new Map<string, { client_id: string; client_secret: string; public_issuer: boolean; input?: Record<string, unknown> }>();
  const bindings: Array<{ appId: string; clientId: string; host: string }> = [];
  const staged = new Set<string>();
  const effects: string[] = [];
  const instances = new Map<string, { devices: Record<string, Record<string, string>>; config: Record<string, string> }>([
    ['app-siyuan', { devices: structuredClone(options.devices ?? {}), config: {} }],
    ['app-siyuan-worker', { devices: {}, config: {} }],
  ]);
  const appDirectory = (appId: string) => `/var/lib/youeye/apps/${appId}`;
  const modules: Record<string, unknown> = {
    '@/lib/identity/store': {
      getClient: async (id: string) => clients.get(id) ?? null,
      setClientPublicIssuer: async (id: string, value: boolean) => { effects.push(`issuer ${id} ${value}`); clients.get(id)!.public_issuer = value; },
    },
    '@/lib/identity/provider': {
      createOAuthClient: async (input: Record<string, unknown>) => {
        const id = input.clientId as string;
        clients.set(id, { client_id: id, client_secret: 'minted', public_issuer: input.publicIssuer === true, input });
        effects.push(`create ${id}`);
        return { clientId: id, clientSecret: 'minted' };
      },
      removeOAuthClient: async (id: string) => {
        if (options.removeFails) throw new Error('identity database unreachable');
        effects.push(`remove ${id}`);
        clients.delete(id);
        // The binding goes with its client (as when sign-in is turned off).
        for (let i = bindings.length - 1; i >= 0; i--) if (bindings[i].clientId === id) bindings.splice(i, 1);
      },
    },
    '@/lib/admission/store': {
      ensureAppAdmission: async (input: { appId: string; clientId: string; routes: Array<{ host: string }> }) => {
        if (options.bindFails) throw new Error('admission refused');
        bindings.push({ appId: input.appId, clientId: input.clientId, host: input.routes[0].host });
      },
    },
    'fs/promises': { access: async (path: string) => { if (![...staged].some((id) => path === `${appDirectory(id)}/trust/ca-bundle.crt`)) throw Object.assign(new Error('not staged'), { code: 'ENOENT' }); } },
    './caddy-ca': {
      caddyTrustAppDirectory: appDirectory,
      stageCaddyTrustBundle: async (appId: string) => { staged.add(appId); effects.push(`stage ${appId}`); return { hostPath: `${appDirectory(appId)}/trust/ca-bundle.crt`, containerPath: TRUST_PATH }; },
      removeCaddyTrustBundle: async (appId: string) => { staged.delete(appId); effects.push(`unstage ${appId}`); },
      isManagedTrustMount: (appId: string, device: Record<string, string>) => device.type === 'disk'
        && device.source === `${appDirectory(appId)}/trust` && device.path === '/etc/youeye/trust',
    },
    '@/lib/incus/server': {
      incusRequest: async (method: string, path: string, body?: { devices: Record<string, Record<string, string>> }) => {
        const name = decodeURIComponent(path.split('/').at(-1)!);
        const instance = instances.get(name);
        if (!instance) return { type: 'error', error: 'not found' };
        if (method === 'GET') return { type: 'sync', metadata: structuredClone(instance) };
        effects.push(`PUT ${name}`);
        instance.devices = body!.devices;
        return { type: 'sync' };
      },
    },
    '@/lib/incus/operations': { waitForIncusOperation: async () => {} },
    '@/lib/incus/app-network': {
      removeSystemProxyServiceDevices: async (appId: string, names: string[]) => { effects.push(`close ${appId} ${names.join(',')}`); },
      appEgressOptionsOf: (record: { enableSSO?: boolean; hasSSO?: boolean; databaseMode?: string }) =>
        ({ needsSharedDb: record.databaseMode === 'shared', needsSSO: record.hasSSO ?? record.enableSSO ?? false, needsAI: false }),
      prepareAppEgressAcl: async (appId: string, egress: { needsSSO: boolean; needsSharedDb: boolean }) => {
        effects.push(`acl ${appId} sso=${egress.needsSSO} shared-db=${egress.needsSharedDb}`);
        return `ye-app-${appId}-egress`;
      },
    },
  };
  const signIn = loadSource('lib/market/update-sign-in.ts', (name) => {
    if (!(name in modules)) throw new Error(`Unexpected dependency ${name}`);
    return modules[name];
  });
  return { signIn, io: signIn.updateSignInIO, clients, bindings, staged, effects, instances };
}

const sso = (extra: Record<string, unknown> = {}) => ({
  callback_path: '/api/system/oidc/callback', additional_callbacks: ['/${app.path}/cb', 'siyuan://oidc'], admin_group: 'admin', ...extra,
});
const manifest = (extra: Record<string, unknown> = {}) => ({
  metadata: { name: 'SiYuan' }, containers: [{ name: 'main', primary: true, type: 'oci' }], setups: [], sso: sso(extra),
}) as unknown as AppManifest;
const meta = { appId: 'siyuan', subdomain: 'notes', domain: 'Box.Example' };

test('which update gives the app sign-in: a release adding sso: to an app without a client, whose sign-in needs no setup file', () => {
  const { signIn } = fixture();
  const target = { sso: sso(), setups: [] };
  assert.equal(signIn.updateAddsSignIn({}, target, {}), true);
  assert.equal(signIn.updateAddsSignIn({}, target, { enableSSO: false }), true);
  // The installed release had sso: already (sign-in turned off, or never on): the owner's choice stays.
  assert.equal(signIn.updateAddsSignIn({ sso: sso() }, target, {}), false);
  // Already signing in (the owner set it up some other way): nothing new.
  assert.equal(signIn.updateAddsSignIn({}, target, { enableSSO: true }), false);
  // A sign-in that needs setup/sso.yaml stays off: the owner turns it on in Settings → Apps.
  assert.equal(signIn.updateAddsSignIn({}, { sso: sso(), setups: [{ for: 'sso', file: 'setup/sso.yaml' }] }, {}), false);
  assert.equal(signIn.updateAddsSignIn({}, { sso: undefined, setups: [] }, {}), false);
});

test('the client the update makes is the one an install makes, bound to the app; a failed binding leaves no client', async () => {
  const f = fixture();
  const client = await f.signIn.createUpdateSsoClient(manifest({ public_issuer: true, backchannel_logout_path: '/logout' }), meta,
    (callback: string) => callback.replace('${app.path}', 'x'), f.io);
  assert.deepEqual({ ...client }, { clientId: 'youeye-app-siyuan', clientSecret: 'minted', slug: 'youeye-app-siyuan',
    callbackUrl: 'https://notes.Box.Example/api/system/oidc/callback' });
  const input = f.clients.get('youeye-app-siyuan')!.input!;
  assert.equal(JSON.stringify(input.redirectUris), JSON.stringify(['https://notes.Box.Example/api/system/oidc/callback',
    'https://notes.Box.Example/x/cb', 'siyuan://oidc']));
  assert.equal(JSON.stringify(input.scopes), JSON.stringify(['openid', 'profile', 'email', 'groups']));
  assert.equal(input.backchannelLogoutUri, 'https://notes.Box.Example/logout');
  assert.equal(input.publicIssuer, true);
  assert.equal(f.clients.get('youeye-app-siyuan')!.public_issuer, true);
  assert.equal(JSON.stringify(f.bindings), JSON.stringify([{ appId: 'siyuan', clientId: 'youeye-app-siyuan', host: 'notes.box.example' }]));
  // Without public_issuer: the internal issuer, as before.
  const plain = fixture();
  await plain.signIn.createUpdateSsoClient(manifest(), meta, (c: string) => c, plain.io);
  assert.equal(plain.clients.get('youeye-app-siyuan')!.public_issuer, false);

  const refused = fixture({ bindFails: true });
  await assert.rejects(refused.signIn.createUpdateSsoClient(manifest(), meta, (c: string) => c, refused.io), /admission refused/);
  assert.equal(refused.clients.size, 0, 'the client goes again when its binding fails');
});

test('the bundle\'s mount is added to a stopped container once, and a device YouEye did not make is refused', async () => {
  const f = fixture();
  await f.signIn.attachUpdateTrust('siyuan', ['app-siyuan', 'app-siyuan-worker'], f.io);
  for (const name of ['app-siyuan', 'app-siyuan-worker']) {
    assert.equal(JSON.stringify(f.instances.get(name)!.devices['youeye-trust']), JSON.stringify({
      type: 'disk', source: '/var/lib/youeye/apps/siyuan/trust', path: '/etc/youeye/trust', readonly: 'true', shift: 'true' }));
  }
  // Again (a retried step), or a container that has the install's mount under another name: nothing written.
  await f.signIn.attachUpdateTrust('siyuan', ['app-siyuan'], f.io);
  assert.deepEqual(f.effects, ['PUT app-siyuan', 'PUT app-siyuan-worker']);
  const installed = fixture({ devices: { volume2: { type: 'disk', source: '/var/lib/youeye/apps/siyuan/trust', path: '/etc/youeye/trust', readonly: 'true' } } });
  await installed.signIn.attachUpdateTrust('siyuan', ['app-siyuan'], installed.io);
  assert.deepEqual(installed.effects, []);
  const foreign = fixture({ devices: { 'youeye-trust': { type: 'disk', source: '/srv/other', path: '/mnt' } } });
  await assert.rejects(foreign.signIn.attachUpdateTrust('siyuan', ['app-siyuan'], foreign.io), /did not make/);
  await assert.rejects(f.signIn.attachUpdateTrust('siyuan', ['app-gone'], f.io), /could not be read/);
});

test('the CA variables point at the bundle unless the manifest sets them', () => {
  const { signIn } = fixture();
  const env = signIn.withTrustVariables({ A: '1', NODE_EXTRA_CA_CERTS: '/own.pem', SSL_CERT_FILE: '' }, ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE'], TRUST_PATH);
  assert.deepEqual({ ...env }, { A: '1', NODE_EXTRA_CA_CERTS: '/own.pem', SSL_CERT_FILE: TRUST_PATH, REQUESTS_CA_BUNDLE: TRUST_PATH });
  // A value the image or an old install left, not the manifest's: replaced.
  assert.equal(signIn.withTrustVariables({ SSL_CERT_FILE: '/image.pem' }, [], TRUST_PATH).SSL_CERT_FILE, TRUST_PATH);
});

test('the issuer kind follows the release; a client without the field (an old plan) or no client is left alone', () => {
  const { signIn } = fixture();
  const before = { clientId: 'youeye-app-siyuan', publicIssuer: false };
  assert.deepEqual({ ...signIn.issuerKindChange(before, manifest({ public_issuer: true })) },
    { clientId: 'youeye-app-siyuan', before: false, next: true });
  assert.deepEqual({ ...signIn.issuerKindChange({ ...before, publicIssuer: true }, manifest()) },
    { clientId: 'youeye-app-siyuan', before: true, next: false });
  assert.equal(signIn.issuerKindChange(before, manifest()), null);
  assert.equal(signIn.issuerKindChange({ clientId: 'youeye-app-siyuan' }, manifest({ public_issuer: true })), null);
  assert.equal(signIn.issuerKindChange(null, manifest({ public_issuer: true })), null);
  assert.equal(signIn.issuerKindChange(before, { sso: undefined, setups: [] }), null);
  // An app whose sign-in a setup file configures keeps its kind: the update does not run that file again.
  const withSetup = { ...manifest({ public_issuer: true }), setups: [{ for: 'sso', file: 'setup/sso.yaml' }] } as unknown as AppManifest;
  assert.equal(signIn.issuerKindChange(before, withSetup), null);
});

test('a rollback removes the client (and its binding) and the bundle its update made, and nothing it did not', async () => {
  const f = fixture();
  await f.signIn.createUpdateSsoClient(manifest(), meta, (c: string) => c, f.io);
  await f.signIn.stageUpdateTrust('siyuan', f.io);
  const steps = (...ids: string[]) => ({ appId: 'siyuan', steps: ids.map((id) => ({ id })) });
  // The install record from before the update (the recovery plan's): no sign-in, a shared database.
  const oldRecord = { appId: 'siyuan', enableSSO: false, hasSSO: false, databaseMode: 'shared', containers: [{ containerName: 'app-siyuan' }] };
  // A journal that never named the steps (a release without sign-in): nothing is touched.
  assert.deepEqual(await f.signIn.restoreUpdateSignIn(steps('write-short-names'), null, oldRecord, f.io), { undone: [], failed: [] });
  assert.equal(f.clients.size, 1);
  const result = await f.signIn.restoreUpdateSignIn(
    steps('create-sso-client', 'stage-identity-trust', 'attach-identity-trust', 'open-identity-path'), null, oldRecord, f.io);
  assert.equal(JSON.stringify(result), JSON.stringify({ undone: ['the YouEye ID client', 'the CA bundle', 'the identity doorway'], failed: [] }));
  assert.equal(f.clients.size, 0);
  assert.equal(f.bindings.length, 0);
  assert.equal(f.staged.size, 0);
  // The doorway goes, and the egress rule is written from the record from before the update (its shared database
  // too), without the path to YouEye ID; no container is read.
  assert.deepEqual(f.effects.slice(-2), ['close siyuan identity-proxy', 'acl siyuan sso=false shared-db=true']);
  // Again (a second recovery pass): nothing left to remove, nothing fails.
  assert.equal(JSON.stringify(await f.signIn.restoreUpdateSignIn(steps('create-sso-client'), null, oldRecord, f.io)), JSON.stringify({ undone: [], failed: [] }));

  // One part failing does not stop the others.
  const stuck = fixture({ removeFails: true });
  await stuck.signIn.createUpdateSsoClient(manifest(), meta, (c: string) => c, stuck.io);
  await stuck.signIn.stageUpdateTrust('siyuan', stuck.io);
  const partial = await stuck.signIn.restoreUpdateSignIn(steps('create-sso-client', 'stage-identity-trust'), null, oldRecord, stuck.io);
  assert.equal(JSON.stringify(partial), JSON.stringify({ undone: ['the CA bundle'], failed: ['the YouEye ID client'] }));
});

test('a rollback gives the client the issuer kind it had, unless the client is gone', async (t) => {
  const f = fixture();
  await f.signIn.createUpdateSsoClient(manifest(), meta, (c: string) => c, f.io);
  const change = f.signIn.issuerKindChange({ clientId: 'youeye-app-siyuan', publicIssuer: false }, manifest({ public_issuer: true }));
  await f.signIn.applyIssuerKindChange(change, f.io);
  assert.equal(f.clients.get('youeye-app-siyuan')!.public_issuer, true);
  const record = { appId: 'siyuan', steps: [{ id: 'set-sso-issuer' }] };
  const before = { clientId: 'youeye-app-siyuan', publicIssuer: false };
  assert.deepEqual([...(await f.signIn.restoreUpdateSignIn(record, before, null, f.io)).undone], ['the issuer kind']);
  assert.equal(f.clients.get('youeye-app-siyuan')!.public_issuer, false);
  // A record made before this feature has no issuer step. With an issuer step, a missing prior value blocks recovery.
  const oldRecord = { appId: 'siyuan', steps: [] };
  assert.deepEqual([...(await f.signIn.restoreUpdateSignIn(oldRecord, { clientId: 'youeye-app-siyuan' }, null, f.io)).failed], []);
  t.mock.method(console, 'warn', () => {});
  assert.deepEqual([...(await f.signIn.restoreUpdateSignIn(record, { clientId: 'youeye-app-siyuan' }, null, f.io)).failed], ['the issuer kind']);
  f.clients.clear();
  assert.deepEqual([...(await f.signIn.restoreUpdateSignIn(record, before, null, f.io)).undone], []);
  assert.deepEqual(f.effects.filter((e) => e.startsWith('issuer')), ['issuer youeye-app-siyuan true', 'issuer youeye-app-siyuan false']);
});

test('${sso.issuer} and ${sso.discovery_url} render fresh from the client; other sign-in values stay as installed', () => {
  const old = { containers: [{ name: 'main', primary: true, environment: {} }],
    env_mapping: { ISSUER: '${sso.issuer}', DISCOVERY: '${sso.discovery_url}', ID: '${sso.client_id}' } } as unknown as AppManifest;
  const installed = { ISSUER: 'http://id.youeye:3002/application/o/youeye-app-siyuan/',
    DISCOVERY: 'http://id.youeye:3002/application/o/youeye-app-siyuan/.well-known/openid-configuration', ID: 'youeye-app-siyuan' };
  // The release sets public_issuer: the canonical context (from the client) has the https issuer.
  const canonical = { sso: { client_id: 'youeye-app-siyuan', issuer: 'https://id.box.example/application/o/youeye-app-siyuan/',
    discovery_url: 'https://id.box.example/application/o/youeye-app-siyuan/.well-known/openid-configuration' } };
  const context = updateConfigurationContext(old, { main: installed }, canonical as never);
  assert.equal(context.sso?.issuer, canonical.sso.issuer, 'the derived values are not taken back from the old environment');
  const next = updateEnvironment(old.env_mapping!, { ...old.env_mapping!, NEW_ISSUER: '${sso.issuer}' }, installed, context);
  assert.deepEqual(next, { ISSUER: canonical.sso.issuer, DISCOVERY: canonical.sso.discovery_url, ID: 'youeye-app-siyuan',
    NEW_ISSUER: canonical.sso.issuer });
  // Sign-in off (no client): the installed values stay as they are, never refused.
  const off = updateConfigurationContext(old, { main: { ISSUER: '', DISCOVERY: '' } }, { sso: { client_id: '', issuer: '', discovery_url: '' } } as never);
  assert.deepEqual(updateEnvironment({ ISSUER: '${sso.issuer}' }, { ISSUER: '${sso.issuer}' }, { ISSUER: '' }, off), { ISSUER: '' });
});

test('an app with sign-in off after the update renders the release\'s ${sso.*} values empty; other credentials are still refused', () => {
  const empty = { sso: { client_id: '', client_secret: '', issuer: '' }, database: { password: '' } };
  // A release that adds sso: to an app whose sign-in needs a setup file, or a variable from sso: to an app with it off.
  const off = withSignInOff(empty as never);
  assert.deepEqual(updateEnvironment({}, { OIDC_ID: '${sso.client_id}', OIDC_ISSUER: '${sso.issuer}', PLAIN: 'x' }, {}, off),
    { OIDC_ID: '', OIDC_ISSUER: '', PLAIN: 'x' });
  assert.throws(() => resolveUpdateTemplate('${database.password}', off), /unavailable/);
  // Sign-in on (the context has no off mark): an empty client value is a missing credential, refused as before.
  assert.throws(() => resolveUpdateTemplate('${sso.client_secret}', empty as never), /unavailable/);
  assert.equal((empty as Record<string, unknown>).signInOff, undefined, 'the input context is not changed');
});

test('the updater makes each step after checking it, before the new release starts, and records sign-in in the app\'s record', () => {
  const updater = readFileSync(join(SRC, 'lib/market/updater.ts'), 'utf8');
  const at = (needle: string) => {
    const index = updater.indexOf(needle);
    assert.ok(index > 0, needle);
    return index;
  };
  // A client that exists is refused before the journal names the step (its rollback removes what the step names).
  assert.ok(at('if (await updateSignInIO.client(appClientId(appId)))') < at('transaction.mutate(SSO_CLIENT_STEP'));
  // A bundle that is staged is used as it is: only one this update stages is removed by its rollback.
  assert.ok(at('if (!await updateSignInIO.trustStaged(appId))') < at('transaction.mutate(IDENTITY_TRUST_STEP'));
  const order = ['transaction.mutate(SSO_CLIENT_STEP', 'transaction.mutate(IDENTITY_TRUST_STEP',
    'transaction.mutate(ATTACH_IDENTITY_TRUST_STEP', 'transaction.mutate(OPEN_IDENTITY_PATH_STEP',
    'transaction.mutate(SSO_ISSUER_STEP', "transaction.mutate('apply-generated-configuration'", 'first-start-',
    "transaction.mutate('publish-install-metadata'"].map(at);
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  // The context of the release's values has the new client; the configuration gets the bundle's path.
  assert.match(updater, /ctx = \{ \.\.\.ctx, sso: \(await buildCanonicalContext\(manifest, canonicalConfig, client,/);
  // The values start from the installed client's own issuer kind; a kind this update changes renders them again
  // before the configuration is written.
  assert.match(updater, /let ctx = await buildCanonicalContext\(\s+manifest, canonicalConfig, installedClient,/);
  assert.ok(at('transaction.mutate(SSO_ISSUER_STEP') < at('{ ...installedClient, publicIssuer: issuerChange.next }'));
  assert.ok(at('{ ...installedClient, publicIssuer: issuerChange.next }') < at("transaction.mutate('apply-generated-configuration'"));
  // Only the derived values are replaced; the others may come from the installed environment.
  assert.match(updater, /sso: \{ \.\.\.ctx\.sso, issuer: fresh\?\.issuer \?\? '', discovery_url: fresh\?\.discovery_url \?\? '' \}/);
  assert.match(updater, /applyConfiguration\(transaction\.record\(\), manifest, ctx, imageEnvironments,\s+trustBundle \? \{ trustBundle \} : \{\}\)/);
  // An app with sign-in off before and after: the release's sso values are empty.
  assert.match(updater, /if \(!installMeta\.enableSSO && !addsSignIn\) ctx = withSignInOff\(ctx\);/);
  // The record, as the sign-in switch writes it.
  const record = updater.slice(at('if (signInClient) {'), at("transaction.mutate('publish-install-metadata'"));
  for (const field of ['enableSSO = true', 'hasSSO = true', 'ssoSlug = signInClient.slug', 'ssoClientId = signInClient.clientId', "'youeye-id'", 'ssoEntryUrl']) {
    assert.ok(record.includes(field), field);
  }
  assert.match(updater, /if \(result\.success && signInClient && installMeta\.ssoEntryUrl\) \{[\s\S]{0,200}pushSsoEntryUrlToUI/);
  // Both the issuer and the back-channel address are restored before rollback can finish.
  const provider = readFileSync(join(SRC, 'lib/market/update-provider.ts'), 'utf8');
  assert.ok(provider.indexOf('restoreUpdateSignIn(record, plan.ssoBackchannel, plan.metadata)') < provider.indexOf('restoreBackchannelLogout(record, plan.ssoBackchannel)'));
  assert.match(provider, /if \(trustBundle && spec\.type === 'oci'\) env = withTrustVariables\(env, Object\.keys\(declared\), trustBundle\);/);
});

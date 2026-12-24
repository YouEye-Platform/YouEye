import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import ts from 'typescript';
import { containerOrder } from './fixtures/update-provider-harness';
import { generatedSecretNames } from '../src/lib/market/manifest-secrets';
import { setInputNames } from '../src/lib/market/app-inputs';
import { loadSource } from './fixtures/update-provider-harness';
import { withRealOperations } from './fixtures/update-provider-harness';
import { AppUpdateJournalStore, updateResourceKey, type UpdateResource } from '../src/lib/market/update-journal';
import { AppUpdateTransaction } from '../src/lib/market/update-transaction';
import { updateDigest } from '../src/lib/market/update-workspace';

function fixture() {
  const id = '12345678-1234-4234-8234-123456789abc';
  const original = {
    name: 'app-fixture', profiles: ['fixture'],
    config: { 'image.id': 'old', 'volatile.base_image': 'old-image', 'volatile.eth0.hwaddr': '10:66:6a:00:00:01' },
    devices: { data: { type: 'disk', source: 'fixture-data', path: '/data' },
      eth0: { type: 'nic', hwaddr: '10:00:00:00:00:01' } },
    expanded_devices: { data: { type: 'disk', source: 'fixture-data', path: '/data' },
      eth0: { type: 'nic', hwaddr: '10:00:00:00:00:01' },
      ingress: { type: 'proxy', listen: 'tcp:0.0.0.0:8080' } },
  };
  const instances = new Map<string, any>([[original.name, structuredClone(original)]]);
  const effects: string[] = [];
  const record = { id, appId: 'fixture', phase: 'recovering', originalRunning: { 'app-fixture': true },
    steps: [{ id: 'initialize-recovery-plan', state: 'complete' }, { phase: 'applying' }],
    resources: [{ kind: 'container', scope: 'incus', name: original.name }],
    checkpoints: [{ method: 'runtime-copy', resource: original.name, reference: 'retained' }] };
  const metadata: Record<string, any> = { installedVersion: '1.0.0',
    containers: [{ name: 'main', containerName: 'app-fixture', type: 'oci', primary: true }] };
  // What the install record holds now (the update may have written it); restore() saves into `saved`.
  const current: { value: Record<string, any> } = { value: metadata };
  const saved: Record<string, any>[] = [];
  const removedSecrets: string[] = [];
  const removedInputs: string[] = [];
  // The app's YouEye ID client as the identity store holds it; `restoredUris` records what a rollback wrote.
  const clients = new Map<string, { backchannel_logout_uri: string | null; public_issuer?: boolean }>([
    ['youeye-app-fixture', { backchannel_logout_uri: 'https://fixture.box.example/new-logout' }]]);
  const restoredUris: Array<[string, string | null]> = [];
  const updateSso = loadSource('lib/market/update-sso.ts', (name) => {
    if (name !== '@/lib/identity/store') throw new Error(`Unexpected dependency ${name}`);
    return {
      getClient: async (id: string) => clients.get(id) ?? null,
      setClientBackchannelLogoutUri: async (id: string, uri: string | null) => {
        failOnce('logout');
        restoredUris.push([id, uri]);
        clients.get(id)!.backchannel_logout_uri = uri;
      },
    };
  });
  const bindings = new Set(clients.keys());
  const signInState = { trust: false, doorway: false };
  const failures = new Set<string>();
  const failOnce = (part: string) => {
    if (failures.delete(part)) throw new Error(`temporary ${part} failure`);
  };
  const signIn = loadSource('lib/market/update-sign-in.ts', (name) => {
    if (name === '@/lib/identity/store') return {
      getClient: async (id: string) => clients.get(id) ?? null,
      setClientPublicIssuer: async (id: string, publicIssuer: boolean) => {
        failOnce('issuer');
        clients.get(id)!.public_issuer = publicIssuer;
      },
    };
    if (name === '@/lib/identity/provider') return {
      removeOAuthClient: async (id: string) => {
        failOnce('client');
        clients.delete(id);
        bindings.delete(id);
        failOnce('client-reply');
      },
    };
    if (name === './caddy-ca') return {
      removeCaddyTrustBundle: async () => { failOnce('trust'); signInState.trust = false; },
    };
    if (name === '@/lib/incus/app-network') return {
      removeSystemProxyServiceDevices: async () => { signInState.doorway = false; },
      appEgressOptionsOf: () => ({}),
      prepareAppEgressAcl: async () => { failOnce('doorway'); },
    };
    return {};
  });
  const output = ts.transpileModule(readFileSync(join(import.meta.dirname, '../src/lib/market/update-provider.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports: any = {};
  new Function('require', 'exports', output)(withRealOperations((name: string): any => {
    if (name === '@/lib/incus/server') return { incusRequest: async (method: string, url: string, body?: any) => {
      const key = decodeURIComponent(url.split('/').at(-1)!);
      if (method === 'GET') return instances.has(key)
        ? { type: 'sync', metadata: structuredClone(instances.get(key)) } : { type: 'error', error_code: 404 };
      effects.push(`${method} ${url}`);
      if (method === 'POST' && url === '/1.0/instances') {
        const source = instances.get(body.source.source);
        const copy = { ...structuredClone(source), name: body.name, config: body.config, devices: body.devices };
        copy.expanded_devices = { ...source.expanded_devices, ...body.devices };
        instances.set(body.name, copy);
      } else if (method === 'PUT') {
        const current = instances.get(key);
        instances.set(key, { ...current, ...body,
          expanded_devices: { ingress: original.expanded_devices.ingress, ...body.devices } });
      } else if (method === 'POST') {
        instances.set(body.name, { ...instances.get(key), name: body.name });
        instances.delete(key);
      }
      return { type: 'sync' };
    } };
    if (name === '@/lib/incus/snapshot') return {
      containerState: async () => 'Stopped',
      stopContainer: async () => {}, stopTimeoutSec: () => 60,
      deleteInstance: async (name: string) => { effects.push(`DELETE ${name}`); instances.delete(name); },
      buildRollbackCopyRequest: (source: string, name: string) => ({ name, source: { type: 'copy', source } }),
    };
    if (name === '@/lib/apps/container-order') return containerOrder();
    if (name === './update-journal') return { updateResourceKey: (r: any) => r.name };
    if (name === './metadata') return { readInstallMetadata: async () => current.value,
      saveInstallMetadata: async (value: Record<string, any>) => {
        current.value = structuredClone(value);
        saved.push(current.value);
      } };
    if (name === './manifest-secrets') return { removeGeneratedSecrets: async (r: any) => {
      const names = generatedSecretNames(r);
      removedSecrets.push(...names.map((n) => `${r.appId}/${n}`));
      return names;
    } };
    if (name === './app-inputs') return { removeSetInputs: async (r: any) => {
      const names = setInputNames(r);
      removedInputs.push(...names.map((n) => `${r.appId}/${n}`));
      return names;
    } };
    if (name === './update-sso') return updateSso;
    if (name === './update-sign-in') return signIn;
    if (name === './update-workspace') return { updateDigest };
    if (name === './install-tracker') return { describeErrorChainForLog: (error: Error) => error.message };
    if (name === './installed-apps') return { restoreInstalledAppUpdateState: async () => {} };
    if (name === './ui-manifest-sync') return { syncAppManifestObjectToUI: async () => {} };
    return {};
  }), exports);
  const provider = new exports.IncusAppUpdateProvider();
  provider.load = () => ({ instances: [original], metadata, installed: {}, manifest: {} });
  provider.ingress = provider.bootFence = async () => {};
  provider.postgres = async () => undefined;
  return { id, original, instances, effects, provider, record, metadata, current, saved, removedSecrets, removedInputs,
    clients, bindings, restoredUris, failures, signIn, signInState };
}

test('stopped runtime checkpoints disable local and profile NIC/proxy identities while preserving disks', async () => {
  const f = fixture();
  await f.provider.copyRuntime(f.record, 'app-fixture', 'retained', 'app-fixture');
  const copy = f.instances.get('retained');
  assert.deepEqual(copy.devices.eth0, { type: 'none' });
  assert.deepEqual(copy.devices.ingress, { type: 'none' });
  assert.deepEqual(copy.devices.data, f.original.devices.data);
  assert.deepEqual(f.instances.get('app-fixture'), f.original);
});

test('recovery isolates an owned retained copy and restores canonical devices and profiles', async () => {
  const f = fixture();
  f.instances.set('retained', { ...structuredClone(f.original), name: 'retained',
    config: { ...f.original.config, 'user.youeye.update_operation': f.id, 'user.youeye.update_source': 'app-fixture' } });
  await f.provider.restore(f.record);
  assert.deepEqual(f.instances.get('retained').devices.eth0, { type: 'none' });
  assert.deepEqual(f.instances.get('retained').devices.ingress, { type: 'none' });
  assert.deepEqual(f.instances.get('app-fixture').devices, f.original.devices);
  assert.deepEqual(f.instances.get('app-fixture').profiles, f.original.profiles);
  // The restored container has the original MAC address.
  assert.equal(f.instances.get('app-fixture').config['volatile.eth0.hwaddr'], '10:66:6a:00:00:01');
});

test('recovery refuses foreign retained copies before detaching devices or deleting canonical runtime', async () => {
  const f = fixture();
  f.instances.set('retained', { ...structuredClone(f.original), name: 'retained',
    config: { ...f.original.config, 'user.youeye.update_operation': 'foreign' } });
  await assert.rejects(f.provider.restore(f.record), /identity mismatch/);
  assert.deepEqual(f.effects, []);
});

test('a rollback deletes only the secrets its update generated and restores the shown credentials', async () => {
  const f = fixture();
  f.instances.set('retained', { ...structuredClone(f.original), name: 'retained',
    config: { ...f.original.config, 'user.youeye.update_operation': f.id, 'user.youeye.update_source': 'app-fixture' } });
  // The update generated admin_password (completed) and started session_key (intent only: it may or may not exist).
  f.record.steps.push({ id: 'generate-secret-admin_password', phase: 'applying', state: 'completed' } as any,
    { id: 'generate-secret-session_key', phase: 'applying', state: 'intent' } as any,
    // And the value given with the update for a new input (only names the app had no value for are ever journaled).
    { id: 'set-input-client_secret', phase: 'applying', state: 'completed' } as any,
    { id: 'apply-generated-configuration', phase: 'applying', state: 'intent' } as any);
  // It had also written the new release's credentials into the record before it failed.
  f.current.value = { ...f.metadata, installedVersion: '2.0.0',
    credentials: [{ label: 'Administrator', username: 'admin', passwordSecret: 'admin_password' }] };
  await f.provider.restore(f.record);
  assert.deepEqual(f.removedSecrets, ['fixture/admin_password', 'fixture/session_key']);
  assert.deepEqual(f.removedInputs, ['fixture/client_secret']);
  const restored = f.saved.at(-1)!;
  assert.equal(restored.installedVersion, '1.0.0');
  assert.equal(Object.hasOwn(restored, 'credentials'), false, 'the release before had none: none are shown again');
});

test('a rollback of an update that added a shared folder unmounts it and leaves no record naming it', async () => {
  const f = fixture();
  f.instances.set('retained', { ...structuredClone(f.original), name: 'retained',
    config: { ...f.original.config, 'user.youeye.update_operation': f.id, 'user.youeye.update_source': 'app-fixture' } });
  const own = { appId: 'fixture', pool: 'default', name: 'ye-app-fixture-main-data', logicalName: 'data',
    containerName: 'app-fixture', containerPath: '/data', type: 'data', readOnly: false, backup: true };
  f.metadata.storageVolumes = [own];
  // The update mounted ye-shared-media at /media (its attach step) and recorded it (publish-install-metadata), then failed.
  const canonical = f.instances.get('app-fixture');
  canonical.devices = { ...canonical.devices, 'shared-media': { type: 'disk', pool: 'default', source: 'ye-shared-media', path: '/media' } };
  f.record.steps.push({ id: 'ensure-shared-folders', phase: 'applying', state: 'completed' } as any,
    { id: 'change-folder-mounts-0', phase: 'applying', state: 'completed' } as any);
  f.current.value = { ...f.metadata, installedVersion: '2.0.0', sharedFolders: ['media'], storageVolumes: [own,
    { appId: 'fixture', pool: 'default', name: 'ye-shared-media', logicalName: 'media', containerName: 'app-fixture',
      containerPath: '/media', type: 'media', sharedGroup: 'media', readOnly: false, backup: true }] };
  await f.provider.restore(f.record);
  assert.deepEqual(f.instances.get('app-fixture').devices, f.original.devices, 'the shared folder is no longer mounted');
  const restored = f.saved.at(-1)!;
  assert.deepEqual(restored.storageVolumes, [own], 'the record names only what is mounted');
  assert.equal(Object.hasOwn(restored, 'sharedFolders'), false, 'the release before used no shared folder');
  assert.ok(f.effects.every((effect) => !/storage-pools/.test(effect)), 'the folder itself stays (household storage)');
});

test('a rollback of an update that put the whole space where a folder was mounts the folder again', async () => {
  const f = fixture();
  const folder = { type: 'disk', pool: 'default', source: 'ye-shared-media/media/movies', path: '/media', readonly: 'true' };
  f.original.devices = { ...f.original.devices, volume1: folder };
  f.instances.set('retained', { ...structuredClone(f.original), name: 'retained',
    config: { ...f.original.config, 'user.youeye.update_operation': f.id, 'user.youeye.update_source': 'app-fixture' } });
  const mount = { appId: 'fixture', pool: 'default', name: 'ye-shared-media', containerName: 'app-fixture', containerPath: '/media',
    type: 'media', sharedGroup: 'media', backup: true };
  const before = { ...mount, logicalName: 'folder-movies', readOnly: true, sourcePath: 'media/movies' };
  f.metadata.storageVolumes = [before];
  f.metadata.sharedFolders = ['media'];
  const canonical = f.instances.get('app-fixture');
  const { volume1: _dropped, ...rest } = structuredClone(f.original.devices);
  canonical.devices = { ...rest, 'shared-media': { type: 'disk', pool: 'default', source: 'ye-shared-media', path: '/media' } };
  f.record.steps.push({ id: 'change-folder-mounts-0', phase: 'applying', state: 'completed' } as any);
  f.current.value = { ...f.metadata, installedVersion: '2.0.0', storageVolumes: [{ ...mount, logicalName: 'media', readOnly: false }] };
  await f.provider.restore(f.record);
  assert.deepEqual(f.instances.get('app-fixture').devices, f.original.devices);
  assert.deepEqual(f.instances.get('app-fixture').devices.volume1, folder);
  assert.deepEqual(f.saved.at(-1)!.storageVolumes, [before]);
});

test('a rollback of an app that had credentials shows the ones it had', async () => {
  const f = fixture();
  f.instances.set('retained', { ...structuredClone(f.original), name: 'retained',
    config: { ...f.original.config, 'user.youeye.update_operation': f.id, 'user.youeye.update_source': 'app-fixture' } });
  f.metadata.credentials = [{ label: 'Admin', username: 'root', passwordSecret: 'root_password' }];
  f.current.value = { ...f.metadata, installedVersion: '2.0.0',
    credentials: [{ label: 'Administrator', username: 'admin', passwordSecret: 'api_key' }] };
  await f.provider.restore(f.record);
  assert.deepEqual(f.removedSecrets, [], 'an update that generated nothing deletes nothing');
  assert.deepEqual(f.removedInputs, [], 'an update given no values deletes none');
  assert.deepEqual(f.saved.at(-1)!.credentials, [{ label: 'Admin', username: 'root', passwordSecret: 'root_password' }]);
});

test('a rollback gives the YouEye ID client the back-channel logout URI it had before the update', async () => {
  for (const before of ['https://fixture.box.example/old-logout', null]) {
    const f = fixture();
    f.instances.set('retained', { ...structuredClone(f.original), name: 'retained',
      config: { ...f.original.config, 'user.youeye.update_operation': f.id, 'user.youeye.update_source': 'app-fixture' } });
    const load = f.provider.load;
    f.provider.load = () => ({ ...load(), ssoBackchannel: { clientId: 'youeye-app-fixture', uri: before } });
    // The update set the new release's URI, then its health check failed.
    f.record.steps.push({ id: 'set-sso-backchannel-logout', phase: 'applying', state: 'completed' } as any,
      { id: 'first-start-0', phase: 'applying', state: 'completed' } as any);
    await f.provider.restore(f.record);
    assert.deepEqual(f.restoredUris, [['youeye-app-fixture', before]]);
    assert.equal(f.clients.get('youeye-app-fixture')!.backchannel_logout_uri, before);
  }
});

test('a rollback leaves the client alone when its update did not set the URI, or the plan predates it', async () => {
  const f = fixture();
  f.instances.set('retained', { ...structuredClone(f.original), name: 'retained',
    config: { ...f.original.config, 'user.youeye.update_operation': f.id, 'user.youeye.update_source': 'app-fixture' } });
  const load = f.provider.load;
  f.provider.load = () => ({ ...load(), ssoBackchannel: { clientId: 'youeye-app-fixture', uri: null } });
  await f.provider.restore(f.record);
  // An older plan (no ssoBackchannel) with the step named cannot know the old value: nothing is written.
  f.provider.load = load;
  f.record.steps.push({ id: 'set-sso-backchannel-logout', phase: 'applying', state: 'intent' } as any);
  await f.provider.restore(f.record);
  // Sign-in turned off meanwhile: the client is gone and stays gone.
  f.clients.delete('youeye-app-fixture');
  f.provider.load = () => ({ ...load(), ssoBackchannel: { clientId: 'youeye-app-fixture', uri: 'https://fixture.box.example/old' } });
  await f.provider.restore(f.record);
  assert.deepEqual(f.restoredUris, []);
});

test('a late rollback retries the old logout URI even after it has restored the existing client’s issuer', async (t) => {
  const f = fixture();
  const clientId = 'youeye-app-fixture';
  const oldUri = 'https://fixture.box.example/old';
  const client = f.clients.get(clientId)!;
  client.public_issuer = true;
  const load = f.provider.load;
  f.provider.load = () => ({ ...load(), ssoBackchannel: { clientId, uri: oldUri, publicIssuer: false } });
  t.mock.method(console, 'warn', () => {});
  f.failures.add('logout');
  const recovery = lateUpdate(t, f, ['set-sso-issuer', 'set-sso-backchannel-logout']);

  await assert.rejects(recovery.recover(), /Could not undo the back-channel logout address/);
  assert.equal(recovery.store.read(recovery.id).rollbackVerifiedAt, undefined);
  assert.equal(recovery.store.isReserved(recovery.app), true);
  assert.deepEqual(recovery.completion, []);
  assert.equal(client.public_issuer, false);
  assert.deepEqual(f.restoredUris, []);

  await recovery.recover();
  assert.deepEqual(f.restoredUris, [[clientId, oldUri]]);
  assert.equal(client.backchannel_logout_uri, oldUri);
  assert.ok(recovery.store.read(recovery.id).rollbackVerifiedAt);
  assert.equal(recovery.store.isReserved(recovery.app), false);
  assert.deepEqual(recovery.completion, ['reopen', 'cleanup']);
});

/** Start recovery from a durable receipt, as after the updater process has exited. Incus and service effects use
 * the fixture's adapters; the journal, reservation and the provider's restore/verify code are real. */
function lateUpdate(t: TestContext, f: ReturnType<typeof fixture>, steps: string[], interruptedAt = 'publish-provenance') {
  const directory = mkdtempSync(join(tmpdir(), 'app-sign-in-rollback-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = new AppUpdateJournalStore(directory);
  const app: UpdateResource = { kind: 'app', scope: 'market', name: 'fixture', ownerAppId: 'fixture', mutable: false };
  const metadata: UpdateResource = { ...app, kind: 'metadata', mutable: true };
  const plan = Buffer.from(JSON.stringify(f.metadata));
  const digest = updateDigest(plan);
  const lease = store.create({ appId: 'fixture', resources: [app, metadata], originalRunning: {},
    source: { manifestSHA256: 'a'.repeat(64), artifactSHA256: [] },
    target: { manifestSHA256: 'b'.repeat(64), artifactSHA256: [] },
    metadataBeforeSHA256: digest });
  const { id } = lease.snapshot();
  try {
    lease.intent('initialize-recovery-plan');
    lease.complete('initialize-recovery-plan');
    lease.transition('quiescing');
    lease.transition('checkpointing');
    lease.checkpoint({ method: 'scoped-metadata', reference: 'plan', sha256: digest,
      resource: updateResourceKey(metadata), verifiedAt: new Date().toISOString() });
    lease.transition('prepared');
    lease.transition('applying');
    for (const step of steps) {
      lease.intent(step);
      lease.complete(step);
    }
    if (interruptedAt.startsWith('publish-')) lease.transition('verifying');
    if (interruptedAt === 'publish-provenance') {
      lease.intent('publish-install-metadata');
      lease.complete('publish-install-metadata');
    }
    lease.intent(interruptedAt);
  } finally {
    lease.release();
  }
  f.provider.workspace = () => ({ get: () => plan });
  const completion: string[] = [];
  f.provider.reopen = async () => { completion.push('reopen'); };
  f.provider.cleanup = async () => { completion.push('cleanup'); };
  const recover = async () => {
    const reopened = new AppUpdateJournalStore(directory);
    await reopened.withExecutor(id, resumed => new AppUpdateTransaction(resumed, f.provider).recover());
  };
  return { store, app, id, completion, recover };
}

for (const published of [true, false]) {
  test(`sign-in metadata is restored after a late update failure (publish acknowledged: ${published})`, async (t) => {
    const f = fixture();
    f.metadata.enableSSO = false;
    f.metadata.selectedIntegrations = ['old-choice'];
    f.current.value = { ...f.metadata, installedVersion: '2.0.0', enableSSO: true, hasSSO: true,
      ssoSlug: 'youeye-app-fixture', ssoClientId: 'youeye-app-fixture', ssoEntryUrl: '/sign-in',
      selectedIntegrations: ['current-choice', 'youeye-id'], publicAccess: true };
    const target = { sso: { callback_path: '/callback' }, setups: [] };
    assert.equal(f.signIn.updateAddsSignIn({}, target, f.current.value), false);
    const recovery = lateUpdate(t, f, ['create-sso-client'], published ? 'publish-provenance' : 'publish-install-metadata');

    await recovery.recover();

    assert.equal(f.current.value.installedVersion, '1.0.0');
    assert.equal(f.current.value.enableSSO, false);
    for (const key of ['hasSSO', 'ssoSlug', 'ssoClientId', 'ssoEntryUrl']) {
      assert.equal(Object.hasOwn(f.current.value, key), false, key);
    }
    assert.deepEqual(f.current.value.selectedIntegrations, ['current-choice']);
    assert.equal(f.current.value.publicAccess, true);
    assert.equal(f.clients.has('youeye-app-fixture'), false);
    assert.equal(f.signIn.updateAddsSignIn({}, target, f.current.value), true, 'a new attempt can add sign-in');
    assert.equal(recovery.store.isReserved(recovery.app), false);
  });
}

test('recovery cleans up an unacknowledged client creation and can retry after a lost delete reply', async (t) => {
  const f = fixture();
  t.mock.method(console, 'warn', () => {});
  const clientId = 'youeye-app-fixture';
  // The newly created client and its binding landed, but creation was never acknowledged in the journal.
  const recovery = lateUpdate(t, f, [], 'create-sso-client');
  f.failures.add('client-reply');

  await assert.rejects(recovery.recover(), /Could not undo the YouEye ID client/);
  assert.equal(recovery.store.read(recovery.id).rollbackVerifiedAt, undefined);
  assert.equal(f.clients.has(clientId), false);
  assert.equal(f.bindings.has(clientId), false);

  await recovery.recover();
  assert.ok(recovery.store.read(recovery.id).rollbackVerifiedAt);
  assert.equal(recovery.store.isReserved(recovery.app), false);
});

for (const part of ['issuer', 'client', 'trust', 'doorway']) {
  test(`recovery keeps the journal and retries a failed sign-in undo (${part})`, async (t) => {
    const f = fixture();
    t.mock.method(console, 'warn', () => {});
    const clientId = 'youeye-app-fixture';
    const issuerChange = part === 'issuer';
    const client = f.clients.get(clientId)!;
    const load = f.provider.load;
    f.provider.load = () => ({ ...load(), ssoBackchannel: { clientId, publicIssuer: false } });
    client.public_issuer = true;
    if (!issuerChange) Object.assign(f.signInState, { trust: true, doorway: true });
    f.failures.add(part);
    const recovery = lateUpdate(t, f, issuerChange
      ? ['set-sso-issuer']
      : ['create-sso-client', 'stage-identity-trust', 'open-identity-path']);

    await assert.rejects(recovery.recover(), /Could not undo/);
    const pending = recovery.store.read(recovery.id);
    assert.equal(pending.phase, 'recovery_required');
    assert.equal(pending.rollbackVerifiedAt, undefined);
    assert.equal(pending.checkpoints.length, 1);
    assert.equal(recovery.store.isReserved(recovery.app), true);
    assert.deepEqual(recovery.completion, []);
    if (issuerChange) assert.equal(client.public_issuer, true);
    else {
      assert.equal(f.clients.has(clientId), part === 'client');
      assert.equal(f.signInState.trust, part === 'trust');
      assert.equal(f.signInState.doorway, false);
    }

    await recovery.recover();

    assert.ok(recovery.store.read(recovery.id).rollbackVerifiedAt);
    assert.equal(recovery.store.isReserved(recovery.app), false);
    assert.deepEqual(recovery.completion, ['reopen', 'cleanup']);
    if (issuerChange) assert.equal(client.public_issuer, false);
    else {
      assert.equal(f.clients.has(clientId), false);
      assert.deepEqual(f.signInState, { trust: false, doorway: false });
    }
  });
}

test('removal retries an unpublished sign-in client cleanup before discarding its recovery plan', async (t) => {
  const f = fixture();
  t.mock.method(console, 'warn', () => {});
  const record = { ...f.record, originalRunning: {}, removalRequestedAt: new Date().toISOString(),
    steps: [...f.record.steps, { id: 'create-sso-client', state: 'intent', phase: 'applying' }] };
  let retired = false;
  f.provider.workspace = () => ({ remove() { retired = true; } });
  f.failures.add('client');

  await assert.rejects(f.provider.cleanup(record), /Could not undo the YouEye ID client/);
  assert.equal(retired, false);
  assert.equal(f.clients.has('youeye-app-fixture'), true);

  await f.provider.cleanup(record);
  assert.equal(f.clients.has('youeye-app-fixture'), false);
  assert.equal(f.bindings.has('youeye-app-fixture'), false);
  assert.equal(retired, true);
});

test('removal uses only the matching rollback root and a keep during cleanup saves the last copy', async () => {
  const f = fixture();
  f.metadata.installationId = f.id;
  const name = f.original.name;
  const reference = 'ye-rollback-123456781234-0';
  Object.assign(f.original.config, { 'user.youeye.app_id': 'fixture', 'user.youeye.installation_id': f.id });
  f.instances.set(reference, { ...structuredClone(f.original), name: reference, config: { ...f.original.config,
    'user.youeye.update_operation': f.id, 'user.youeye.update_source': name } });
  f.instances.delete(name);
  Object.assign(f.record.checkpoints[0], { reference, sha256: updateDigest(JSON.stringify([null, name, f.id])) });
  await assert.rejects(f.provider.missingRemovalRoots(f.record, 'other'), /does not match/);
  const copy = f.instances.get(reference);
  copy.config['user.youeye.update_source'] = 'other';
  await assert.rejects(f.provider.missingRemovalRoots(f.record, f.id), /identity mismatch/);
  copy.config['user.youeye.update_source'] = name;
  const roots = await f.provider.missingRemovalRoots(f.record, f.id);
  assert.equal(roots.get(name), reference);
  let retired = false;
  f.provider.workspace = () => ({ remove() { retired = true; } });
  f.provider.noProviderEffects = () => false;
  await f.provider.cleanup(f.record, { roots, keep: async () => true });
  assert.equal(retired, false);
  assert.ok(f.instances.has(reference));
  f.record.steps.push({ id: 'remove-checkpoints', state: 'intent' });
  assert.equal((await f.provider.missingRemovalRoots(f.record, f.id)).get(name), reference);
  await f.provider.cleanup(f.record, { roots, keep: async () => false });
  assert.ok(!f.instances.has(reference));
  assert.equal(retired, true);
});

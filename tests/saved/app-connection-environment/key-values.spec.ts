/**
 * An app's new service key reaches its own values: a variable a connection sets over one of them keeps the
 * connection's value, and the new one goes under it, so the next disconnect gives the app its current key. The real key
 * operation (control-panel/src/lib/apps/service-credential-operations.ts) over an Incus kept in memory.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import * as runtime from '../../../control-panel/src/lib/apps/service-credential-runtime';
import * as variables from '../../../control-panel/src/lib/market/variables';
import { ownEnvironment } from '../../../control-panel/src/lib/bridges/environment-base';
import { loadSource } from '../../../control-panel/tests/fixtures/update-provider-harness';

function box(config: Record<string, string>, { loses = '' } = {}) {
  const patches: Array<Record<string, string>> = [];
  const metadata = { appId: 'demo', installedVersion: '1.0.0', lifecycleState: 'active', serviceCredentialState: 'ready',
    subdomain: 'demo', domain: 'home.example', containers: [{ name: 'main', containerName: 'app-demo' }] };
  const manifest = { metadata: { id: 'demo' }, configFiles: [], secrets: [], env_mapping: {},
    containers: [{ name: 'main', type: 'oci', environment: { API_TOKEN: '${youeye.app_token}', SECOND_TOKEN: '${youeye.app_token}', PLAIN: 'fixed' } }] };
  const mocks: Record<string, unknown> = {
    '../market/update-admission': { withAppLifecycle: async (_app: string, work: () => unknown) => work() },
    '../market/metadata': { readInstallMetadata: async () => structuredClone(metadata), saveInstallMetadata: async () => {} },
    '../market/frozen-manifest': { readFrozenUpdateManifest: async () => manifest },
    '../market/engine-helpers': { getContainerName: () => 'app-demo' },
    '../market/platform-env': { buildCanonicalContext: async (...args: unknown[]) => ({ youeye: { app_token: args[4] }, app: { id: 'demo' } }) },
    '../market/variables': variables,
    '../incus/app-network': { withAppNetworkOperationLock: async (_app: string, _operation: string, work: () => unknown) => work() },
    '../maintenance/container-maintenance': { beginContainerMaintenance: () => ({ containers: ['app-demo'], isHeld: () => true, markFailed() {}, release() {} }) },
    './service-credential-runtime': runtime,
    './service-credential-store': { appServiceCredentials: { recoverAbandonedOperation: async () => {}, status: async () => ({ revision: 2, status: 'active' }) } },
    './service-credential-lifecycle': { runAppCredentialLifecycle: async (_app: string, _operation: unknown, _store: unknown, deps: { writeRuntime(secret: string): Promise<void> }) => {
      await deps.writeRuntime('token-new');
    } },
    '../incus/server': { incusRequest: async (method: string, _url: string, body?: { config: Record<string, string> }) => {
      if (method === 'PATCH') { patches.push(body!.config); Object.assign(config, body!.config); if (loses) delete config[loses]; }
      return { type: 'sync', metadata: { config: structuredClone(config) } };
    } },
    '../bridges/manager': { refreshScopedConnections: async () => {} },
  };
  const operations = loadSource('lib/apps/service-credential-operations.ts', (name) => mocks[name] ?? {});
  return { config, patches, rotate: () => operations.operateAppCredential('demo', { action: 'rotate', expectedRevision: 2 }) };
}

test('a new key goes under the value a connection sets, and into the app\'s other values', async () => {
  const b = box({ 'environment.API_TOKEN': 'of-the-connection', 'user.youeye.bridge-env-base.API_TOKEN': '"token-old"',
    'environment.SECOND_TOKEN': 'token-old', 'environment.PLAIN': 'fixed' });
  await b.rotate();
  assert.equal(b.config['environment.API_TOKEN'], 'of-the-connection');
  assert.deepEqual(b.patches, [{ 'user.youeye.bridge-env-base.API_TOKEN': '"token-new"', 'environment.SECOND_TOKEN': 'token-new' }]);
  assert.deepEqual(ownEnvironment(b.config), { API_TOKEN: 'token-new', SECOND_TOKEN: 'token-new', PLAIN: 'fixed' }, 'what a disconnect gives back');
});

test('without a connection the key is written as before, and a value that did not arrive is refused', async () => {
  const b = box({ 'environment.API_TOKEN': 'token-old' });
  await b.rotate();
  assert.deepEqual(b.patches, [{ 'environment.API_TOKEN': 'token-new', 'environment.SECOND_TOKEN': 'token-new' }]);
  await assert.rejects(box({}, { loses: 'environment.SECOND_TOKEN' }).rotate(), /Runtime configuration mismatch/);
});

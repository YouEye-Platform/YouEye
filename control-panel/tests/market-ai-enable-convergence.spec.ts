import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import * as containerOrder from '../src/lib/apps/container-order';
import * as environmentBase from '../src/lib/bridges/environment-base';
import * as aiJobs from '../src/lib/market/ai-jobs';
import * as refusal from '../src/lib/market/managed-ai-refusal';
import * as updateConfiguration from '../src/lib/market/update-configuration';
import * as modelJobs from '../src/lib/pointer/model-jobs';

interface Options { credential?: string | null; failEnvironment?: boolean; failRestart?: boolean; keyOn?: boolean;
  meta?: Record<string, unknown> }
function fixture({ credential = 'protected-existing-key', failEnvironment = false, failRestart = false, keyOn = false,
  meta: changes = {} }: Options = {}) {
  const effects: Array<{ name: string; value?: any }> = [];
  const actor = { id: 'owner', name: 'Owner', isAdmin: true };
  const installation: any = { externalInstallationId: 'original-install', state: keyOn ? 'active' : 'disabled',
    routingOwner: { id: 'pointer-owner', externalSubject: actor.id, state: 'active' },
    selectedGroup: { id: 'original-group', name: 'Original' }, credential: { preview: 'redacted' },
    pointer: { installationId: 'pointer-install', instanceId: 'original-instance' }, drift: { codes: [] } };
  const meta: any = { appId: 'fixture', subdomain: 'fixture', domain: 'example.test',
    enabled: true, desiredState: 'running', containers: [{ name: 'main', containerName: 'app-fixture', type: 'oci' }],
    aiConnection: { externalInstallationId: 'original-install', modelGroupId: 'original-group' }, ...changes };
  const manifest = { capabilities: { ai_api: true }, configFiles: [], containers: [{ name: 'main', type: 'oci', primary: true, environment: {} }],
    env_mapping: { OPENAI_API_KEY: '${ai.api_key}', TASK_MODEL_EXTERNAL: '${ai.utility_model}' } };
  const mocks: Record<string, any> = {
    './metadata': { readInstallMetadata: async () => meta, saveInstallMetadata: async () => effects.push({ name: 'save' }) },
    './frozen-manifest': { readInstalledAppManifest: async () => manifest },
    './platform-env': { buildCanonicalContext: async (_m: any, config: any) => {
      assert.equal(config.aiSettings.runtimeCredential, credential);
      return { ai: { api_key: credential, utility_model: 'utility' } };
    }, resolveEnvMapping: () => ({ OPENAI_API_KEY: credential, TASK_MODEL_EXTERNAL: 'utility' }) },
    './update-admission': { withAppLifecycle: async (_id: string, run: () => any) => run() },
    '@/lib/infrastructure/secrets': { readAppSecret: async () => credential },
    './app-inputs': { readAppInputs: async () => ({}) },
    '@/lib/pointer/managed-apps': { readPointerManagedApp: async () => ({ ...installation }),
      readPointerModelKinds: async () => null,
      listPointerActorGroups: async () => [{ id: 'original-group', enabledModelCount: 1, status: 'available' }],
      setPointerManagedAppEnabled: async (id: string, enabled: boolean) => {
        assert.equal(id, 'original-install');
        effects.push({ name: enabled ? 'enable' : 'disable' });
        installation.state = enabled ? 'active' : 'disabled';
        return { ...installation };
      } },
    '@/lib/incus/app-network': { appReachOf: () => ({}), getAppBridgeGatewayIP: async () => '10.0.0.1',
      addSystemProxyDevices: async () => {}, getSystemServices: async () => [], applyAppEgressAcl: async () => {} },
    '@/lib/incus/server': { incusRequest: async (method: string, _path: string, value: any) => {
      if (method === 'GET') return { metadata: { config: {} } };
      effects.push({ name: 'environment', value }); return failEnvironment ? { type: 'error' } : {};
    } },
    '@/lib/infrastructure/oci-deployer': { restartContainerAndWait: async (name: string) => {
      effects.push({ name: 'restart', value: name });
      if (failRestart) throw new Error('did not stop');
    } },
    '@/lib/apps/container-order': containerOrder,
    './update-configuration': updateConfiguration,
    '../bridges/environment-base': environmentBase, './ai-jobs': aiJobs, './managed-ai-refusal': refusal, '../pointer/model-jobs': modelJobs,
  };
  const exports: any = {};
  const source = readFileSync(path.join(process.env.CONTROL_PANEL_ROOT || process.cwd(), 'src/lib/market/managed-ai.ts'), 'utf8');
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText, { exports, console: { error() {}, warn() {} }, require(name: string) {
    return mocks[name] ?? {};
  } });
  return { effects, meta, run: () => exports.enableManagedAI('fixture', actor, 'original-group'),
    off: () => exports.disableManagedAI('fixture', actor), status: () => exports.getManagedAIStatus('fixture', actor) };
}
test('existing enable turns the key on, then reapplies the utility mapping, and preserves installation/instance', async () => {
  const f = fixture(); const connection = await f.run();
  assert.equal(connection.externalInstallationId, 'original-install');
  assert.equal(connection.pointerInstanceId, 'original-instance');
  assert.equal(connection.state, 'active');
  assert.deepEqual(f.effects.map(x => x.name), ['enable', 'environment', 'restart', 'save']);
  assert.equal(f.effects[1].value.config['environment.TASK_MODEL_EXTERNAL'], 'utility');
  assert.equal(f.effects[1].value.config['environment.OPENAI_API_KEY'], 'protected-existing-key');
});
test('missing protected credential refuses enable without replacement or runtime effects', async () => {
  const f = fixture({ credential: null }); await assert.rejects(f.run(), /credential needs recovery/);
  assert.deepEqual(f.effects, []);
});
const names = (f: { effects: Array<{ name: string; value?: any }> }) => f.effects.map(x => x.name === 'restart' ? `restart ${x.value}` : x.name);

test('an enable that fails after the key went on turns it off again and reports the failure', async () => {
  const f = fixture({ failEnvironment: true });
  await assert.rejects(f.run(), /environment could not be updated/);
  // Its earlier values are written again.
  assert.deepEqual(names(f), ['enable', 'environment', 'disable', 'environment']);
  const restart = fixture({ failRestart: true });
  await assert.rejects(restart.run(), /did not stop/);
  assert.deepEqual(names(restart), ['enable', 'environment', 'restart app-fixture', 'disable', 'environment', 'restart app-fixture']);
  // Asked again while AI is on: a failure leaves it on.
  const on = fixture({ failEnvironment: true, keyOn: true });
  await assert.rejects(on.run(), /environment could not be updated/);
  assert.deepEqual(names(on), ['enable', 'environment', 'environment']);
});

const three = [{ name: 'main', containerName: 'app-fixture', type: 'oci', primary: true },
  { name: 'postgres', containerName: 'app-fixture-postgres', type: 'oci', role: 'database' },
  { name: 'redis', containerName: 'app-fixture-redis', type: 'oci', role: 'cache' }];

test('AI off: the key goes off, then the app restarts, its database first; what it had stays in its environment', async () => {
  const f = fixture({ keyOn: true, meta: { containers: three } });
  const answer = await f.off();
  assert.deepEqual(names(f), ['disable', 'save', 'restart app-fixture-postgres', 'restart app-fixture-redis', 'restart app-fixture']);
  assert.equal(answer.connection.state, 'disabled');
  assert.equal(answer.restartFailed, undefined);
});

test('a stopped app is not started by AI turned on or off', async () => {
  for (const meta of [{ desiredState: 'stopped' }, { enabled: false }]) {
    const f = fixture({ keyOn: true, meta });
    await f.off(); await f.run();
    assert.deepEqual(names(f), ['disable', 'save', 'enable', 'environment', 'save']);
  }
});

test('a restart that fails after AI went off keeps it off and says so', async () => {
  const f = fixture({ keyOn: true, failRestart: true });
  const answer = await f.off();
  assert.equal(answer.restartFailed, true);
  assert.equal(answer.connection.state, 'disabled');
  assert.deepEqual(names(f), ['disable', 'save', 'restart app-fixture']);
});

test('AI an admin turned off is remembered through reads and forgotten once it is on again', async () => {
  const f = fixture({ keyOn: true });
  await f.off();
  assert.equal(f.meta.aiConnection.turnedOff, true);
  await f.status();
  assert.equal(f.meta.aiConnection.turnedOff, true);
  await f.run();
  assert.equal('turnedOff' in f.meta.aiConnection, false);
});

test('the page says what a restart is for', () => {
  const read = (file: string) => readFileSync(path.join(process.env.CONTROL_PANEL_ROOT || process.cwd(), file), 'utf8');
  const page = read('src/components/settings-shell/apps-client.tsx');
  assert.match(page, /body\.restartFailed === true\) setRestartNeeded\(true\)/);
  for (const language of ['en', 'ru', 'es', 'de', 'fr']) {
    const messages = JSON.parse(read(`messages/${language}.json`)).settingsApps;
    for (const key of ['aiSwitchRestarts', 'aiOffRestartNeeded']) assert.match(messages[key], /\{app\}/, `${language}: ${key}`);
  }
});

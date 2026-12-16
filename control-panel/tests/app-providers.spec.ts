/**
 * App providers: an installed app that serves AI models (`provides: - type: ai-models`) is a provider in the YouEye AI
 * of everyone it lets in. The record the Control Panel sends (its address, key, state and people), and a pass against
 * a fake Pointer over HTTP: install, access, stop, uninstall, an older Pointer and a YouEye ID that does not answer.
 */
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import type { AdmissionPolicy, AdmissionPrincipal } from '../../shared/admission';
import {
  cut, desiredAppProvider, pointerAppProviders, reconcileAppProviders, requestAppProviderReconcile,
  resetAppProviderStateForTest, type AppProviderBody, type AppProviderDeps,
} from '../src/lib/pointer/app-providers';
import type { AppManifest, InstallMetadata } from '../src/lib/market/types';
import { appFixture } from './fixtures/app-format';

const OWNER = '00000000-0000-4000-8000-000000000001';
const ANNA = '00000000-0000-4000-8000-000000000002';
const BORIS = '00000000-0000-4000-8000-000000000003';
const GONE = '00000000-0000-4000-8000-000000000004';
const FAMILY = '00000000-0000-4000-8000-0000000000f1';

const users = [
  { id: OWNER, name: 'Olga', username: 'olga', is_active: true },
  { id: ANNA, name: '', username: 'anna', is_active: true },
  { id: BORIS, name: 'Boris', username: 'boris', is_active: true },
  { id: GONE, name: 'Gone', username: 'gone', is_active: false },
];
const principals: AdmissionPrincipal[] = [
  { id: OWNER, active: true, deleted: false, groupIds: [], uiUserId: null },
  { id: ANNA, active: true, deleted: false, groupIds: [FAMILY], uiUserId: null },
  { id: BORIS, active: true, deleted: false, groupIds: [], uiUserId: null },
  { id: GONE, active: false, deleted: false, groupIds: [FAMILY], uiUserId: null },
];
function policy(changes: Partial<AdmissionPolicy> = {}): AdmissionPolicy {
  return {
    schemaVersion: 1, appId: 'ollama', installationId: '00000000-0000-4000-8000-0000000000a1', ownerId: OWNER,
    mode: 'all_users', userIds: [], groupIds: [], revision: 1, state: 'ready', publicAccess: false,
    createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', ...changes,
  };
}

const ollama = appFixture({
  id: 'ollama', name: 'Ollama', port: 11434, provides: [{ type: 'ai-models', port: 11434 }], requires: { youeye: '>=0.10.0' },
});
const litellm = appFixture({
  id: 'litellm', name: 'LiteLLM', port: 4000, provides: [{ type: 'ai-models', port: 4000 }], requires: { youeye: '>=0.10.0' },
  env: { LITELLM_MASTER_KEY: '${secret.master_key}' }, secrets: { master_key: { length: 40 } }, api_key: { secret: 'master_key' },
});

const facts = (manifest: AppManifest, changes: Partial<Parameters<typeof desiredAppProvider>[0]> = {}) => ({
  appId: manifest.metadata.id, manifest, meta: {}, address: '10.20.0.5', policy: policy(), principals, users, ...changes,
});

test('a keyless app: its address and port, no key, running, every active person it lets in', () => {
  assert.deepEqual(desiredAppProvider(facts(ollama)), {
    name: 'Ollama', icon: null,
    provider: { api: 'openai-chat', base_url: 'http://10.20.0.5:11434/v1' },
    state: 'running',
    people: [{ sub: OWNER, name: 'Olga' }, { sub: ANNA, name: 'anna' }, { sub: BORIS, name: 'Boris' }],
  });
});

test("a keyed app sends its api_key secret, and the dashboard's icon path", () => {
  const body = desiredAppProvider(facts({ ...litellm, metadata: { ...litellm.metadata, iconUrl: '/api/market/image?source=official&app=litellm' } },
    { appId: 'litellm', key: 'fixture-master-key' }));
  assert.deepEqual(body.provider, { api: 'openai-chat', base_url: 'http://10.20.0.5:4000/v1', key: 'fixture-master-key' });
  assert.equal(body.icon, '/api/market/image?source=official&app=litellm');
  // Anything else as an icon is left out rather than refused by Pointer.
  assert.equal(desiredAppProvider(facts({ ...ollama, metadata: { ...ollama.metadata, iconUrl: 'javascript:alert(1)' } })).icon, null);
  // An installed app's manifest is rebuilt from its frozen source, which names only the picture's file: the address
  // comes from the app's registration.
  const registered = '/api/market/image?source=custom-1&file=h%2Ffiles%2F69eaed38.svg';
  assert.equal(desiredAppProvider(facts({ ...litellm, metadata: { ...litellm.metadata, iconUrl: 'icon.svg' } }, { icon: registered })).icon, registered);
  assert.equal(desiredAppProvider(facts({ ...litellm, metadata: { ...litellm.metadata, iconUrl: 'icon.svg' } })).icon, null);
});

test("the name is the app's name on this box (the install dialog's), else the manifest's", () => {
  assert.equal(desiredAppProvider(facts(ollama, { name: 'Our models' })).name, 'Our models');
  assert.equal(desiredAppProvider(facts(ollama, { name: '  Our models ' })).name, 'Our models');
  assert.equal(desiredAppProvider(facts(ollama, { name: '   ' })).name, 'Ollama');
  assert.equal(desiredAppProvider(facts(ollama, { name: null })).name, 'Ollama');
  assert.equal(desiredAppProvider(facts(ollama, { name: `${'x'.repeat(119)} y` })).name, 'x'.repeat(119));
  // An emoji across the cut is left out whole, never half (Pointer would store a broken character and never match).
  assert.equal(desiredAppProvider(facts(ollama, { name: `${'x'.repeat(119)}🦙 models` })).name, 'x'.repeat(119));
  assert.equal(cut('ab🦙', 3), 'ab');
  assert.equal(cut('ab🦙', 4), 'ab🦙');
});

test('Only me admits only the owner; a group its active members; a stopped app keeps its people', () => {
  assert.deepEqual(desiredAppProvider(facts(ollama, { policy: policy({ mode: 'owner' }) })).people, [{ sub: OWNER, name: 'Olga' }]);
  assert.deepEqual(desiredAppProvider(facts(ollama, { policy: policy({ mode: 'groups', groupIds: [FAMILY] }) })).people,
    [{ sub: OWNER, name: 'Olga' }, { sub: ANNA, name: 'anna' }]);
  assert.deepEqual(desiredAppProvider(facts(ollama, { policy: policy({ mode: 'users', userIds: [BORIS, GONE] }) })).people,
    [{ sub: OWNER, name: 'Olga' }, { sub: BORIS, name: 'Boris' }]);
  // Stopping an app turns its policy pending until it starts: who it lets in stays, the record says stopped.
  const stopped = desiredAppProvider(facts(ollama, { meta: { enabled: false, desiredState: 'stopped' }, policy: policy({ state: 'pending' }) }));
  assert.equal(stopped.state, 'stopped');
  assert.equal(stopped.people.length, 3);
  // Quarantined: the app lets nobody in, so its models go to nobody.
  assert.deepEqual(desiredAppProvider(facts(ollama, { policy: policy({ state: 'quarantined' }) })).people, []);
});

test('a long name is cut to 120 characters with no space left at its end (Pointer trims it, so it would never match)', () => {
  const long = appFixture({ id: 'ollama', name: `${'a'.repeat(119)} tail`, port: 11434, provides: [{ type: 'ai-models', port: 11434 }] });
  assert.equal(desiredAppProvider(facts(long)).name, 'a'.repeat(119));
});

// ─── A fake Pointer ──────────────────────────────────────

type Call = { method: string; path: string; body?: AppProviderBody };

async function fakePointer(options: { appProviders?: boolean } = {}) {
  const calls: Call[] = [];
  const records = new Map<string, AppProviderBody>();
  const read = (request: IncomingMessage) => new Promise<string>((resolve) => {
    let text = ''; request.on('data', (chunk) => { text += chunk; }); request.on('end', () => resolve(text));
  });
  const server = createServer(async (request, response) => {
    const path = request.url ?? '';
    const text = await read(request);
    const json = (status: number, body: unknown) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };
    if (path === '/api/platform/v1/capabilities') {
      return json(200, { contractVersion: '1', protocols: { actorRouting: true, ...(options.appProviders === false ? {} : { appProviders: '1' }) } });
    }
    if (options.appProviders === false) { calls.push({ method: request.method!, path }); return json(404, { error: { code: 'not_found' } }); }
    if (path === '/api/platform/v1/app-providers' && request.method === 'GET') {
      return json(200, { providers: [...records].map(([id, body]) => ({
        id, name: body.name, icon: body.icon, state: body.state, revision: 1,
        provider: { api: 'openai-chat', base_url: body.provider.base_url, hasKey: Boolean(body.provider.key), headers: [] },
        people: body.people.map((person) => ({ sub: person.sub, paused: false, pending: false })),
      })) });
    }
    const match = /^\/api\/platform\/v1\/app-providers\/([^/]+)$/.exec(path);
    if (match) {
      const id = decodeURIComponent(match[1]!);
      if (request.method === 'PUT') {
        const body = JSON.parse(text) as AppProviderBody;
        calls.push({ method: 'PUT', path: id, body });
        const created = !records.has(id);
        records.set(id, body);
        return json(created ? 201 : 200, { id });
      }
      if (request.method === 'DELETE') {
        calls.push({ method: 'DELETE', path: id });
        records.delete(id);
        return json(200, { id, deleted: true });
      }
    }
    json(404, { error: { code: 'not_found' } });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const pointer = pointerAppProviders(async (path, init) => {
    const response = await fetch(`${base}${path}`, { ...init, headers: { 'content-type': 'application/json' } });
    if (!response.ok) throw new Error(`Pointer answered ${response.status}`);
    return response.json();
  });
  return { calls, records, pointer, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

function world(pointer: AppProviderDeps['pointer']) {
  const lines: string[] = [];
  const installed = new Map<string, InstallMetadata>();
  const manifests = new Map<string, AppManifest>();
  const policies = new Map<string, AdmissionPolicy>();
  let identityDown = false;
  const icons = new Map<string, string | null | Error>([['litellm', '/api/market/image?source=official&file=h%2Ffiles%2Flitellm.svg']]);
  const names = new Map<string, string | null>();
  const deps: AppProviderDeps = {
    async installed() { return { apps: [...installed.values()], damaged: [] }; },
    async manifest(meta) { return manifests.get(meta.appId)!; },
    async address() { return '10.20.0.5'; },
    async secret() { return 'fixture-master-key'; },
    async registration(appId) {
      const icon = icons.get(appId) ?? null;
      if (icon instanceof Error) throw icon;
      return { icon, name: names.get(appId) ?? null };
    },
    async admission(appId) {
      if (identityDown) throw new Error('YouEye ID is not answering');
      const found = policies.get(appId);
      return found ? { policy: found, principals } : null;
    },
    async users() { if (identityDown) throw new Error('YouEye ID is not answering'); return users; },
    pointer,
    log: (line) => { lines.push(line); },
  };
  return {
    deps, lines,
    install(manifest: AppManifest) {
      installed.set(manifest.metadata.id, { appId: manifest.metadata.id, provides: manifest.provides, containers: [], lifecycleState: 'active' } as unknown as InstallMetadata);
      manifests.set(manifest.metadata.id, manifest);
      policies.set(manifest.metadata.id, policy({ appId: manifest.metadata.id }));
    },
    uninstall(appId: string) { installed.delete(appId); policies.delete(appId); },
    setPolicy(appId: string, changes: Partial<AdmissionPolicy>) { policies.set(appId, { ...policies.get(appId)!, ...changes }); },
    setMeta(appId: string, changes: Partial<InstallMetadata>) { installed.set(appId, { ...installed.get(appId)!, ...changes }); },
    identityDown(down: boolean) { identityDown = down; },
    setIcon(appId: string, icon: string | null | Error) { icons.set(appId, icon); },
    setManifest(appId: string, manifest: AppManifest) { manifests.set(appId, manifest); },
    setName(appId: string, name: string | null) { names.set(appId, name); },
  };
}

test('install, Only me, stop, a sweep, uninstall: each one call to Pointer', async (t) => {
  resetAppProviderStateForTest();
  const fake = await fakePointer();
  t.after(fake.close);
  const w = world(fake.pointer);
  // An app that serves no models is never sent.
  w.install(appFixture({ id: 'notes', name: 'Notes' }));

  w.install(ollama);
  await requestAppProviderReconcile('ollama', w.deps);
  assert.deepEqual(fake.calls.map((call) => `${call.method} ${call.path}`), ['PUT market:ollama']);
  assert.equal(fake.calls[0]!.body!.people.length, 3);
  assert.equal(fake.calls[0]!.body!.provider.base_url, 'http://10.20.0.5:11434/v1');

  w.setPolicy('ollama', { mode: 'owner', revision: 2 });
  await requestAppProviderReconcile('ollama', w.deps);
  assert.deepEqual(fake.calls.at(-1), { method: 'PUT', path: 'market:ollama', body: { ...fake.calls[0]!.body!, people: [{ sub: OWNER, name: 'Olga' }] } });

  w.setMeta('ollama', { enabled: false, desiredState: 'stopped' });
  w.setPolicy('ollama', { state: 'pending' });
  await requestAppProviderReconcile('ollama', w.deps);
  assert.equal(fake.calls.length, 3);
  assert.equal(fake.calls.at(-1)!.body!.state, 'stopped');
  assert.deepEqual(fake.calls.at(-1)!.body!.people, [{ sub: OWNER, name: 'Olga' }]);

  // The hourly sweep (every app, nothing changed): no call; a keyed app installed meanwhile is sent with its key.
  w.install(litellm);
  await requestAppProviderReconcile(undefined, w.deps);
  assert.deepEqual(fake.calls.slice(3).map((call) => `${call.method} ${call.path}`), ['PUT market:litellm']);
  assert.equal(fake.calls.at(-1)!.body!.provider.key, 'fixture-master-key');
  assert.equal(fake.calls.at(-1)!.body!.icon, '/api/market/image?source=official&file=h%2Ffiles%2Flitellm.svg');
  await requestAppProviderReconcile(undefined, w.deps);
  assert.equal(fake.calls.length, 4);
  // The picture stays when its read fails or the registration lost its address (a manifest sync): no call for that,
  // and a change sent later still carries it; a new address replaces it.
  w.setIcon('litellm', new Error('psql is not answering'));
  await requestAppProviderReconcile(undefined, w.deps);
  w.setIcon('litellm', null);
  await requestAppProviderReconcile(undefined, w.deps);
  assert.equal(fake.calls.length, 4);
  w.setPolicy('litellm', { mode: 'owner', revision: 2 });
  await requestAppProviderReconcile('litellm', w.deps);
  assert.equal(fake.calls.length, 5);
  assert.equal(fake.calls.at(-1)!.body!.icon, '/api/market/image?source=official&file=h%2Ffiles%2Flitellm.svg');
  w.setIcon('litellm', '/api/market/image?source=official&file=h%2Ffiles%2Flitellm-2.svg');
  await requestAppProviderReconcile(undefined, w.deps);
  assert.equal(fake.calls.at(-1)!.body!.icon, '/api/market/image?source=official&file=h%2Ffiles%2Flitellm-2.svg');
  // The name given at install (registered again under a new one by a reinstall or restore) is sent once; a failed
  // read of the registration keeps the name Pointer has.
  assert.equal(fake.calls.at(-1)!.body!.name, 'LiteLLM');
  w.setName('litellm', 'Team models');
  await requestAppProviderReconcile('litellm', w.deps);
  assert.equal(fake.calls.at(-1)!.body!.name, 'Team models');
  await requestAppProviderReconcile(undefined, w.deps);
  const named = fake.calls.length;
  w.setIcon('litellm', new Error('psql is not answering'));
  await requestAppProviderReconcile(undefined, w.deps);
  assert.equal(fake.calls.length, named);
  w.setPolicy('litellm', { mode: 'all_users', revision: 3 });
  await requestAppProviderReconcile('litellm', w.deps);
  assert.equal(fake.calls.length, named + 1);
  assert.equal(fake.calls.at(-1)!.body!.name, 'Team models');
  assert.equal(fake.calls.at(-1)!.body!.icon, '/api/market/image?source=official&file=h%2Ffiles%2Flitellm-2.svg');

  // A manifest that names a picture by address too (frozen before an update): a failed read still keeps the
  // registration's picture Pointer has, not the manifest's.
  w.setManifest('litellm', { ...litellm, metadata: { ...litellm.metadata, iconUrl: '/api/market/image?source=official&app=litellm-old' } });
  w.setIcon('litellm', new Error('psql is not answering'));
  w.setPolicy('litellm', { mode: 'owner', revision: 4 });
  await requestAppProviderReconcile('litellm', w.deps);
  assert.equal(fake.calls.at(-1)!.body!.icon, '/api/market/image?source=official&file=h%2Ffiles%2Flitellm-2.svg');
  assert.equal(fake.calls.at(-1)!.body!.name, 'Team models');
  const sent = fake.calls.length;
  await requestAppProviderReconcile(undefined, w.deps);
  assert.equal(fake.calls.length, sent);

  w.uninstall('ollama');
  await requestAppProviderReconcile('ollama', w.deps);
  assert.equal(fake.calls.length, sent + 1);
  assert.deepEqual(fake.calls.at(-1), { method: 'DELETE', path: 'market:ollama' });
  assert.deepEqual([...fake.records.keys()], ['market:litellm']);
  assert.deepEqual(w.lines, []);
});

test('an older Pointer: no app provider call, and one log line however often it is asked', async (t) => {
  resetAppProviderStateForTest();
  const fake = await fakePointer({ appProviders: false });
  t.after(fake.close);
  const w = world(fake.pointer);
  w.install(ollama);
  await requestAppProviderReconcile('ollama', w.deps);
  await requestAppProviderReconcile(undefined, w.deps);
  assert.deepEqual(fake.calls, []);
  assert.equal(w.lines.length, 1);
  assert.match(w.lines[0]!, /older release/);
});

test('YouEye ID not answering: nothing changes in Pointer, logged once, and the next pass brings it up to date', async (t) => {
  resetAppProviderStateForTest();
  const fake = await fakePointer();
  t.after(fake.close);
  const w = world(fake.pointer);
  w.install(ollama);
  await requestAppProviderReconcile('ollama', w.deps);
  w.setPolicy('ollama', { mode: 'owner', revision: 2 });
  w.identityDown(true);
  await requestAppProviderReconcile('ollama', w.deps);
  await requestAppProviderReconcile(undefined, w.deps);
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.records.get('market:ollama')!.people.length, 3);
  assert.equal(w.lines.length, 1);
  assert.match(w.lines[0]!, /could not be brought up to date.*YouEye ID is not answering/);

  w.identityDown(false);
  await requestAppProviderReconcile(undefined, w.deps);
  assert.deepEqual(fake.records.get('market:ollama')!.people, [{ sub: OWNER, name: 'Olga' }]);
});

test('a failed pass (YouEye AI not up yet at boot) is tried again by itself a minute later', async (t) => {
  resetAppProviderStateForTest();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fake = await fakePointer();
  t.after(fake.close);
  const w = world(fake.pointer);
  w.install(ollama);
  w.identityDown(true);
  await requestAppProviderReconcile(undefined, w.deps);
  assert.equal(fake.calls.length, 0);
  w.identityDown(false);
  t.mock.timers.tick(59_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fake.calls.length, 0);
  t.mock.timers.tick(1_000);
  for (let turn = 0; turn < 500 && !fake.records.has('market:ollama'); turn++) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fake.calls.map((call) => `${call.method} ${call.path}`), ['PUT market:ollama']);
  resetAppProviderStateForTest();
});

test('an install under way or a removal pending neither adds nor removes; an app whose key is missing is left and said once', async (t) => {
  const fake = await fakePointer();
  t.after(fake.close);
  const w = world(fake.pointer);
  w.install(ollama);
  w.install(litellm);
  await reconcileAppProviders(w.deps);
  assert.equal(fake.records.size, 2);
  w.setMeta('ollama', { cleanupPending: true });
  w.uninstall('litellm');
  w.install(litellm);
  w.setMeta('litellm', { lifecycleState: 'installing' });
  const result = await reconcileAppProviders(w.deps);
  assert.deepEqual([result.put, result.deleted], [[], []]);
  assert.equal(fake.records.size, 2);

  resetAppProviderStateForTest();
  w.setMeta('litellm', { lifecycleState: 'active' });
  w.deps.secret = async () => null;
  await requestAppProviderReconcile(undefined, w.deps);
  await requestAppProviderReconcile(undefined, w.deps);
  assert.deepEqual(w.lines, ['[app-providers] litellm is left as YouEye AI has it: its API key secret "master_key" is missing']);
});

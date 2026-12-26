// The Control Panel's list of the apps AI agents may use as the person (lib/agents/app-catalog.ts): what an installed
// release's manifest offers, at the app's own address, sent whole to YouEye ID; an app busy with an update keeps its
// entry, a removed one leaves.
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';

import { agentCatalogAppHealthy, agentCatalogEntry, requestAgentCatalogSync, resetAgentCatalogStateForTest, syncAgentCatalog, type AgentCatalogDeps } from '../src/lib/agents/app-catalog';
import { validAgentAppEntry, type AgentAppEntry } from '../src/lib/identity/agent-apps';
import type { AppManifest, InstallMetadata } from '../src/lib/market/types';

const search = { name: 'search_documents', description: 'Search.', access: 'read', method: 'GET', path: '/api/documents/',
  input: { query: { type: 'string', in: 'query', required: true, description: 'Words' } } };

function manifest(name: string, api: Record<string, unknown> | undefined, sidecars: { name: string; port?: number }[] = []): AppManifest {
  return {
    metadata: { name },
    containers: [...sidecars.map((sidecar) => ({ ...sidecar, primary: false })), { name: 'main', primary: true, port: 8000 }],
    api,
  } as unknown as AppManifest;
}
const meta = (appId: string, extra: Partial<InstallMetadata> = {}) => ({ appId, installedVersion: '1.0.0', ...extra }) as InstallMetadata;
const addresses: Record<string, string> = { main: '10.76.0.2', worker: '10.76.0.3' };
const own = { id: 'own', principal: 'user', scheme: 'token', provision: 'setup' };

test('an app\'s entry: its tools, its MCP server in a sidecar, its sign-in', async () => {
  const address = async (container: string) => addresses[container];
  const paperless = await agentCatalogEntry(meta('paperless-ngx'),
    manifest('Paperless-ngx', { auth: [{ id: 'admin', principal: 'admin', scheme: 'token', provision: 'setup' }, own], tools: [search],
      mcp: { path: '/mcp', container: 'worker', port: 8811 } }, [{ name: 'worker' }]), address);
  assert.deepEqual(paperless, {
    id: 'paperless-ngx', name: 'Paperless-ngx', url: 'http://10.76.0.2:8000', auth: { id: 'own', scheme: 'token', provision: 'setup' },
    tools: [search], mcp: { url: 'http://10.76.0.3:8811/mcp' },
  });
  assert.ok(validAgentAppEntry(paperless), 'YouEye ID takes it');
  // The main container's port when the server names none.
  const notes = await agentCatalogEntry(meta('notes', { ssoClientId: 'notes-client' }),
    manifest('Notes', { auth: [{ id: 'sso', principal: 'user', scheme: 'bearer', provision: 'identity' }], mcp: { path: '/mcp' } }), address);
  assert.deepEqual(notes, {
    id: 'notes', name: 'Notes', url: 'http://10.76.0.2:8000', auth: { id: 'sso', scheme: 'bearer', provision: 'identity' },
    clientId: 'notes-client', tools: [], mcp: { url: 'http://10.76.0.2:8000/mcp' },
  });
  assert.ok(validAgentAppEntry(notes));
  // Nothing for agents: no tools or server, no sign-in for them, a YouEye ID sign-in with no client.
  assert.equal(await agentCatalogEntry(meta('a'), manifest('A', { auth: [own] }), address), null);
  assert.equal(await agentCatalogEntry(meta('a'), manifest('A', undefined), address), null);
  assert.equal(await agentCatalogEntry(meta('a'), manifest('A', { auth: [{ ...own, principal: 'admin' }], tools: [search] }), address), null);
  assert.equal(await agentCatalogEntry(meta('a'), manifest('A', { auth: [{ ...own, provision: 'identity' }], tools: [search] }), address), null);
});

test('a pass sends every app; one busy or unreadable keeps its entry, a removed one leaves', async () => {
  resetAgentCatalogStateForTest();
  let installed: InstallMetadata[] = [meta('paperless-ngx'), meta('immich'), meta('jellyfin')];
  let unreadable = false;
  const sent: AgentAppEntry[][] = [];
  const logs: string[] = [];
  const deps: AgentCatalogDeps = {
    installed: async () => ({ apps: installed, damaged: [] }),
    async manifest(app) {
      if (app.appId === 'jellyfin') return manifest('Jellyfin', undefined);
      if (unreadable && app.appId === 'immich') throw new Error('frozen manifest missing');
      return manifest(app.appId === 'immich' ? 'Immich' : 'Paperless-ngx', { auth: [own], tools: [search] });
    },
    address: async (app) => (app.appId === 'immich' ? '10.76.0.34' : '10.76.0.2'),
    sync: async (entries) => { sent.push(entries); return entries.length; },
    log: (line) => logs.push(line),
  };
  assert.deepEqual((await syncAgentCatalog(deps)).map((entry) => entry.id), ['paperless-ngx', 'immich']);
  // Immich is being updated, then its manifest cannot be read: it keeps what it had.
  installed = [meta('paperless-ngx'), meta('immich', { lifecycleState: 'updating' } as Partial<InstallMetadata>)];
  unreadable = true;
  assert.deepEqual((await syncAgentCatalog(deps)).map((entry) => entry.id), ['paperless-ngx', 'immich']);
  installed = [meta('paperless-ngx'), meta('immich')];
  assert.deepEqual((await syncAgentCatalog(deps)).map((entry) => entry.id), ['paperless-ngx', 'immich']);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /immich: its tools for agents could not be read: frozen manifest missing/);
  // Removed.
  installed = [meta('paperless-ngx')];
  unreadable = false;
  assert.deepEqual((await syncAgentCatalog(deps)).map((entry) => entry.id), ['paperless-ngx']);
  // Back, but unreadable: it was removed, so nothing is kept for it.
  installed = [meta('paperless-ngx'), meta('immich')];
  unreadable = true;
  assert.deepEqual((await syncAgentCatalog(deps)).map((entry) => entry.id), ['paperless-ngx']);
});

test('asks while a pass runs are joined into one more pass, and a failure never rejects', async () => {
  resetAgentCatalogStateForTest();
  let passes = 0;
  const logs: string[] = [];
  const deps: AgentCatalogDeps = {
    installed: async () => { passes += 1; await new Promise((resolve) => setTimeout(resolve, 5)); return { apps: [], damaged: [] }; },
    manifest: async () => { throw new Error('unused'); },
    address: async () => '10.76.0.2',
    sync: async () => { throw new Error('YouEye ID is not answering'); },
    log: (line) => logs.push(line),
  };
  const first = requestAgentCatalogSync(deps);
  void requestAgentCatalogSync(deps);
  void requestAgentCatalogSync(deps);
  await first;
  assert.equal(passes, 2);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /could not be sent to YouEye ID/);
});

test('a long app name is cut to what YouEye ID takes', async () => {
  const entry = await agentCatalogEntry(meta('paperless-ngx'), manifest(`  ${'P'.repeat(200)}  `, { auth: [own], tools: [search] }), async () => '10.76.0.2');
  assert.equal(entry?.name, 'P'.repeat(80));
  assert.ok(validAgentAppEntry(entry));
});

test('a name is cut by whole characters, and a lone surrogate never reaches YouEye ID', async () => {
  const name = `${'P'.repeat(79)}😀 more`;
  const entry = await agentCatalogEntry(meta('paperless-ngx'), manifest(name, { auth: [own], tools: [search] }), async () => '10.76.0.2');
  assert.equal(entry?.name, 'P'.repeat(79));
  assert.ok(validAgentAppEntry(entry));
  assert.equal(validAgentAppEntry({ ...entry, name: 'Paperless\ud83d' }), null);
  assert.equal(validAgentAppEntry({ ...entry, tools: [{ ...search, description: 'Search \udc00' }] }), null);
  assert.ok(validAgentAppEntry({ ...entry, tools: [{ ...search, description: 'Search for the text \\ud83d 😀' }] }));
});

// ─── Just after a start: the app's address is not there yet ───

/** A box with one app and a clock the test moves; the sweep never runs. */
function startingApp(t: { after(done: () => void): void }, app: InstallMetadata) {
  resetAgentCatalogStateForTest();
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => { resetAgentCatalogStateForTest(); mock.timers.reset(); });
  const box = { now: 1_000, address: null as string | null, app, sending: true, passes: [] as number[], sent: [] as string[][] };
  const deps: AgentCatalogDeps = {
    installed: async () => { box.passes.push(box.now - 1_000); return { apps: [box.app], damaged: [] }; },
    manifest: async () => manifest('Paperless-ngx', { auth: [own], tools: [search] }),
    address: async () => { if (!box.address) throw new Error('no IP address for app-paperless-ngx-main'); return box.address; },
    sync: async (entries) => {
      if (!box.sending) throw new Error('YouEye ID is not answering');
      box.sent.push(entries.map((entry) => entry.id));
      return entries.length;
    },
    log: () => undefined,
    now: () => box.now,
  };
  const settle = async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
  const pass = async (ms: number) => { for (let at = 0; at < ms; at += 1_000) { box.now += 1_000; mock.timers.tick(1_000); await settle(); } };
  return { box, deps, settle, pass };
}

test('an app with no address at its start is sent by the next pass, seconds later', async (t) => {
  const { box, deps, pass } = startingApp(t, meta('paperless-ngx', { enabled: true, desiredState: 'running' }));
  await requestAgentCatalogSync(deps);
  assert.deepEqual(box.sent, [[]]);
  box.address = '10.76.0.2';
  await pass(5_000);
  assert.deepEqual(box.sent, [[], ['paperless-ngx']]);
  await pass(10 * 60_000);
  assert.deepEqual(box.passes, [0, 5_000], 'no pass once it is there');
});

test('an address after two minutes: passes after 5, 15 and 45 s, then one when the check finds the app healthy', async (t) => {
  const { box, deps, settle, pass } = startingApp(t, meta('paperless-ngx'));
  await requestAgentCatalogSync(deps);
  await pass(120_000);
  assert.deepEqual(box.passes, [0, 5_000, 15_000, 45_000]);
  box.address = '10.76.0.2';
  agentCatalogAppHealthy('paperless-ngx', deps);
  await settle();
  assert.deepEqual(box.sent.at(-1), ['paperless-ngx']);
  assert.equal(box.passes.length, 5);
  // Every later check finds it healthy too: nothing more is asked.
  agentCatalogAppHealthy('paperless-ngx', deps);
  await settle();
  assert.equal(box.passes.length, 5);
});

test('a healthy app whose address still cannot be read asks once, not at every check', async (t) => {
  const { box, deps, settle, pass } = startingApp(t, meta('paperless-ngx'));
  await requestAgentCatalogSync(deps);
  await pass(60_000);
  for (let i = 0; i < 5; i += 1) { agentCatalogAppHealthy('paperless-ngx', deps); await settle(); }
  assert.equal(box.passes.length, 5);
});

test('an app that is off, or turned off while it waited, asks for no pass', async (t) => {
  const { box, deps, settle, pass } = startingApp(t, meta('paperless-ngx', { enabled: false, desiredState: 'stopped' }));
  await requestAgentCatalogSync(deps);
  await pass(120_000);
  agentCatalogAppHealthy('paperless-ngx', deps);
  await settle();
  assert.deepEqual(box.passes, [0]);
  box.app = meta('paperless-ngx', { enabled: true, desiredState: 'running' });
  await requestAgentCatalogSync(deps);
  box.app = meta('paperless-ngx', { enabled: false, desiredState: 'stopped' });
  await requestAgentCatalogSync(deps);
  await pass(120_000);
  assert.equal(box.passes.length, 3);
});

test('a list YouEye ID did not take is sent again within the minute', async (t) => {
  const { box, deps, pass } = startingApp(t, meta('paperless-ngx'));
  box.address = '10.76.0.2';
  box.sending = false;
  await requestAgentCatalogSync(deps);
  await pass(6_000);
  assert.deepEqual(box.sent, []);
  box.sending = true;
  await pass(10_000);
  assert.deepEqual(box.sent, [['paperless-ngx']]);
  await pass(120_000);
  assert.deepEqual(box.passes, [0, 5_000, 15_000]);
});

test('100 apps whose addresses take a moment each are read in a few seconds, in order', async (t) => {
  resetAgentCatalogStateForTest();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let elapsed = 0;
  let reading = 0;
  let most = 0;
  const installed = Array.from({ length: 100 }, (_, index) => meta(`app-${index}`));
  let sent: AgentAppEntry[] | null = null;
  const pass = syncAgentCatalog({
    installed: async () => ({ apps: installed, damaged: [] }),
    manifest: async (app) => manifest(app.appId, { auth: [own], tools: [search] }),
    address: async (app) => {
      most = Math.max(most, ++reading);
      await new Promise((resolve) => setTimeout(resolve, 100));
      reading -= 1;
      if (app.appId === 'app-7') throw new Error('no IP address');
      return '10.76.0.2';
    },
    sync: async (entries) => { sent = entries; return entries.length; },
    log: () => {},
  });
  while (!sent && elapsed < 20_000) {
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    t.mock.timers.tick(100);
    elapsed += 100;
  }
  await pass;
  assert.ok(elapsed < 4_000, `${elapsed} ms`);
  assert.ok(most <= 6, `${most} at once`);
  assert.deepEqual(sent!.map((entry) => entry.id), installed.map((app) => app.appId).filter((id) => id !== 'app-7'));
});

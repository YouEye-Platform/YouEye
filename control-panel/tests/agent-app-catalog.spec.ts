// The Control Panel's list of the apps AI agents may use as the person (lib/agents/app-catalog.ts): what an installed
// release's manifest offers, at the app's own address, sent whole to YouEye ID; an app busy with an update keeps its
// entry, a removed one leaves.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { agentCatalogEntry, requestAgentCatalogSync, resetAgentCatalogStateForTest, syncAgentCatalog, type AgentCatalogDeps } from '../src/lib/agents/app-catalog';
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

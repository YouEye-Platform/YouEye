import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import { withoutDroppedWants, type Suggestion } from '../src/lib/bridges/suggestions';

const suggestion = (from: string, to: string): Suggestion => ({
  id: `bridge-${from}-${to}`, type: 'bridge', fromAppId: from, fromAppName: from,
  targetAppId: to, targetAppName: to, targetInstalled: false, scope: 'user', dismissed: false,
  createdAt: '2026-11-21T00:00:00Z',
});

test('an update that drops a connection drops its suggestion and nobody else\'s', () => {
  const stored = [suggestion('translate', 'libretranslate'), suggestion('translate', 'ollama'), suggestion('notes', 'libretranslate')];
  const kept = withoutDroppedWants(stored, 'translate', [{ appId: 'ollama', name: 'Ollama' }], () => undefined);
  assert.deepEqual(kept.map((s) => s.id), ['bridge-translate-ollama', 'bridge-notes-libretranslate']);
  assert.deepEqual(withoutDroppedWants(stored, 'translate', [], () => undefined).map((s) => s.id), ['bridge-notes-libretranslate']);
});

test('a suggestion made for a wanted capability stays while its target still provides it', () => {
  const stored = [suggestion('chat', 'ollama'), suggestion('chat', 'memos')];
  const provides = (id: string) => (id === 'ollama' ? [{ type: 'llm' }] : undefined);
  const kept = withoutDroppedWants(stored, 'chat', [{ type: 'llm', name: 'A language model' }] as never, provides as never);
  assert.deepEqual(kept.map((s) => s.id), ['bridge-chat-ollama']);
});

test('the update records the new release\'s wants and provides and refreshes the suggestions', () => {
  const updater = readFileSync(new URL('../src/lib/market/updater.ts', import.meta.url), 'utf8');
  assert.match(updater, /installMeta\.wants = manifest\.wants\?\.length \? manifest\.wants : undefined;/);
  assert.match(updater, /installMeta\.provides = manifest\.provides\?\.length \? manifest\.provides : undefined;/);
  assert.match(updater, /refreshSuggestionsForUpdatedApp\(manifest\)/);
});

test('the reverse scan reads what is installed now, and the start drops what apps no longer ask for', () => {
  const source = readFileSync(new URL('../src/lib/bridges/suggestions.ts', import.meta.url), 'utf8');
  const wants = source.slice(source.indexOf('async function installedWants'), source.indexOf('async function installedProvides'));
  assert.ok(wants.indexOf('readInstalledAppManifest') < wants.indexOf('meta.wants'), 'the frozen copy is read before the install metadata');
  assert.match(readFileSync(new URL('../src/instrumentation.ts', import.meta.url), 'utf8'), /dropSuggestionsOfDroppedWants\(\)/);
});

/** suggestions.ts over an in-memory store and the given installed apps (`frozen`: the installed copies; a missing one cannot be read). */
function loadSuggestions(stored: Suggestion[], installed: Array<Record<string, unknown>>, frozen: Record<string, Record<string, unknown>>,
  bridges: Array<{ from: string; to: string }> = []) {
  const files = new Map<string, string>([['/var/lib/youeye/bridges/suggestions.json', JSON.stringify(stored)]]);
  const failing = { read: false };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 2));
  const mocks: Record<string, unknown> = {
    'fs/promises': {
      async readFile(file: string) { await tick(); const raw = files.get(file); if (failing.read) throw Object.assign(new Error('EMFILE'), { code: 'EMFILE' }); if (raw === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return raw; },
      async mkdir() {},
    },
    path: path,
    '../market/metadata': {
      listReadableInstalledApps: async () => installed.filter((app) => !app.unreadable),
      readInstallMetadata: async (id: string) => { const app = installed.find((one) => one.appId === id); if (app?.unreadable) throw new Error('damaged'); return app ?? null; },
    },
    '../market/frozen-manifest': { readInstalledAppManifest: async (id: string) => { await tick(); if (!frozen[id]) throw new Error('unreadable'); return frozen[id]; } },
    '../health/notification-bridge': { sendNotificationToUI: async () => {} },
    './store': { loadBridges: async () => bridges },
    './atomic-json-store': { async writeJsonAtomically(file: string, value: unknown) { await tick(); files.set(file, JSON.stringify(value)); } },
  };
  const exports: Record<string, any> = {};
  const source = readFileSync(new URL('../src/lib/bridges/suggestions.ts', import.meta.url), 'utf8');
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText, { exports, console, setTimeout, Symbol, globalThis: {}, require(name: string) {
    if (name in mocks) return mocks[name];
    throw new Error(`Unexpected import: ${name}`);
  } });
  const read = () => (JSON.parse(files.get('/var/lib/youeye/bridges/suggestions.json')!) as Suggestion[]);
  return { suggestions: exports, read, files, failing };
}

// The cleanup at start judged a wanted capability against the target's install metadata, which still names what the
// release it was installed from provided: Ollama gained "llm" in an update, and the suggestion for it was dropped.
test('the cleanup at start reads what a target provides from its installed copy', async () => {
  const stored = [suggestion('chat', 'ollama'), suggestion('chat', 'memos'), suggestion('chat', 'notes')];
  const installed = [
    { appId: 'chat', wants: [] },
    { appId: 'ollama', provides: [] }, // the metadata of the release it was installed from
    { appId: 'memos', provides: [] },
    { appId: 'notes', provides: [{ type: 'llm' }] }, // provided it once; the installed release does not
  ];
  const { suggestions, read } = loadSuggestions(stored, installed, {
    chat: { wants: [{ type: 'llm', name: 'A language model' }] },
    ollama: { provides: [{ type: 'llm' }] },
    notes: { provides: [] },
    // memos: its installed copy cannot be read
  });
  assert.equal(await suggestions.dropSuggestionsOfDroppedWants(), 1);
  assert.deepEqual(read().map((s) => s.id), ['bridge-chat-ollama', 'bridge-chat-memos'],
    'the target that provides it now stays, the unreadable one stays, the one that stopped providing it goes');
});

test('a target whose provides cannot be told keeps a suggestion made for a capability, not one for a dropped app', () => {
  const stored = [suggestion('chat', 'ollama'), suggestion('chat', 'memos')];
  const kept = withoutDroppedWants(stored, 'chat', [{ type: 'llm', name: 'A language model' }] as never, () => null);
  assert.deepEqual(kept.map((s) => s.id), ['bridge-chat-ollama', 'bridge-chat-memos']);
  assert.deepEqual(withoutDroppedWants(stored, 'chat', [{ appId: 'ollama', name: 'Ollama' }], () => null).map((s) => s.id), ['bridge-chat-ollama']);
});

// Every change of the store is a read, an edit and a write. The cleanup at start ran beside a dismissal or an
// install's suggestions with no lock, and whoever wrote last undid the other.
test('changes of the suggestion store do not undo each other', async () => {
  const stored = [suggestion('translate', 'libretranslate'), suggestion('chat', 'ollama'), suggestion('notes', 'ollama')];
  const installed = [{ appId: 'translate' }, { appId: 'chat' }, { appId: 'notes' }, { appId: 'ollama' }];
  const { suggestions, read } = loadSuggestions(stored, installed, {
    translate: { wants: [] }, // dropped LibreTranslate
    chat: { wants: [{ appId: 'ollama', name: 'Ollama' }] },
    notes: { wants: [{ appId: 'ollama', name: 'Ollama' }] },
    ollama: {},
  });
  const [dropped] = await Promise.all([
    suggestions.dropSuggestionsOfDroppedWants(),
    suggestions.dismissSuggestion('bridge-chat-ollama'),
    suggestions.forgetBridgeSuggestion('notes', 'ollama'),
  ]);
  assert.equal(dropped, 1);
  assert.deepEqual(read().map((s) => [s.id, s.dismissed]), [['bridge-chat-ollama', true]]);
});

// Approving removes the suggestion and suggestions are made only at an install or an update, so a connection
// disconnected in Settings could never be approved again. The disconnect brings its suggestion back.
test('a disconnected connection is suggested again while the consumer still asks for it', async () => {
  const installed = [{ appId: 'nextcloud' }, { appId: 'onlyoffice' }, { appId: 'chat' }, { appId: 'ollama' }];
  const frozen = {
    nextcloud: { metadata: { name: 'Nextcloud' }, wants: [{ appId: 'onlyoffice', name: 'Office', scope: 'service' }] },
    onlyoffice: { metadata: { name: 'ONLYOFFICE Docs' } },
    chat: { metadata: { name: 'Chat' }, wants: [{ type: 'llm', name: 'A language model' }] },
    ollama: { metadata: { name: 'Ollama' }, provides: [{ type: 'llm' }] },
  };
  const waiting = { ...suggestion('chat', 'ollama'), targetInstalled: false };
  const { suggestions, read } = loadSuggestions([waiting], installed, frozen);
  assert.equal(await suggestions.suggestAgainAfterDisconnect('nextcloud', 'onlyoffice'), true);
  assert.equal(await suggestions.suggestAgainAfterDisconnect('chat', 'ollama'), true);
  assert.deepEqual(read().map((s) => [s.id, s.fromAppName, s.targetAppName, s.scope, s.targetInstalled, s.dismissed]), [
    ['bridge-chat-ollama', 'chat', 'ollama', 'user', true, false], // an old waiting one: approvable again
    ['bridge-nextcloud-onlyoffice', 'Nextcloud', 'ONLYOFFICE Docs', 'service', true, false],
  ]);
  // Asked twice (a retried disconnect), it is still one suggestion.
  assert.equal(await suggestions.suggestAgainAfterDisconnect('nextcloud', 'onlyoffice'), true);
  assert.equal(read().length, 2);
});

test('no suggestion comes back for an app that no longer asks, one not installed, or a pair still connected', async () => {
  const installed = [{ appId: 'nextcloud' }, { appId: 'onlyoffice' }, { appId: 'memos' }];
  const frozen = {
    nextcloud: { metadata: { name: 'Nextcloud' }, wants: [{ appId: 'onlyoffice', name: 'Office' }] },
    onlyoffice: { metadata: { name: 'ONLYOFFICE Docs' } },
    memos: { metadata: { name: 'Memos' }, wants: [] },
  };
  const { suggestions, read } = loadSuggestions([], installed, frozen, [{ from: 'nextcloud', to: 'onlyoffice' }]);
  assert.equal(await suggestions.suggestAgainAfterDisconnect('memos', 'onlyoffice'), false, 'memos does not ask for it');
  assert.equal(await suggestions.suggestAgainAfterDisconnect('nextcloud', 'whiteboard'), false, 'the target is not installed');
  assert.equal(await suggestions.suggestAgainAfterDisconnect('nextcloud', 'onlyoffice'), false, 'still connected');
  assert.equal((await suggestions.listSuggestions(true)).length, 0);
  // Only the disconnect of the two installed apps is remembered, for a later release that asks for the target.
  assert.deepEqual(read().map((s) => [s.id, s.unasked, !!s.disconnectedAt]), [['bridge-memos-onlyoffice', true, true]]);
});

test('the disconnect route suggests the connection again, and the disconnect stands if that fails', () => {
  const route = readFileSync(new URL('../src/app/api/bridges/[bridgeId]/route.ts', import.meta.url), 'utf8');
  assert.match(route, /const bridge = await getBridge\(bridgeId\);\s*const deleted = bridge \? await endConnection\(bridge, deleteBridge\) : await deleteBridge\(bridgeId\);/);
  assert.match(route, /try \{\s*suggested = await suggestAgainAfterDisconnect\(bridge\.from, bridge\.to\);\s*\} catch/);
});

// The disconnect brought back a suggestion the admin had dismissed (the pair was connected another way,
// `youeye app connect` or a bundle, while the dismissed suggestion stayed in the store).
test('a disconnect does not bring back a suggestion the admin dismissed', async () => {
  const installed = [{ appId: 'chat' }, { appId: 'ollama' }];
  const frozen = {
    chat: { metadata: { name: 'Chat' }, wants: [{ type: 'llm', name: 'A language model' }] },
    ollama: { metadata: { name: 'Ollama' }, provides: [{ type: 'llm' }] },
  };
  const dismissed = { ...suggestion('chat', 'ollama'), dismissed: true, targetInstalled: true };
  const { suggestions, read } = loadSuggestions([dismissed], installed, frozen);
  assert.equal(await suggestions.suggestAgainAfterDisconnect('chat', 'ollama'), false);
  assert.deepEqual(read().map((s) => [s.id, s.dismissed]), [['bridge-chat-ollama', true]]);
});

// Approving a suggestion picked a port from the wants that resolved by app ID only (a want by type always
// got 8080), but a connection made by an approval has no env mappings, so the port reached nothing. The approval,
// `youeye app connect` and a bundle now share connectApps, with no port lookup; the consumer reads its peer's port
// from the connection projection (the target's primary container).
test('approving a suggestion and wiring a bundle both connect through connectApps, with no port lookup', () => {
  // The suggestions route and the install both approve through lib/bridges/approve.ts.
  const route = readFileSync(new URL('../src/lib/bridges/approve.ts', import.meta.url), 'utf8');
  assert.match(route, /const \{ bridge, waitingFor, setupFailed, restarted \} = await connectApps\(suggestion\.fromAppId, targetAppId, 'settings',\s*options\.person \? \{ person: options\.person \} : \{\}\);\s*if \(!alreadyConnected\) await forgetBridgeSuggestion\(suggestion\.fromAppId, targetAppId\);/);
  assert.match(readFileSync(new URL('../src/app/api/suggestions/route.ts', import.meta.url), 'utf8'), /await approveConnection\(approved, !!connected, person \? \{ person \} : \{\}\)/);
  const bundle = readFileSync(new URL('../src/lib/market/bundle-installer.ts', import.meta.url), 'utf8');
  assert.match(bundle, /await connectApps\(conn\.from, conn\.to, 'bundle', options\.person \? \{ person: options\.person \} : \{\}\)/);
  for (const source of [route, bundle]) {
    assert.doesNotMatch(source, /defaultPort|resolveBridgeMappings|targetPort/);
  }
  const manager = readFileSync(new URL('../src/lib/bridges/manager.ts', import.meta.url), 'utf8');
  const connect = manager.slice(manager.indexOf('export async function connectApps'), manager.indexOf('export async function resolveBridgeMappings'));
  assert.match(connect, /: await createBridge\(\{ from, to, envMappings: \[\], approvedBy, \.\.\.\(options\.person \? \{ person: options\.person \} : \{\}\) \}\)/);
  assert.match(connect, /if \(!\(await readInstallMetadata\(to\)\)\) return \{ bridge, activated: false \};/);
});

// ─── a pair an admin disconnected is remembered ───

const searching = () => [{ appId: 'search', wants: [] }, { appId: 'searxng', provides: [] }];
const searchFrozen = (): Record<string, Record<string, unknown>> => ({
  search: { metadata: { name: 'Search' }, wants: [{ appId: 'searxng', name: 'SearXNG' }, { type: 'search-engine', name: 'A search engine' }] },
  searxng: { metadata: { name: 'SearXNG' }, provides: [{ type: 'search-engine' }] },
});
const targets = async (s: Record<string, any>) => [...await s.disconnectedTargets('search')];

test('a disconnect is remembered, also of a pair whose suggestion was dismissed or already waits; an approval ends it', async () => {
  for (const prior of [[], [{ ...suggestion('search', 'searxng'), dismissed: true }], [{ ...suggestion('search', 'searxng'), targetInstalled: true }]]) {
    const { suggestions, read } = loadSuggestions(prior, searching(), searchFrozen());
    assert.deepEqual(await targets(suggestions), []);
    const waits = await suggestions.suggestAgainAfterDisconnect('search', 'searxng');
    assert.equal(waits, !prior[0]?.dismissed, 'a dismissed suggestion does not come back');
    assert.equal((await suggestions.listSuggestions()).length, waits ? 1 : 0);
    assert.deepEqual(await targets(suggestions), ['searxng']);
    await suggestions.dismissSuggestion('bridge-search-searxng');
    await suggestions.discardSuggestion('bridge-search-searxng');
    assert.deepEqual(await targets(suggestions), ['searxng'], 'dropping its suggestion is no approval');
    await suggestions.forgetBridgeSuggestion('search', 'searxng');
    assert.deepEqual(await targets(suggestions), []);
    assert.equal(read().length, 0);
  }
});

test('a disconnect outlives an update of either app, also one that does not ask for the target for a while', async () => {
  const frozen = searchFrozen();
  const { suggestions } = loadSuggestions([], searching(), frozen);
  await suggestions.suggestAgainAfterDisconnect('search', 'searxng');
  const manifest = (id: string) => ({ ...frozen[id], metadata: { id, ...(frozen[id].metadata as object) } });
  await suggestions.refreshSuggestionsForUpdatedApp(manifest('search'));
  await suggestions.refreshSuggestionsForUpdatedApp(manifest('searxng'));
  assert.deepEqual(await targets(suggestions), ['searxng']);

  const wants = frozen.search.wants;
  frozen.search.wants = [];
  await suggestions.refreshSuggestionsForUpdatedApp(manifest('search'));
  assert.equal(await suggestions.dropSuggestionsOfDroppedWants(), 0, 'dropped once');
  assert.equal((await suggestions.listSuggestions(true)).length, 0, 'not listed while the app does not ask for it');
  assert.deepEqual(await targets(suggestions), ['searxng']);
  frozen.search.wants = wants;
  await suggestions.refreshSuggestionsForUpdatedApp(manifest('search'));
  assert.equal((await suggestions.listSuggestions()).length, 1, 'waiting for a new approval again');
  assert.deepEqual(await targets(suggestions), ['searxng']);
});

test('removing either app ends it; a restore from a backup, which removes the app to put it back, does not', async () => {
  for (const removed of ['search', 'searxng']) {
    const { suggestions } = loadSuggestions([], searching(), searchFrozen());
    await suggestions.suggestAgainAfterDisconnect('search', 'searxng');
    await suggestions.forgetSuggestionsForApp(removed, { restoring: true });
    assert.deepEqual(await targets(suggestions), ['searxng'], `${removed} restored`);
    await suggestions.forgetSuggestionsForApp(removed);
    assert.deepEqual(await targets(suggestions), [], `${removed} removed`);
  }
});

test('the pair is remembered before the connection ends, whatever can be read of its apps, and taken back when it stays', async () => {
  const prior = { ...suggestion('search', 'searxng'), dismissed: true };
  for (const [stored, apps] of [[[], searching()], [[prior], searching()], [[], [{ appId: 'search' }, { appId: 'searxng', unreadable: true }]]] as const) {
    const { suggestions, read } = loadSuggestions([...stored], [...apps], searchFrozen(), [{ from: 'search', to: 'searxng' }]);
    const takeBack = await suggestions.rememberDisconnect('search', 'searxng');
    assert.deepEqual(await targets(suggestions), ['searxng']);
    assert.equal((await suggestions.listSuggestions()).length, 0, 'not offered while it is still connected');
    await takeBack();
    assert.deepEqual(read(), stored);
  }
  const { suggestions, read } = loadSuggestions([], searching(), searchFrozen());
  await suggestions.rememberDisconnect('search', 'searxng');
  assert.equal(await suggestions.suggestAgainAfterDisconnect('search', 'searxng'), true);
  assert.deepEqual(read().map((s) => [s.id, s.unasked, s.fromAppName]), [['bridge-search-searxng', undefined, 'Search']]);
  await suggestions.rememberDisconnect('search', 'gone');
  assert.equal(read().length, 1, 'an app that is not installed is not remembered');
});

test('a suggestions file that cannot be read is an error, never "nothing is disconnected"; a damaged one starts empty', async () => {
  const { suggestions, read, files, failing } = loadSuggestions([], searching(), searchFrozen());
  await suggestions.suggestAgainAfterDisconnect('search', 'searxng');
  failing.read = true;
  await assert.rejects(suggestions.disconnectedTargets('search'), /EMFILE/);
  await assert.rejects(suggestions.dismissSuggestion('bridge-search-searxng'), /EMFILE/);
  failing.read = false;
  assert.deepEqual(await targets(suggestions), ['searxng']);
  assert.equal(read().length, 1);
  files.set('/var/lib/youeye/bridges/suggestions.json', '{');
  assert.deepEqual(await targets(suggestions), []);
  files.clear();
  assert.deepEqual(await targets(suggestions), []);
});

test('approving one pair leaves alone another whose ids join to the same name', async () => {
  const pair = (from: string, to: string) => ({ ...suggestion(from, to), disconnectedAt: '2026-12-01T00:00:00Z' });
  const { suggestions, read } = loadSuggestions([pair('a', 'b-c'), pair('a-b', 'c')], [], {});
  await suggestions.forgetBridgeSuggestion('a', 'b-c');
  assert.deepEqual(read().map((s) => s.fromAppId), ['a-b']);
  for (const file of ['approve', 'providers']) {
    assert.match(readFileSync(new URL(`../src/lib/bridges/${file}.ts`, import.meta.url), 'utf8'), /await forgetBridgeSuggestion\((suggestion\.fromAppId, targetAppId|from, to)\)/);
  }
});

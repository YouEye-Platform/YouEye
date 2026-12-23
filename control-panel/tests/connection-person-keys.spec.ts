/**
 * Connections that carry a person's key (docs/app-manifest.md, "Connections that carry a person's key"): `connects[].key:
 * person` in the format, and the connect file getting the connection's person's own key for the peer as
 * `${peer.api_key}` (made on first need, a new one once when the peer refuses it, `needsKey` when none works).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { stringify } from 'yaml';

import { AppFormatError, parseAppSource } from '../src/lib/market/app-format/parse';
import { loadFrozenApp } from '../src/lib/market/app-format/compile';
import { connectionCarriesPersonKey, peerKeyUse, runConnectionWiring, type WiringDeps } from '../src/lib/market/wire-runner';
import type { SetupTransport } from '../src/lib/market/setup-runner';
import type { AppManifest, InstallMetadata } from '../src/lib/market/types';
import { PersonKeyError } from '../src/lib/vault/keys';
import { appDocument, appFixture } from './fixtures/app-format';

const yaml = (value: unknown) => stringify(value, { aliasDuplicateObjects: false });
const ANNA = '5b1f0c1e-2d3a-4b5c-8d9e-0f1a2b3c4d5e';
const userAuth = { id: 'own', principal: 'user', scheme: 'header:x-api-key', provision: 'manual', hint: 'Account settings → API keys', check: '/api/users/me' };

const connectFile = (extra: Record<string, unknown> = {}) => ({
  schema: 'youeye.setup.v1', for: 'connect:immich',
  steps: [{ http: { target: 'peer', path: '/api/users/me', headers: { 'X-Api-Key': '${peer.api_key}' } } },
    { http: { method: 'PUT', path: '/api/settings', body: { url: '${peer.url}', key: '${peer.api_key}' } } }],
  ...extra,
});

function parse(connect: Record<string, unknown>, setups: Record<string, unknown> = { 'setup/connect-immich.yaml': connectFile() }, lenient = false) {
  return parseAppSource({
    manifest: yaml({ ...appDocument({ connects: [connect] }), requires: { youeye: '>=0.11.0' } }),
    setups: Object.fromEntries(Object.entries(setups).map(([name, value]) => [name, yaml(value)])),
  }, lenient ? { lenient: true } : {});
}

function refused(run: () => unknown, pattern: RegExp) {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof AppFormatError, String(error));
    assert.match(error.issues.join('\n'), pattern);
    return true;
  });
}

const immichEntry = { app: 'immich', name: 'Immich', key: 'person', setup: 'setup/connect-immich.yaml' };

test('format: key: person on a connection by app or type whose file uses ${peer.api_key}; anything else is refused', () => {
  const parsed = parse(immichEntry);
  assert.equal(parsed.app.connects?.[0].key, 'person');
  refused(() => parse({ ...immichEntry, key: 'owner' }), /connects\[0\]\.key: "owner" is not person/);
  refused(() => parse({ app: 'immich', name: 'Immich', key: 'person' }, {}), /connects\[0\]\.key: person needs a setup file/);
  refused(() => parse(immichEntry, { 'setup/connect-immich.yaml': connectFile({ steps: [{ http: { target: 'peer', path: '/api/server/ping' } }] }) }),
    /connects\[0\]\.key: person gives setup\/connect-immich\.yaml the person's key as \$\{peer\.api_key\}, which it does not use/);
  // Only its remove: steps use it: the key is had for steps:, so the removal would never have one.
  refused(() => parse(immichEntry, { 'setup/connect-immich.yaml': connectFile({ steps: [{ http: { target: 'peer', path: '/api/server/ping' } }],
    remove: [{ http: { target: 'peer', method: 'DELETE', path: '/api/x', headers: { 'X-Api-Key': '${peer.api_key}' } } }] }) }),
  /which it does not use/);
  refused(() => parse({ type: 'page', name: 'Pages', link: true, key: 'person' }, {}), /key/);
  refused(() => parse({ ...immichEntry, key: 'Person!' }), /key/);
  // An installed app's frozen copy keeps loading whatever a later YouEye wrote there; only `person` means anything.
  const frozen = (key: string) => loadFrozenApp({
    manifest: yaml({ ...appDocument({ connects: [{ ...immichEntry, key }] }), requires: { youeye: '>=0.11.0' } }),
    setups: { 'setup/connect-immich.yaml': yaml(connectFile()) },
  });
  assert.equal(frozen('person').wants[0].key, 'person');
  assert.equal(frozen('household').wants[0].key, undefined);
});

test('peerKeyUse: key: person, or a peer with no key of its own that takes a person\'s; never for a file without ${peer.api_key}', () => {
  const file = { steps: connectFile().steps as never, remove: [{ http: { method: 'DELETE', path: '/api/settings' } }] as never };
  const personPeer = { api: { auth: [userAuth] } } as Pick<AppManifest, 'apiKey' | 'api'>;
  const ownKeyPeer = { apiKey: { secret: 'api_key' }, api: { auth: [userAuth] } } as Pick<AppManifest, 'apiKey' | 'api'>;
  assert.equal(peerKeyUse({ key: 'person' }, ownKeyPeer, file), 'person');
  assert.equal(peerKeyUse({}, personPeer, file), 'fallback');
  assert.equal(peerKeyUse({}, ownKeyPeer, file), null);
  assert.equal(peerKeyUse({}, {}, file), null);
  // The removal's steps do not use it.
  assert.equal(peerKeyUse({ key: 'person' }, ownKeyPeer, file, true), null);
});

// ─── The wire runner, against a fake Immich ───────────────────────────────

interface FakeOptions {
  key?: 'person';
  /** The peer keeps a key of its own (`api_key:`). */
  ownKey?: boolean;
  person?: string;
  /** The person's keys in turn (`personKey`), or an error. */
  keys?: Array<string | Error>;
  /** What the vault does with a refused key. */
  refusedAnswer?: 'ignored' | 'works' | 'remade' | 'add_key';
  /** The connect file's steps, when not the usual ones. */
  steps?: unknown[];
  /** The keys Immich accepts. */
  accepts?: string[];
  remove?: unknown[];
}

function fakeWorld(options: FakeOptions = {}) {
  const frame = appFixture({ id: 'immichframe', name: 'ImmichFrame',
    connects: [{ app: 'immich', name: 'Immich', setup: 'setup/connect-immich.yaml', ...(options.key ? { key: options.key } : {}) }] },
  { 'setup/connect-immich.yaml': connectFile({ ...(options.remove ? { remove: options.remove } : {}), ...(options.steps ? { steps: options.steps } : {}) }) });
  const immich = appFixture({ id: 'immich', name: 'Immich', port: 2283, api: { auth: [userAuth] },
    ...(options.ownKey ? { secrets: { api_key: { kind: 'key' } }, api_key: { secret: 'api_key' } } : {}) });
  const manifests: Record<string, AppManifest> = { immichframe: frame, immich };
  const addresses: Record<string, string> = { 'app-immichframe': '10.10.0.2', 'app-immich': '10.20.0.2' };
  const accepts = new Set(options.accepts ?? ['anna-key-1']);
  const sent: Array<{ url: string; key?: string; body?: unknown }> = [];
  const vault: unknown[][] = [];
  const keys = [...(options.keys ?? ['anna-key-1'])];
  const transport: SetupTransport = {
    async address(container, _network, iface) { return iface ? '10.30.0.9' : addresses[container]; },
    async fetch(url, request) {
      const key = request.headers?.['X-Api-Key'];
      sent.push({ url: `${request.method} ${url}`, ...(key !== undefined ? { key } : {}), ...(request.body ? { body: JSON.parse(request.body) } : {}) });
      if (url.includes('10.20.0.2') && !accepts.has(key ?? '')) return { status: 401, body: '{"message":"Invalid API key"}' };
      return { status: 200, body: '{}' };
    },
    async exec() { return { exitCode: 0, stdout: '', stderr: '' }; },
    async writeFile() {},
    async restart() {},
    async sleep() {},
  };
  const metadata = (appId: string): InstallMetadata => ({
    appId, subdomain: appId, domain: 'box.example', enableSSO: false, installedAt: 'now', integration: 'basic',
    containers: [{ name: 'main', containerName: `app-${appId}`, type: 'oci' }],
  });
  const deps: WiringDeps = {
    readManifest: async (appId) => { if (!manifests[appId]) throw new Error('not installed'); return manifests[appId]; },
    readMetadata: async (appId) => (manifests[appId] ? metadata(appId) : null),
    isApproved: async () => true,
    readSecret: async (appId, name) => (appId === 'immich' && name === 'api_key' ? 'immich-own-key' : null),
    transport,
    connectionPerson: async () => options.person,
    personKey: async (appId, personId, by, { make }) => {
      vault.push(['key', appId, personId, by, make]);
      const next = keys.length > 1 ? keys.shift()! : keys[0];
      if (next instanceof Error) throw next;
      return { key: next };
    },
    personKeyRefused: async (appId, personId, key) => {
      vault.push(['refused', appId, personId, key]);
      return options.refusedAnswer ?? 'remade';
    },
  };
  return { deps, sent, vault };
}

test('key: person: the file gets the person\'s own key for the peer, never the peer\'s own key', async () => {
  const { deps, sent, vault } = fakeWorld({ key: 'person', ownKey: true, person: ANNA });
  assert.deepEqual(await runConnectionWiring('immichframe', 'immich', deps), { ran: true });
  assert.deepEqual(vault, [['key', 'immich', ANNA, 'ImmichFrame', true]]);
  assert.deepEqual(sent.map((request) => request.key ?? null), ['anna-key-1', null]);
  assert.deepEqual(sent[1].body, { url: 'http://10.20.0.2:2283', key: 'anna-key-1' });
  assert.ok(!JSON.stringify(sent).includes('immich-own-key'));
});

test('key: person without a person or without a key: the file does not run, and the connection asks for the key', async () => {
  const nobody = fakeWorld({ key: 'person', ownKey: true });
  const result = await runConnectionWiring('immichframe', 'immich', nobody.deps);
  assert.equal(result.ran, false);
  assert.equal(result.needsKey, 'immich');
  assert.match(result.reason ?? '', /nobody signed in made this connection, so it has no person's key for Immich/);
  assert.deepEqual(nobody.sent, []);
  assert.deepEqual(nobody.vault, []);

  const noKey = fakeWorld({ key: 'person', person: ANNA, keys: [new PersonKeyError('add_key', 'Immich made no key for you')] });
  const asked = await runConnectionWiring('immichframe', 'immich', noKey.deps);
  assert.deepEqual([asked.ran, asked.needsKey, asked.reason], [false, 'immich', 'Immich made no key for you. Add your Immich key in Settings → Keys and access']);
  assert.deepEqual(noKey.sent, []);

  // The connection's person has no keys any more (removed, turned off): whoever manages it adds their own key and
  // takes it over, or connects it again; the reason says both.
  const removed = fakeWorld({ key: 'person', person: ANNA, keys: [new PersonKeyError('no_person', 'This person has no app keys (removed or turned off)')] });
  const gone = await runConnectionWiring('immichframe', 'immich', removed.deps);
  assert.deepEqual([gone.ran, gone.needsKey], [false, 'immich']);
  assert.equal(gone.reason, 'the person who made this connection has no app keys any more (removed or turned off): add your own '
    + 'Immich key for it in Settings → Apps → Connections to make it yours, or disconnect it and connect it again');
  assert.deepEqual(removed.sent, []);
});

test('a refused key is made again once and the file runs again; refused again, the connection asks for a working key', async () => {
  const remade = fakeWorld({ key: 'person', person: ANNA, keys: ['stale-key', 'anna-key-1'] });
  assert.deepEqual(await runConnectionWiring('immichframe', 'immich', remade.deps), { ran: true });
  assert.deepEqual(remade.vault, [
    ['key', 'immich', ANNA, 'ImmichFrame', true], ['refused', 'immich', ANNA, 'stale-key'], ['key', 'immich', ANNA, 'ImmichFrame', true],
  ]);
  assert.deepEqual(remade.sent.map((request) => request.key ?? null), ['stale-key', 'anna-key-1', null]);

  // A key the person pasted is not remade: the vault says so, and the run asks for a working one.
  const pasted = fakeWorld({ key: 'person', person: ANNA, keys: ['pasted-key'], refusedAnswer: 'add_key' });
  const asked = await runConnectionWiring('immichframe', 'immich', pasted.deps);
  assert.deepEqual([asked.ran, asked.needsKey], [false, 'immich']);
  assert.match(asked.reason ?? '', /^Immich refused the key of the person who made this connection: add a working one in Settings → Keys and access \(/);
  assert.ok(!asked.reason?.includes('pasted-key'), 'the key never shows in the reason');
  assert.equal(pasted.sent.length, 1);

  // The new key is refused too: one more remake is not tried, the vault hears of it, and the run asks.
  const twice = fakeWorld({ key: 'person', person: ANNA, keys: ['stale-key', 'still-stale'] });
  const again = await runConnectionWiring('immichframe', 'immich', twice.deps);
  assert.deepEqual([again.ran, again.needsKey], [false, 'immich']);
  assert.deepEqual(twice.vault.filter(([what]) => what === 'refused').map((call) => call[3]), ['stale-key', 'still-stale']);
  assert.equal(twice.sent.length, 2);

  // A failure that is not the peer refusing the key is not a key problem.
  const down = fakeWorld({ key: 'person', person: ANNA });
  down.deps.transport.fetch = async () => ({ status: 500, body: 'down' });
  const failed = await runConnectionWiring('immichframe', 'immich', down.deps);
  assert.deepEqual([failed.ran, failed.needsKey], [false, undefined]);
  assert.deepEqual(down.vault.map(([what]) => what), ['key']);
});

test('a refusal the vault calls something else: a key replaced meanwhile is used, a working key is no key problem', async () => {
  // Another run (or the person) replaced the refused key meanwhile: the run takes the new one, once.
  const replaced = fakeWorld({ key: 'person', person: ANNA, keys: ['stale-key', 'anna-key-1'], refusedAnswer: 'ignored' });
  assert.deepEqual(await runConnectionWiring('immichframe', 'immich', replaced.deps), { ran: true });
  assert.deepEqual(replaced.sent.map((request) => request.key ?? null), ['stale-key', 'anna-key-1', null]);

  // The same key, marked refused already: the run asks for a working one.
  const marked = fakeWorld({ key: 'person', person: ANNA, keys: ['stale-key'], refusedAnswer: 'ignored' });
  const asked = await runConnectionWiring('immichframe', 'immich', marked.deps);
  assert.deepEqual([asked.ran, asked.needsKey], [false, 'immich']);

  // The key works on the app's check path: the 401 or 403 was about something else, and the run fails as any other.
  const works = fakeWorld({ key: 'person', person: ANNA, keys: ['anna-key-1'], accepts: [], refusedAnswer: 'works' });
  const failed = await runConnectionWiring('immichframe', 'immich', works.deps);
  assert.deepEqual([failed.ran, failed.needsKey], [false, undefined]);
  assert.doesNotMatch(failed.reason ?? '', /refused the key/);
  assert.deepEqual(works.vault.map(([what]) => what), ['key', 'refused']);

  // A peer step that does not send the key is no key problem at all: the vault is not told.
  const ping = fakeWorld({ key: 'person', person: ANNA, steps: [
    { http: { target: 'peer', path: '/api/server/ping' } },
    { http: { method: 'PUT', path: '/api/settings', body: { url: '${peer.url}', key: '${peer.api_key}' } } },
  ] });
  const pinged = await runConnectionWiring('immichframe', 'immich', ping.deps);
  assert.deepEqual([pinged.ran, pinged.needsKey], [false, undefined]);
  assert.deepEqual(ping.vault.map(([what]) => what), ['key']);
});

test('a key that could not be read (YouEye ID or the vault not answering): a removal and a fallback file run without it', async () => {
  const down = () => new Error('YouEye ID did not answer');
  const remove = [{ http: { target: 'peer', method: 'DELETE', path: '/api/settings', headers: { 'X-Api-Key': '${peer.api_key}' }, allow_failure: true },
  }, { http: { method: 'DELETE', path: '/api/settings' } }];
  const removal = fakeWorld({ key: 'person', person: ANNA, remove, keys: [down()] });
  assert.deepEqual(await runConnectionWiring('immichframe', 'immich', removal.deps, { remove: true }),
    { ran: true, error: 'Remove steps of immichframe → immich failed against immich' });
  assert.deepEqual(removal.sent.map((request) => request.url), ['DELETE http://10.10.0.2:8080/api/settings'], 'the consumer\'s own cleanup still runs');

  const fallback = fakeWorld({ person: ANNA, keys: [down()] });
  const result = await runConnectionWiring('immichframe', 'immich', fallback.deps);
  assert.deepEqual([result.ran, result.needsKey], [false, undefined]);
  assert.match(result.reason ?? '', /^the person's Immich key could not be read \(YouEye ID or the key store did not answer\) \(unresolved variable/);

  // `key: person` stops on it, as on any other error, and asks for no key.
  const person = fakeWorld({ key: 'person', person: ANNA, keys: [down()] });
  const stopped = await runConnectionWiring('immichframe', 'immich', person.deps);
  assert.deepEqual([stopped.ran, stopped.needsKey, person.sent], [false, undefined, []]);
});

test('a removal never makes a key, and runs without one', async () => {
  const remove = [{ http: { target: 'peer', method: 'DELETE', path: '/api/settings', headers: { 'X-Api-Key': '${peer.api_key}' }, allow_failure: true } }];
  const withKey = fakeWorld({ key: 'person', person: ANNA, remove });
  assert.deepEqual(await runConnectionWiring('immichframe', 'immich', withKey.deps, { remove: true }), { ran: true });
  assert.deepEqual(withKey.vault, [['key', 'immich', ANNA, 'ImmichFrame', false]]);
  assert.deepEqual(withKey.sent.map((request) => request.key), ['anna-key-1']);

  // No key: the step that needs it fails (allowed) and says so; the removal goes on.
  const none = fakeWorld({ key: 'person', person: ANNA, remove, keys: [new PersonKeyError('add_key', 'No key')] });
  assert.deepEqual(await runConnectionWiring('immichframe', 'immich', none.deps, { remove: true }),
    { ran: true, error: 'Remove steps of immichframe → immich failed against immich' });
  assert.deepEqual(none.sent, []);
});

test('a peer with no key of its own: the file gets the person\'s key, and without one it says so first', async () => {
  const { deps, sent, vault } = fakeWorld({ person: ANNA });
  assert.deepEqual(await runConnectionWiring('immichframe', 'immich', deps), { ran: true });
  assert.deepEqual(vault, [['key', 'immich', ANNA, 'ImmichFrame', true]]);
  assert.equal(sent[0].key, 'anna-key-1');

  // Nobody's key: the file still runs as it did before, and its failure names the missing key first.
  const nobody = fakeWorld({});
  const result = await runConnectionWiring('immichframe', 'immich', nobody.deps);
  assert.deepEqual([result.ran, result.needsKey], [false, 'immich']);
  assert.match(result.reason ?? '', /^nobody signed in made this connection, so it has no person's key for Immich: .*\(unresolved variable \$\{peer\.api_key\}\)$/);
  assert.deepEqual(nobody.sent, []);

  // A peer with a key of its own: that key, and no person's key is asked for.
  const own = fakeWorld({ ownKey: true, person: ANNA, accepts: ['immich-own-key'] });
  assert.deepEqual(await runConnectionWiring('immichframe', 'immich', own.deps), { ran: true });
  assert.deepEqual(own.vault, []);
  assert.equal(own.sent[0].key, 'immich-own-key');
});

test('which connections carry their person\'s key: the ones a new, replaced or removed key of that person changes', async () => {
  assert.equal(await connectionCarriesPersonKey('immichframe', 'immich', fakeWorld({ key: 'person', ownKey: true }).deps), true);
  assert.equal(await connectionCarriesPersonKey('immichframe', 'immich', fakeWorld({}).deps), true, 'a peer with no key of its own');
  assert.equal(await connectionCarriesPersonKey('immichframe', 'immich', fakeWorld({ ownKey: true }).deps), false, 'the peer\'s own key');
  assert.equal(await connectionCarriesPersonKey('immichframe', 'immich', fakeWorld({ steps: [
    { http: { target: 'peer', path: '/api/server/ping' } },
  ] }).deps), false, 'a file that sends no key');
  assert.equal(await connectionCarriesPersonKey('immichframe', 'gone', fakeWorld({ key: 'person' }).deps), false, 'an app that is not installed');
});

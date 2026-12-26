/**
 * Drive's door into the Control Panel (lib/drive/door.ts) and what the keeper tells Drive of apps' own files: only
 * youeye-drive's address with its key, never through Caddy; a key only for a person in Drive's config whom the app
 * admits, for an installed app with drive:; made once on first need, recorded as used by Drive, made again once when
 * the app refuses it. The config's apps carry their files, and Drive's network rules reach only those apps.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { driveAppStarted, driveKey, driveKeyRefused, ensureDriveDoorToken, openDriveDoor, readDoorRequest, readStartedRequest, sha256, type DriveDoorDeps } from '../src/lib/drive/door';
import { driveFilesSummary, renderDriveDeclaration } from '../src/lib/drive/app-files';
import { openDoor } from '../src/app/api/internal/drive/handler';
import { buildDriveConfig, type DriveConfig } from '../src/lib/drive/config';
import { driveAclRules } from '../src/lib/drive/container';
import type { SetupStep } from '../src/lib/market/app-format/schema';
import type { SetupHttpRequest, SetupTransport } from '../src/lib/market/setup-runner';
import type { AppManifest, InstallMetadata, SetupFile } from '../src/lib/market/types';
import { keyEngine, personKeyHeader, type KeyPerson } from '../src/lib/vault/keys';
import { vaultStoreAt } from '../src/lib/vault/store';
import { immichDrive, nextcloudDrive, paperlessDrive } from './fixtures/drive-apps';

const KEY = 'd'.repeat(64);
const DRIVE = '10.0.0.20';
const STARTED = '2026-12-26T10:00:00.123456789Z';
const ANA: KeyPerson = { id: '6f1c2a4e-1b2c-4d5e-8f90-0a1b2c3d4e5f', username: 'ana', email: 'ana@example.test', name: 'Ana', active: true };
const BEN: KeyPerson = { id: '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', username: 'ben', email: 'ben@example.test', name: 'Ben', active: true };
const CAL: KeyPerson = { id: '9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b', username: 'cal', email: 'cal@example.test', name: 'Cal', active: true };

const flag = process.env.YOUEYE_PEER_HEADER;
test.beforeEach(() => { process.env.YOUEYE_PEER_HEADER = '1'; });
test.after(() => { if (flag === undefined) delete process.env.YOUEYE_PEER_HEADER; else process.env.YOUEYE_PEER_HEADER = flag; });

function knock(headers: Record<string, string> = {}): Headers {
  return new Headers({ 'x-youeye-peer': DRIVE, 'x-youeye-forwarded': '0', authorization: `Bearer ${KEY}`, ...headers });
}

/** The app makes a key for a person who has an account in it (ana and ben opened it once; cal never did). */
function fakeApp() {
  const keys = new Map<string, string>();
  const accounts = new Set([ANA.id, BEN.id]);
  let made = 0;
  let refuseAll = false;
  const transport: SetupTransport = {
    async address() { return '10.76.0.2'; },
    async fetch(_url: string, request: SetupHttpRequest) {
      const auth = request.headers.Authorization ?? '';
      const [user, key] = Buffer.from(auth.replace(/^Basic /, ''), 'base64').toString('utf8').split(':');
      return { status: !refuseAll && keys.get(key) === user ? 200 : 401, body: '' };
    },
    async exec(_container, argv) {
      if (argv[0] !== 'make-key' || !accounts.has(argv[1])) return { exitCode: 1, stdout: '', stderr: 'no such user' };
      const key = `key-${argv[1].slice(0, 4)}-${++made}`;
      keys.set(key, `nc-${argv[1]}`);
      return { exitCode: 0, stdout: `${key}\n`, stderr: '' };
    },
    async writeFile() {},
    async restart() {},
    async sleep() {},
  };
  return { keys, transport, made: () => made, refuseAll: (value: boolean) => { refuseAll = value; } };
}

const apiUser: SetupFile = {
  name: 'setup/api-user.yaml', for: 'api-user',
  steps: [
    { exec: { run: ['make-key', '${person.sub}'], save: { made: '$' } } },
    { keep: { into: 'vault', name: 'key', value: '${vars.made}' } },
    { keep: { into: 'vault', name: 'user', value: 'nc-${person.sub}' } },
  ] as SetupStep[],
};

function manifest(provision = 'setup'): AppManifest {
  return {
    metadata: { name: 'Cloud' },
    containers: [{ name: 'main', type: 'oci', primary: true, image: 'x', port: 8080, environment: {}, volumes: [], network: 'isolated' }],
    setups: provision === 'setup' ? [apiUser] : [],
    api: { auth: [{ id: 'own', principal: 'user', scheme: 'basic', provision, check: '/check' }] },
    drive: nextcloudDrive,
  } as unknown as AppManifest;
}

function config(files: string[] = [ANA.id, BEN.id, CAL.id]): DriveConfig {
  return {
    schema: 'youeye.drive.config.v1',
    people: [ANA, BEN, CAL].map((person, index) => ({ id: person.id, username: person.username, uid: 20001 + index, home: true })),
    shared: [],
    apps: [{ id: 'cloud', name: 'Cloud', folders: [], files: { name: 'Cloud', kind: 'webdav', view: 'files', write: true, upload: true, people: files } }],
  };
}

async function box(work: (input: { deps: DriveDoorDeps; fake: ReturnType<typeof fakeApp>; vault: ReturnType<typeof vaultStoreAt>;
  state: { config: DriveConfig | null; admitted: Set<string>; app: AppManifest | null; provision: string } }) => Promise<void>) {
  const base = await mkdtemp(path.join(tmpdir(), 'drive-door-'));
  const fake = fakeApp();
  const vault = vaultStoreAt(base);
  const people = new Map([ANA, BEN, CAL].map(person => [person.id, person]));
  const state = { config: config() as DriveConfig | null, admitted: new Set([ANA.id, BEN.id, CAL.id]), app: manifest() as AppManifest | null, provision: 'setup' };
  const meta = { appId: 'cloud', lifecycleState: 'active' } as InstallMetadata;
  const engine = keyEngine({
    vault, transport: fake.transport,
    readApp: async (appId) => (appId === 'cloud' && state.app ? { manifest: state.app, meta } : null),
    variables: async () => ({ app: { id: 'cloud' }, secret: {} } as never),
    containers: () => ({ main: 'app-cloud-main' }),
    lock: async (_appId, run) => run(),
    person: async (id) => people.get(id) ?? null,
  });
  const deps: DriveDoorDeps = {
    token: async () => KEY,
    driveAddress: async () => DRIVE,
    config: () => state.config,
    admitted: async (_app, person) => state.admitted.has(person),
    app: async (appId) => (appId === 'cloud' && state.app ? { meta, manifest: state.app } : null),
    base: async () => 'http://10.76.0.2:8080',
    keyFor: (appId, personId, make) => engine.personKeyFor(appId, personId, 'Drive', { make }),
    header: async (scheme, key, username) => personKeyHeader(scheme, key, username),
    entry: (appId, personId) => vault.read(appId, personId),
    refused: (appId, personId, key) => engine.personKeyRefused(appId, personId, key),
    identityDown: async () => false,
    started: async () => STARTED,
  };
  try {
    await work({ deps, fake, vault, state });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test('only youeye-drive, straight over the container network with its key, is let in', async () => {
  await box(async ({ deps }) => {
    assert.deepEqual(await openDriveDoor(knock(), deps), { ok: true });
    assert.deepEqual(await openDriveDoor(knock({ 'x-youeye-peer': '::ffff:10.0.0.20' }), deps), { ok: true });
    const refused = async (headers: Headers, given = deps) => {
      const opened = await openDriveDoor(headers, given);
      assert.ok('refusal' in opened);
      return opened.refusal;
    };
    // Through one of Caddy's routes, from another container, with another key or none: nothing says the door is here.
    assert.equal((await refused(knock({ 'x-youeye-forwarded': '1' }))).status, 404);
    assert.equal((await refused(knock({ 'x-youeye-peer': '10.0.0.19' }))).status, 404);
    assert.equal((await refused(knock({ authorization: `Bearer ${'e'.repeat(64)}` }))).status, 401);
    assert.equal((await refused(knock({ authorization: 'Bearer short' }))).status, 401);
    assert.equal((await refused(knock({ authorization: '' }))).status, 401);
    assert.equal((await refused(knock(), { ...deps, token: async () => '' })).status, 503);
    assert.equal((await refused(knock(), { ...deps, driveAddress: async () => null })).status, 404);
    // Without the launcher's flag the peer header is a client's.
    delete process.env.YOUEYE_PEER_HEADER;
    assert.equal((await refused(knock())).status, 404);
  });
  assert.deepEqual(readDoorRequest({ app: 'cloud', person: ANA.id, make: true }), { app: 'cloud', person: ANA.id, make: true });
  assert.equal(readDoorRequest({ app: '../x', person: ANA.id }), null);
  assert.equal(readDoorRequest({ app: 'cloud', person: ANA.id, make: 'yes' }), null);
  assert.equal(readDoorRequest({ app: 'cloud', person: ANA.id, key_sha256: 'abc' }), null);
  assert.equal(readDoorRequest([]), null);
});

test('when an office app was last started: told to Drive alone, for an office app in its config and no other', async () => {
  await box(async ({ deps, state }) => {
    const wopi = { discovery: 'http://10.76.0.2:8080/hosting/discovery', gateway: '10.76.0.1', clients: '10.76.0.0/27' };
    const office = { app: 'cloud', name: 'Cloud', origin: 'https://cloud.example.com', people: [ANA.id] };
    state.config = { ...config(), handlers: [{ ...office, wopi }, { ...office, app: 'diagrams', files: [{ types: ['txt'], url: '/', write: false, by: 'link' }] }] };
    assert.deepEqual(await driveAppStarted({ app: 'cloud' }, deps), { started: STARTED });
    // Any other app is not said to be here: one that opens files itself, one with files in Drive, one not installed.
    for (const app of ['diagrams', 'photos']) assert.equal(await driveAppStarted({ app }, deps), undefined);
    state.config = config();
    assert.equal(await driveAppStarted({ app: 'cloud' }, deps), undefined);
    // Not known now: no config yet, a container that never started, an app being changed or whose manifest is not readable.
    state.config = null;
    assert.deepEqual(await driveAppStarted({ app: 'cloud' }, deps), { started: null });
    state.config = { ...config(), handlers: [{ ...office, wopi }] };
    assert.deepEqual(await driveAppStarted({ app: 'cloud' }, { ...deps, started: async () => null }), { started: null });
    assert.deepEqual(await driveAppStarted({ app: 'cloud' }, { ...deps, started: async () => { throw new Error('no answer'); } }), { started: null });
    state.app = null;
    assert.deepEqual(await driveAppStarted({ app: 'cloud' }, deps), { started: null });

    // The same door as for a key: the right key from Drive's address, straight over the container network.
    const ask = async (headers: Headers, body: unknown = { app: 'cloud' }) => {
      const args = await openDoor(new Request('http://10.0.0.16:3000/api/internal/drive/app-started', { method: 'POST', headers, body: JSON.stringify(body) }),
        readStartedRequest, 'The request names no app', deps);
      return args instanceof Response ? args.status : args;
    };
    assert.deepEqual(await ask(knock()), { app: 'cloud' });
    assert.equal(await ask(knock({ authorization: `Bearer ${'e'.repeat(64)}` })), 401);
    assert.equal(await ask(knock({ 'x-youeye-peer': '10.0.0.19' })), 404);
    assert.equal(await ask(knock({ 'x-youeye-forwarded': '1' })), 404);
    for (const body of [{}, { app: '../x' }, { app: 5 }, []]) assert.equal(await ask(knock(), body), 400);
  });
});

test('a key on first need, made once, with the app\'s address, its header and the declaration filled in', async () => {
  await box(async ({ deps, fake, vault }) => {
    const first = await driveKey({ app: 'cloud', person: ANA.id, make: true }, deps);
    assert.ok('answer' in first, JSON.stringify(first));
    const user = `nc-${ANA.id}`;
    assert.equal(first.answer.base, 'http://10.76.0.2:8080');
    assert.equal(first.answer.drive.webdav?.path, `/remote.php/dav/files/${user}`);
    assert.equal(first.answer.drive.webdav?.open, '/apps/files/files?dir={dir}');
    const entry = await vault.read('cloud', ANA.id);
    assert.ok(entry);
    assert.deepEqual(first.answer.header, { name: 'Authorization', value: `Basic ${Buffer.from(`${user}:${entry.key}`).toString('base64')}` });
    assert.equal(first.answer.key_sha256, sha256(entry.key));
    // Never the vault entry.
    assert.ok(!JSON.stringify(first).includes('"kept"'));
    // Asked again: the same key, nothing made; the person's page says Drive used it.
    const again = await driveKey({ app: 'cloud', person: ANA.id, make: true }, deps);
    assert.ok('answer' in again);
    assert.equal(again.answer.key_sha256, first.answer.key_sha256);
    assert.equal(fake.made(), 1);
    assert.ok((await vault.read('cloud', ANA.id))?.used?.Drive, 'Last used by Drive');
  });
});

test('no key for a person outside Drive\'s config, one the app does not admit, a removed person or an app without drive:', async () => {
  await box(async ({ deps, state, fake }) => {
    const ask = (person: string, make = true) => driveKey({ app: 'cloud', person, make }, deps);
    state.config = config([ANA.id]);
    assert.deepEqual(await ask(BEN.id), { reason: 'not_installed' });
    state.config = config();
    state.admitted.delete(BEN.id);
    assert.deepEqual(await ask(BEN.id), { reason: 'not_installed' });
    assert.deepEqual(await driveKey({ app: 'other', person: ANA.id, make: true }, deps), { reason: 'not_installed' });
    assert.deepEqual(await driveKey({ app: 'cloud', person: '11111111-1111-4111-8111-111111111111', make: true }, deps), { reason: 'not_installed' });
    // YouEye ID can't say who the app admits, or the keeper wrote no config yet: try again.
    assert.deepEqual(await driveKey({ app: 'cloud', person: ANA.id, make: true }, { ...deps, admitted: async () => { throw new Error('down'); } }), { reason: 'busy' });
    // Its manifest can't be read (the database starting): the app is not gone, so its folder is not either.
    assert.deepEqual(await driveKey({ app: 'cloud', person: ANA.id, make: true }, { ...deps, app: async () => { throw Object.assign(new Error('no answer'), { code: 'frozen-manifest-unread' }); } }), { reason: 'busy' });
    state.config = null;
    assert.deepEqual(await ask(ANA.id), { reason: 'busy' });
    state.config = config();
    const withoutDrive = { ...manifest(), drive: undefined } as AppManifest;
    state.app = withoutDrive;
    assert.deepEqual(await ask(ANA.id), { reason: 'not_installed' });
    state.app = manifest();
    // A person turned off or removed: the engine has no key for them.
    assert.deepEqual(await driveKey({ app: 'cloud', person: ANA.id, make: true }, { ...deps, keyFor: async () => { throw Object.assign(new Error('gone'), { code: 'no_person' }); } }), { reason: 'not_installed' });
    // An app being updated: try again in a moment.
    assert.deepEqual(await driveKey({ app: 'cloud', person: ANA.id, make: true }, { ...deps, keyFor: async () => { throw Object.assign(new Error('busy'), { name: 'AppLifecycleBusyError' }); } }), { reason: 'busy' });
    assert.equal(fake.made(), 0);
  });
});

test('no key yet, a person who never opened the app, and a pasted key: each its own state', async () => {
  await box(async ({ deps, state, vault, fake }) => {
    // Listing only (make: false): nothing made, "Your key is made when you open this".
    assert.deepEqual(await driveKey({ app: 'cloud', person: ANA.id, make: false }, deps), { reason: 'no_key' });
    assert.equal(fake.made(), 0);
    // Cal has no account in the app: no key can be made, "Open Cloud once".
    assert.deepEqual(await driveKey({ app: 'cloud', person: CAL.id, make: true }, deps), { reason: 'add_key' });
    // An app that takes only pasted keys (Nextcloud's app password from Keys and access): "Add key" until one is
    // there; a pasted key keeps no user, so the person's own user name is sent with it.
    state.app = manifest('manual');
    assert.deepEqual(await driveKey({ app: 'cloud', person: BEN.id, make: false }, deps), { reason: 'add_key' });
    const now = new Date().toISOString();
    await vault.write({ schema: 'youeye.vault-entry.v1', app: 'cloud', person: BEN.id, auth: 'own', key: 'pasted-app-password', made: 'manual', created_at: now });
    const pasted = await driveKey({ app: 'cloud', person: BEN.id, make: false }, deps);
    assert.ok('answer' in pasted, JSON.stringify(pasted));
    assert.equal(pasted.answer.drive.webdav?.path, '/remote.php/dav/files/ben');
    assert.deepEqual(pasted.answer.header, { name: 'Authorization', value: `Basic ${Buffer.from('ben:pasted-app-password').toString('base64')}` });
  });
});

test('a refused key is made again once, then the person makes a new one; only the key they have now counts', async () => {
  await box(async ({ deps, fake, vault }) => {
    const first = await driveKey({ app: 'cloud', person: ANA.id, make: true }, deps);
    assert.ok('answer' in first);
    // A report about another key (replaced meanwhile, or made up) changes nothing.
    assert.deepEqual(await driveKeyRefused({ app: 'cloud', person: ANA.id, keySha256: 'f'.repeat(64) }, deps), { outcome: 'ignored' });
    // The key works on the app's check path: the refusal was about something else.
    assert.deepEqual(await driveKeyRefused({ app: 'cloud', person: ANA.id, keySha256: first.answer.key_sha256 }, deps), { outcome: 'works' });
    fake.refuseAll(true);
    assert.deepEqual(await driveKeyRefused({ app: 'cloud', person: ANA.id, keySha256: first.answer.key_sha256 }, deps), { outcome: 'remade' });
    assert.equal(fake.made(), 2);
    const second = await driveKey({ app: 'cloud', person: ANA.id, make: true }, deps);
    assert.ok('answer' in second);
    assert.notEqual(second.answer.key_sha256, first.answer.key_sha256);
    // Refused again at once: not made a third time; the person sees "Make a new one".
    assert.deepEqual(await driveKeyRefused({ app: 'cloud', person: ANA.id, keySha256: second.answer.key_sha256 }, deps), { outcome: 'add_key' });
    assert.equal(fake.made(), 2);
    assert.ok((await vault.read('cloud', ANA.id))?.refused_at);
    assert.deepEqual(await driveKey({ app: 'cloud', person: ANA.id, make: true }, deps), { reason: 'refused' });
    // Someone outside the config can't report a refusal either.
    assert.deepEqual(await driveKeyRefused({ app: 'cloud', person: '11111111-1111-4111-8111-111111111111', keySha256: second.answer.key_sha256 }, deps), { outcome: 'ignored' });
  });
});

test('values are filled in encoded in paths, as they are in queries, bodies and forms; a missing one asks for a new key', () => {
  const who = { sub: ANA.id, username: 'ana' };
  const webdav = renderDriveDeclaration(nextcloudDrive, who, { user: 'Ana Smith/1' });
  assert.equal(webdav.webdav?.path, '/remote.php/dav/files/Ana%20Smith%2F1');
  assert.equal(webdav.webdav?.user, 'Ana Smith/1');
  const tree = renderDriveDeclaration({ ...paperlessDrive, tree: [{ ...paperlessDrive.tree[0],
    files: { ...paperlessDrive.tree[0].files, path: '/api/${vault.space}/documents/', query: { owner: '${person.username}', page_size: '100' } },
    upload: { ...paperlessDrive.tree[0].upload, form: { title: '${file.name}', owner: '${vault.space}' } } }] }, who, { space: 'a b' });
  assert.equal(tree.tree?.[0].files.path, '/api/a%20b/documents/');
  assert.deepEqual(tree.tree?.[0].files.query, { owner: 'ana', page_size: '100' });
  assert.deepEqual(tree.tree?.[0].upload?.form, { title: '${file.name}', owner: 'a b' });
  // {id} and ${file.*} are Drive's to fill in.
  assert.equal(renderDriveDeclaration(immichDrive, who, {}).tree?.[1].files.path, '/api/albums/{id}');
  assert.throws(() => renderDriveDeclaration({ ...nextcloudDrive, webdav: { path: '/dav/${vault.space}' } }, who, {}), /vault\.space/);
});

test('the config carries each app\'s files for the people it admits; the network rules reach only those apps', () => {
  const people = [ANA, BEN].map(person => ({ id: person.id, username: person.username, is_active: true }));
  const homes = [{ person: ANA.id, uid: 20001, pool: 'default' }, { person: BEN.id, uid: 20002, pool: 'default' }];
  const built = buildDriveConfig({
    people, homes, mountedHomes: new Set([ANA.id, BEN.id]), mountedShared: [], folders: [], settings: { shared: {}, defaultHomeLimitBytes: null } as never,
    apps: [
      { id: 'photos', name: 'Photos', folders: [], files: { ...driveFilesSummary(immichDrive, 'Immich'), people: [ANA.id, CAL.id] } },
      { id: 'docs', name: 'Paperless', folders: [], files: { ...driveFilesSummary(paperlessDrive, 'Paperless'), people: [] } },
      // Names Drive could not make a folder of: the app's id at the last.
      { id: 'dots', name: '..', folders: [], files: { ...driveFilesSummary({ ...nextcloudDrive, name: undefined }, '..'), people: [] } },
      { id: 'media', name: 'Photos/Videos', folders: [], files: { ...driveFilesSummary({ ...nextcloudDrive, name: undefined }, 'Photos/Videos'), people: [] } },
      // Neither shared folders nor files: no entry.
      { id: 'notes', name: 'Notes', folders: [] },
      { id: 'bad', name: 'Bad', folders: [], files: { name: 'Bad', kind: 'ftp' as never, view: 'files', write: false, upload: false, people: [ANA.id] } },
    ],
  });
  assert.deepEqual(built.apps, [
    { id: 'docs', name: 'Paperless', folders: [], files: { name: 'Paperless', kind: 'tree', view: 'documents', write: true, upload: true, people: [] } },
    { id: 'dots', name: '..', folders: [], files: { name: 'dots', kind: 'webdav', view: 'files', write: true, upload: true, people: [] } },
    { id: 'media', name: 'Photos/Videos', folders: [], files: { name: 'Photos-Videos', kind: 'webdav', view: 'files', write: true, upload: true, people: [] } },
    // Cal has no Home: not in the config, so not among the app's people either.
    { id: 'photos', name: 'Photos', folders: [], files: { name: 'Photos', kind: 'tree', view: 'photos', write: true, upload: true, people: [ANA.id] } },
  ]);
  const readOnly = driveFilesSummary({ ...nextcloudDrive, webdav: { path: '/dav' } }, 'Nextcloud');
  assert.deepEqual([readOnly.write, readOnly.upload], [false, false]);
  // Deletes alone: it can be changed, and takes no new files.
  const deletesOnly = driveFilesSummary({ ...immichDrive, tree: immichDrive.tree!.map(entry =>
    ({ ...entry, upload: undefined, files: { ...entry.files, delete: { path: '/api/assets/{id}' } } })) }, 'Immich');
  assert.deepEqual([deletesOnly.write, deletesOnly.upload], [true, false]);
  const rules = driveAclRules('10.0.0.13', '10.0.0.16', '10.0.0.18', '10.0.0.15', [
    { app: 'photos', address: '10.76.0.2', port: 2283 }, { app: 'photos', address: '10.76.0.2', port: 2283 },
    { app: 'docs', address: '10.76.0.34', port: 8000 }, { app: 'odd', address: '10.76.0.0/16', port: 80 },
  ]);
  assert.deepEqual(rules.egress.map(rule => `${rule.destination}:${rule.destination_port}`),
    ['10.0.0.18/32:3001', '10.0.0.15/32:3000', '10.0.0.16/32:3000', '10.76.0.34/32:8000', '10.76.0.2/32:2283']);
  // Before any app has files: YouEye ID, the dashboard and the door only.
  assert.equal(driveAclRules('10.0.0.13', '10.0.0.16', '10.0.0.18', '10.0.0.15').egress.length, 3);
});

test('Drive\'s door key is made once, the Control Panel\'s copy apart from Drive\'s', async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'drive-door-key-'));
  try {
    const own = path.join(base, 'settings', 'drive-door-token');
    const drive = path.join(base, 'drive');
    const token = await ensureDriveDoorToken(own, drive);
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.equal(await ensureDriveDoorToken(own, drive), token);
    assert.equal((await readFile(path.join(drive, 'drive-door-token'), 'utf8')).trim(), token);
    assert.equal((await stat(path.join(drive, 'drive-door-token'))).mode & 0o777, 0o600);
    assert.equal((await stat(own)).mode & 0o777, 0o600);
    // Drive's copy changed (Drive can write its folder): put back from the Control Panel's own.
    await writeFile(path.join(drive, 'drive-door-token'), 'x');
    assert.equal(await ensureDriveDoorToken(own, drive), token);
    assert.equal((await readFile(path.join(drive, 'drive-door-token'), 'utf8')).trim(), token);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

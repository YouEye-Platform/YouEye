// Each person's own app keys (lib/vault/keys.ts) against a fake app: made on first need with the app's api-user file,
// made again once when the app refuses one, then "Add key"; a pasted key is tried on the app's check path; removed keys
// go from the app too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { SetupStep } from '../src/lib/market/app-format/schema';
import type { SetupHttpRequest, SetupTransport } from '../src/lib/market/setup-runner';
import type { AppManifest, ContainerSpec, InstallMetadata, SetupFile } from '../src/lib/market/types';
import { DRIVE_FIRST_NEED_PAUSE_MS, keyEngine, personKeyHeader, PersonKeyError, type KeyPerson } from '../src/lib/vault/keys';
import { VAULT_ENTRY_SCHEMA, vaultStoreAt } from '../src/lib/vault/store';

const ANA: KeyPerson = { id: '6f1c2a4e-1b2c-4d5e-8f90-0a1b2c3d4e5f', username: 'ana', email: 'ana@example.test', name: 'Ana', active: true };
const BEN: KeyPerson = { id: '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', username: 'ben', email: 'ben@example.test', name: 'Ben', active: true };
const NEW: KeyPerson = { id: '9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b', username: 'newcomer', email: 'n@example.test', name: 'N', active: true };

/** The app: keys by owner; a person who never opened it has no account, so no key can be made for them. */
function fakeApp() {
  const keys = new Map<string, string>();
  const accounts = new Set([ANA.id, BEN.id]);
  let made = 0;
  let answer: number | undefined;
  const runs: string[] = [];
  const transport: SetupTransport = {
    async address() { return '10.10.0.2'; },
    async fetch(url: string, request: SetupHttpRequest) {
      const { pathname } = new URL(url);
      if (answer) return { status: answer, body: '' };
      const auth = request.headers.Authorization ?? request.headers['X-Api-Key'] ?? '';
      const key = auth.replace(/^(Bearer|Token) /, '');
      runs.push(`GET ${pathname}`);
      const owner = keys.get(key);
      if (pathname === '/api/users/me' && owner) return { status: 200, body: JSON.stringify({ oauthId: owner }) };
      return { status: 401, body: '' };
    },
    async exec(_container, argv) {
      runs.push(argv[0]);
      if (argv[0] === 'make-key') {
        if (!accounts.has(argv[1])) return { exitCode: 1, stdout: '', stderr: 'no such user' };
        const key = `key-${argv[1].slice(0, 4)}-${++made}`;
        keys.set(key, argv[1]);
        return { exitCode: 0, stdout: `Creating a key…\n${key}\n`, stderr: '' };
      }
      if (argv[0] === 'delete-key') {
        keys.delete(argv[1]);
        runs.push(`delete-key by ${argv[2] ?? ''}`);
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    async writeFile() {},
    async restart() {},
    async sleep() {},
  };
  return { keys, accounts, runs, transport, answer: (status?: number) => { answer = status; } };
}

const apiUser: SetupFile = {
  name: 'setup/api-user.yaml', for: 'api-user',
  steps: [
    { exec: { run: ['make-key', '${person.sub}'], save: { made: '$' } } },
    { http: { path: '/api/users/me', headers: { Authorization: 'Bearer ${vars.made}' }, save: { owner: 'oauthId' } } },
    { keep: { into: 'vault', name: 'key', value: '${vars.made}', if: { equals: ['${vars.owner}', '${person.sub}'] } } },
  ] as SetupStep[],
  remove: [{ exec: { run: ['delete-key', '${vault.key}'] } }] as SetupStep[],
};

function container(name: string, port?: number): ContainerSpec {
  return { name, type: 'oci', primary: name === 'main', image: 'x', port, environment: {}, volumes: [], network: 'isolated' };
}

function manifest(auth: Record<string, unknown>, setups: SetupFile[] = [apiUser]): AppManifest {
  return { metadata: { name: 'Photos' }, containers: [container('main', 8080)], setups, api: { auth: [{ id: 'own', principal: 'user', ...auth }] } } as unknown as AppManifest;
}

async function box(app: AppManifest, work: (engine: ReturnType<typeof keyEngine>, fake: ReturnType<typeof fakeApp>, vault: ReturnType<typeof vaultStoreAt>, people: Map<string, KeyPerson>) => Promise<void>, now?: () => Date) {
  const base = await mkdtemp(path.join(tmpdir(), 'app-keys-'));
  const fake = fakeApp();
  const vault = vaultStoreAt(base);
  const people = new Map([ANA, BEN, NEW].map((person) => [person.id, person]));
  const engine = keyEngine({
    vault, transport: fake.transport,
    readApp: async (appId) => (appId === 'photos' ? { manifest: app, meta: { appId: 'photos' } as InstallMetadata } : null),
    variables: async () => ({ app: { id: 'photos' }, secret: {} } as never),
    containers: () => ({ main: 'app-photos-main' }),
    lock: async (appId, run) => { if (busyApps.has(appId)) throw new Error(`${appId} is busy`); return run(); },
    person: async (id) => people.get(id) ?? null,
    ...(now ? { now } : {}),
  });
  try {
    await work(engine, fake, vault, people);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

/** Apps whose lifecycle lock is taken (an update): a run on them throws at once. */
const busyApps = new Set<string>();

const isKeyError = (code: string) => (error: unknown) => error instanceof PersonKeyError && error.code === code;

test('two people each get their own key on first need; the next need uses it without a run', async () => {
  await box(manifest({ scheme: 'bearer', provision: 'setup', hint: 'Account settings → API keys' }), async (engine, fake, vault) => {
    const ana = await engine.personKeyFor('photos', ANA.id);
    const ben = await engine.personKeyFor('photos', BEN.id);
    assert.notEqual(ana.key, ben.key);
    assert.equal(fake.keys.get(ana.key), ANA.id);
    assert.equal(fake.keys.get(ben.key), BEN.id);
    assert.deepEqual({ ...(await vault.read('photos', ANA.id)), created_at: 'x' },
      { schema: 'youeye.vault-entry.v1', app: 'photos', person: ANA.id, auth: 'own', key: ana.key, made: 'setup', created_at: 'x' });
    const runs = fake.runs.length;
    assert.equal((await engine.personKeyFor('photos', ANA.id)).key, ana.key);
    assert.equal(fake.runs.length, runs);
    // Two first needs at once make one key.
    await vault.remove('photos', ANA.id);
    const [one, two] = await Promise.all([engine.personKeyFor('photos', ANA.id), engine.personKeyFor('photos', ANA.id)]);
    assert.equal(one.key, two.key);
  });
});

test('a refused key is made again once, the old one removed in the app; refused again, the person adds one', async () => {
  await box(manifest({ scheme: 'bearer', provision: 'setup', hint: 'Account settings → API keys' }), async (engine, fake, vault) => {
    const first = (await engine.personKeyFor('photos', ANA.id)).key;
    assert.equal(await engine.personKeyRefused('photos', ANA.id, 'some-older-key'), 'ignored');
    assert.equal(await engine.personKeyRefused('photos', ANA.id, first), 'remade');
    const second = await vault.read('photos', ANA.id);
    assert.notEqual(second?.key, first);
    assert.equal(second?.remade, true);
    assert.equal(fake.keys.has(first), false, 'the remove: steps took the old key from the app');
    assert.equal(await engine.personKeyRefused('photos', ANA.id, second!.key), 'add_key');
    assert.ok((await vault.read('photos', ANA.id))?.refused_at);
    await assert.rejects(engine.personKeyFor('photos', ANA.id), (error: unknown) =>
      isKeyError('add_key')(error) && (error as PersonKeyError).hint === 'Account settings → API keys');
    // "Make a new one" starts over.
    const fresh = await engine.makePersonKey('photos', ANA.id);
    assert.equal(fresh.remade, undefined);
    assert.equal((await engine.personKeyFor('photos', ANA.id)).key, fresh.key);
  });
});

test('a refusal weeks after a key was made again is made again too; one right after it was made is not', async () => {
  await box(manifest({ scheme: 'bearer', provision: 'setup' }), async (engine, _fake, vault) => {
    const day = 24 * 60 * 60 * 1000;
    // Made again after an earlier refusal a month ago, used since; now the app refuses it (deleted there again).
    await vault.write({
      schema: VAULT_ENTRY_SCHEMA, app: 'photos', person: ANA.id, auth: 'own', key: 'remade-last-month', made: 'setup',
      created_at: new Date(Date.now() - 30 * day).toISOString(), remade: true, used: { ImmichFrame: new Date(Date.now() - day).toISOString() },
    });
    assert.equal(await engine.personKeyRefused('photos', ANA.id, 'remade-last-month'), 'remade');
    const fresh = await vault.read('photos', ANA.id);
    assert.notEqual(fresh?.key, 'remade-last-month');
    assert.equal(fresh?.refused_at, undefined);
    // An app that refuses every new key at once: the next refusal is the person's to fix, not another key.
    assert.equal(await engine.personKeyRefused('photos', ANA.id, fresh!.key), 'add_key');
    assert.ok((await vault.read('photos', ANA.id))?.refused_at);
  });
});

test('a person who never opened the app gets "Add key", and the next need waits instead of trying again', async () => {
  await box(manifest({ scheme: 'bearer', provision: 'setup', hint: 'Open the app once' }), async (engine, fake, vault) => {
    await assert.rejects(engine.personKeyFor('photos', NEW.id), isKeyError('add_key'));
    const runs = fake.runs.length;
    await assert.rejects(engine.personKeyFor('photos', NEW.id), isKeyError('add_key'));
    assert.equal(fake.runs.length, runs);
    assert.equal(await vault.read('photos', NEW.id), null);
    fake.accounts.add(NEW.id);
    assert.ok((await engine.makePersonKey('photos', NEW.id)).key);
  });
});

test("Drive's shorter pause: a person who opens the app after Drive's \"Open it once\" gets the key within a minute", async () => {
  let now = Date.parse('2026-12-22T10:00:00Z');
  await box(manifest({ scheme: 'bearer', provision: 'setup', hint: 'Open the app once' }), async (engine, fake) => {
    const drive = { pauseMs: DRIVE_FIRST_NEED_PAUSE_MS };
    await assert.rejects(engine.personKeyFor('photos', NEW.id, 'Drive', drive), isKeyError('add_key'));
    const runs = fake.runs.length;
    fake.accounts.add(NEW.id);
    // Within Drive's pause: no run. A connection's need waits its own, longer pause.
    now += DRIVE_FIRST_NEED_PAUSE_MS - 1000;
    await assert.rejects(engine.personKeyFor('photos', NEW.id, 'Drive', drive), isKeyError('add_key'));
    now += 2000;
    await assert.rejects(engine.personKeyFor('photos', NEW.id, 'a connection'), isKeyError('add_key'));
    assert.equal(fake.runs.length, runs);
    // After it: made.
    assert.ok((await engine.personKeyFor('photos', NEW.id, 'Drive', drive)).key);
    assert.ok(fake.runs.length > runs);
  }, () => new Date(now));
});

test('a key made for someone else is never kept', async () => {
  await box(manifest({ scheme: 'bearer', provision: 'setup' }), async (engine, fake, vault) => {
    // The app hands back another person's key (its lookup by account went wrong).
    const exec = fake.transport.exec.bind(fake.transport);
    fake.transport.exec = async (container, argv, timeout) => exec(container, argv[0] === 'make-key' ? ['make-key', BEN.id] : argv, timeout);
    await assert.rejects(engine.makePersonKey('photos', ANA.id), (error: unknown) => isKeyError('add_key')(error) && /kept no key/.test(String((error as Error).message)));
    assert.equal(await vault.read('photos', ANA.id), null);
  });
});

test('a pasted key is tried on the check path: refused is not kept, a working one is, an app that cannot answer keeps it unchecked', async () => {
  await box(manifest({ scheme: 'token', provision: 'manual', check: '/api/users/me', hint: 'Profile → Auth token' }, []), async (engine, fake, vault) => {
    fake.keys.set('pasted-good', ANA.id);
    await assert.rejects(engine.addPersonKey('photos', ANA.id, 'pasted-bad'), isKeyError('refused'));
    assert.equal(await vault.read('photos', ANA.id), null);
    const added = await engine.addPersonKey('photos', ANA.id, '  pasted-good \n');
    assert.equal(added.entry.key, 'pasted-good');
    assert.equal(added.entry.made, 'manual');
    assert.equal(added.unchecked, undefined);
    fake.answer(502);
    assert.match((await engine.addPersonKey('photos', BEN.id, 'whatever-key')).unchecked ?? '', /could not check/);
    fake.answer(undefined);
    // An app that cannot make keys asks the person for one.
    await assert.rejects(engine.personKeyFor('photos', NEW.id), (error: unknown) => isKeyError('add_key')(error) && (error as PersonKeyError).hint === 'Profile → Auth token');
    await assert.rejects(engine.addPersonKey('photos', ANA.id, 'two\nlines'), isKeyError('refused'));
  });
});

test('removing a key removes it in the app; a person removed for good loses every key; a turned-off person gets none', async () => {
  await box(manifest({ scheme: 'bearer', provision: 'setup' }), async (engine, fake, vault, people) => {
    const ana = (await engine.personKeyFor('photos', ANA.id)).key;
    await engine.removePersonKey('photos', ANA.id);
    assert.equal(fake.keys.has(ana), false);
    assert.equal(await vault.read('photos', ANA.id), null);
    const ben = (await engine.personKeyFor('photos', BEN.id)).key;
    people.delete(BEN.id);
    await engine.forgetPersonKeys(BEN.id);
    assert.equal(fake.keys.has(ben), false);
    assert.deepEqual(await vault.personEntries(BEN.id), []);
    people.set(ANA.id, { ...ANA, active: false });
    await assert.rejects(engine.personKeyFor('photos', ANA.id), isKeyError('no_person'));
    await assert.rejects(engine.personKeyFor('other', NEW.id), isKeyError('not_installed'));
  });
});

test('the header a key goes in, by scheme', () => {
  assert.deepEqual(personKeyHeader('bearer', 'k', 'ana'), { name: 'Authorization', value: 'Bearer k' });
  assert.deepEqual(personKeyHeader('token', 'k', 'ana'), { name: 'Authorization', value: 'Token k' });
  assert.deepEqual(personKeyHeader('basic', 'k', 'ana'), { name: 'Authorization', value: `Basic ${Buffer.from('ana:k').toString('base64')}` });
  assert.deepEqual(personKeyHeader('header:X-Api-Key', 'k', 'ana'), { name: 'X-Api-Key', value: 'k' });
  assert.equal(personKeyHeader('cookie', 'k', 'ana'), null);
});

test('each user of a key is remembered with when it last used it, at most once a minute', async () => {
  await box(manifest({ scheme: 'bearer', provision: 'setup' }), async (engine, _fake, vault) => {
    await engine.personKeyFor('photos', ANA.id, 'Drive');
    await engine.personKeyFor('photos', ANA.id, 'Photo frame');
    await engine.personKeyFor('photos', ANA.id, 'bad\nlabel');
    const used = (await vault.read('photos', ANA.id))?.used ?? {};
    assert.deepEqual(Object.keys(used).sort(), ['Drive', 'Photo frame']);
  });
});

test('a refusal of a key the check path still takes is about something else: nothing is made again or marked', async () => {
  await box(manifest({ scheme: 'bearer', provision: 'setup', check: '/api/users/me' }), async (engine, fake, vault) => {
    const first = (await engine.personKeyFor('photos', ANA.id)).key;
    assert.equal(await engine.personKeyRefused('photos', ANA.id, first), 'works');
    const entry = await vault.read('photos', ANA.id);
    assert.equal(entry?.key, first);
    assert.equal(entry?.refused_at, undefined);
    assert.equal(fake.keys.has(first), true, 'the working key stays in the app');
    // A key the app no longer takes is made again, as without a check path.
    fake.keys.delete(first);
    assert.equal(await engine.personKeyRefused('photos', ANA.id, first), 'remade');
  });
});

test('a pasted key and a new key made at once: the vault holds one, and no key YouEye made is left in the app unrecorded', async () => {
  await box(manifest({ scheme: 'bearer', provision: 'setup', check: '/api/users/me' }), async (engine, fake, vault) => {
    await engine.personKeyFor('photos', ANA.id);
    fake.keys.set('pasted-good', ANA.id);
    await Promise.all([engine.addPersonKey('photos', ANA.id, 'pasted-good'), engine.makePersonKey('photos', ANA.id)]);
    const kept = (await vault.read('photos', ANA.id))?.key;
    const anas = [...fake.keys].filter(([, owner]) => owner === ANA.id).map(([key]) => key);
    assert.deepEqual(anas.filter((key) => key !== 'pasted-good'), kept === 'pasted-good' ? [] : [kept]);
  });
});

test('Remove while a new key is being made: nothing YouEye made is left in the app once the vault has no entry', async () => {
  await box(manifest({ scheme: 'bearer', provision: 'setup' }), async (engine, fake, vault) => {
    await engine.personKeyFor('photos', ANA.id);
    await Promise.all([engine.makePersonKey('photos', ANA.id), engine.removePersonKey('photos', ANA.id)]);
    const entry = await vault.read('photos', ANA.id);
    const anas = [...fake.keys].filter(([, owner]) => owner === ANA.id).map(([key]) => key);
    assert.deepEqual(anas, entry ? [entry.key] : []);
  });
});

test('a failed "Make a new one" keeps the old key working when the file has no remove: steps', async () => {
  const noRemove: SetupFile = { ...apiUser, remove: undefined };
  await box(manifest({ scheme: 'bearer', provision: 'setup' }, [noRemove]), async (engine, fake) => {
    const old = (await engine.personKeyFor('photos', ANA.id)).key;
    fake.answer(500);
    await assert.rejects(engine.makePersonKey('photos', ANA.id), isKeyError('add_key'));
    fake.answer(undefined);
    assert.equal((await engine.personKeyFor('photos', ANA.id)).key, old);
  });
});

test('a person removed for good: remove: runs with their values; a busy app keeps the entry until the next try', async () => {
  const named: SetupFile = { ...apiUser, remove: [{ exec: { run: ['delete-key', '${vault.key}', '${person.username}'] } }] as SetupStep[] };
  await box(manifest({ scheme: 'bearer', provision: 'setup' }, [named]), async (engine, fake, vault, people) => {
    const ben = (await engine.personKeyFor('photos', BEN.id)).key;
    people.delete(BEN.id);
    busyApps.add('photos');
    try {
      assert.equal(await engine.forgetPersonKeys(BEN.id, { id: BEN.id, username: 'ben', email: BEN.email, name: BEN.name }), 1);
      assert.ok(await vault.read('photos', BEN.id), 'kept for the next try');
      assert.ok(fake.keys.has(ben));
    } finally {
      busyApps.delete('photos');
    }
    // The hourly prune tries again with what is left of the person: their id.
    assert.equal(await engine.forgetPersonKeys(BEN.id), 0);
    assert.equal(fake.keys.has(ben), false);
    assert.equal(await vault.read('photos', BEN.id), null);
    // Right away with the values the account had.
    const ana = (await engine.personKeyFor('photos', ANA.id)).key;
    people.delete(ANA.id);
    assert.equal(await engine.forgetPersonKeys(ANA.id, { id: ANA.id, username: 'ana', email: ANA.email, name: ANA.name }), 0);
    assert.equal(fake.keys.has(ana), false);
    assert.ok(fake.runs.includes('delete-key by ana'));
  });
});

test('two users recording their use at once are both remembered', async () => {
  await box(manifest({ scheme: 'bearer', provision: 'setup' }), async (engine, _fake, vault) => {
    await engine.personKeyFor('photos', ANA.id);
    await Promise.all([engine.personKeyFor('photos', ANA.id, 'Drive'), engine.personKeyFor('photos', ANA.id, 'Photo frame')]);
    assert.deepEqual(Object.keys((await vault.read('photos', ANA.id))?.used ?? {}).sort(), ['Drive', 'Photo frame']);
  });
});

test('a pasted key for an app whose key scheme this YouEye does not know is kept unchecked', async () => {
  await box(manifest({ scheme: 'cookie', provision: 'manual', check: '/api/users/me' }, []), async (engine) => {
    assert.match((await engine.addPersonKey('photos', ANA.id, 'some-key')).unchecked ?? '', /scheme is unknown/);
  });
});

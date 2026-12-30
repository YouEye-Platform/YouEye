/**
 * Whose a connection is (`Bridge.person`) and what one whose file needed its person's key shows and does
 * (`lastWiring.needsKey`, `keyNeeded`): the store keeps both v1-compatible, the person adds their key for the
 * connection (or in Keys and access) and its file runs again, and a provider switch keeps the connection's person.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { PersonKeyError } from '../src/lib/vault/keys';
import { load } from './fixtures/market-world';

const ANNA = '5b1f0c1e-2d3a-4b5c-8d9e-0f1a2b3c4d5e';
const BEN = '9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d';

function store(records: unknown[]) {
  const file = JSON.stringify(records);
  return load('src/lib/bridges/store.ts', {
    'fs/promises': {
      lstat: async (p: string) => ({ isDirectory: () => !p.endsWith('.json'), isFile: () => p.endsWith('.json') }),
      chmod: async () => {}, mkdir: async () => {}, readFile: async () => file,
    },
    fs: { existsSync: () => true },
    './atomic-json-store': { writeJsonAtomically: async () => {} },
    '../incus/app-network-ipam': { withAppNetworkOperationLock: async (_l: string, _o: string, work: () => Promise<unknown>) => work() },
  });
}

const record = (extra: Record<string, unknown> = {}) => ({
  id: 'immichframe-to-immich', from: 'immichframe', to: 'immich', direction: 'one-way', approved: true, active: true,
  envMappings: [], approvedBy: 'settings', approvedAt: '2026-12-01T00:00:00Z', ...extra,
});
const failed = (extra: Record<string, unknown> = {}) => ({
  state: 'failed', at: '2026-12-02T10:00:00.000Z', step: 'setup/connect-immich.yaml step 1 (http)', reason: 'Immich made no key', ...extra,
});

test('store: person and needsKey are kept when valid, absent on older records, and dropped (not fatal) when unreadable', async () => {
  const [kept] = await store([record({ person: ANNA, lastWiring: failed({ needsKey: 'immich' }) })]).loadBridges();
  assert.equal(kept.person, ANNA);
  assert.equal(kept.lastWiring.needsKey, 'immich');
  const [older] = await store([record()]).loadBridges();
  assert.equal('person' in older, false);
  for (const person of [7, '', '../etc', 'a'.repeat(200)]) {
    const [read] = await store([record({ person })]).loadBridges();
    assert.equal(read.id, 'immichframe-to-immich', 'the record still loads');
    assert.equal('person' in read, false, `dropped: ${JSON.stringify(person).slice(0, 20)}`);
  }
  for (const needsKey of [7, 'Immich!', '../x']) {
    const [read] = await store([record({ lastWiring: failed({ needsKey }) })]).loadBridges();
    assert.equal('lastWiring' in read, false, `dropped: ${JSON.stringify(needsKey)}`);
  }
});

// ─── Adding the key for a connection ─────────────────────────────────────

interface KeyWorld {
  bridges: Array<Record<string, unknown>>;
  calls: unknown[][];
  addKey?: (appId: string, person: string, key: string) => Promise<{ unchecked?: string }>;
  /** People YouEye ID no longer has, or has turned off: they have no app keys. */
  gone?: string[];
}

function connectionKeys(world: KeyWorld) {
  const find = (id: string) => world.bridges.find((bridge) => bridge.id === id) ?? null;
  return load('src/lib/bridges/connection-keys.ts', {
    '../market/frozen-manifest': {
      readInstalledAppManifest: async (appId: string) => {
        if (appId !== 'immich') throw new Error('not installed');
        return { metadata: { name: 'Immich' }, api: { auth: [{ id: 'own', principal: 'user', scheme: 'header:x-api-key', provision: 'manual', hint: 'Account settings → API keys' }] } };
      },
    },
    '../vault/keys': {
      personKeyAuthOf: (api: { auth?: Array<{ hint?: string }> } | undefined) => api?.auth?.[0] ?? null,
      addPersonKey: async (appId: string, person: string, key: string) => {
        world.calls.push(['add', appId, person, key]);
        return world.addKey ? world.addKey(appId, person, key) : {};
      },
      personHasKeys: async (person: string) => !(world.gone ?? []).includes(person),
    },
    './manager': {
      activateBridge: async (id: string) => {
        world.calls.push(['activate', id]);
        return { bridge: find(id), wiring: { state: 'ok', at: '2026-12-02T11:00:00.000Z' } };
      },
      deferWhileStopped: async () => undefined,
    },
    './store': {
      getBridge: async (id: string) => find(id),
      loadBridges: async () => world.bridges,
      updateBridgeIf: async (id: string, decide: (current: Record<string, unknown>) => Record<string, unknown> | null) => {
        const current = find(id);
        const changes = current && decide(current);
        if (!current || !changes) return null;
        Object.assign(current, changes);
        world.calls.push(['update', id, changes]);
        return current;
      },
    },
  });
}

test('keyNeeded: a connection whose last run needed its person\'s key for its target, with the app\'s hint, mine or not', async () => {
  const world: KeyWorld = {
    calls: [],
    bridges: [
      record({ id: 'a', person: ANNA, lastWiring: failed({ needsKey: 'immich' }) }),
      record({ id: 'b', lastWiring: failed({ needsKey: 'immich' }) }),
      record({ id: 'c', person: BEN, lastWiring: failed({ needsKey: 'immich' }) }),
      record({ id: 'd', person: ANNA, lastWiring: failed() }),
      record({ id: 'e', person: ANNA, lastWiring: { state: 'ok', at: 'x', needsKey: 'immich' } }),
      record({ id: 'f', person: ANNA, active: false, lastWiring: failed({ needsKey: 'immich' }) }),
      record({ id: 'g', person: ANNA, lastWiring: failed({ needsKey: 'immichframe' }) }),
    ],
  };
  const mod = connectionKeys(world);
  const need = { app: 'immich', name: 'Immich', hint: 'Account settings → API keys' };
  const rows = await mod.withKeyNeeds(world.bridges, ANNA);
  assert.deepEqual(rows.map((row: { id: string; keyNeeded?: unknown }) => [row.id, row.keyNeeded ?? null]), [
    ['a', { ...need, mine: true }], ['b', { ...need, mine: true, anyone: true }], ['c', { ...need, mine: false }],
    ['d', null], ['e', null], ['f', null], ['g', null],
  ]);
  // Without a YouEye ID person (the local admin) nothing is theirs to add; one with no person says anyone signed in can.
  const local = await mod.withKeyNeeds(world.bridges, null);
  assert.equal(local[0].keyNeeded.mine, false);
  assert.deepEqual([local[1].keyNeeded.mine, local[1].keyNeeded.anyone], [false, true]);
});

test('adding a key for a connection: only its person (or anyone, for one with none), then its file runs again', async () => {
  const world: KeyWorld = {
    calls: [],
    bridges: [
      record({ id: 'mine', person: ANNA, lastWiring: failed({ needsKey: 'immich' }) }),
      record({ id: 'nobodys', lastWiring: failed({ needsKey: 'immich' }) }),
      record({ id: 'bens', person: BEN }),
      record({ id: 'waiting', person: ANNA, active: false }),
      record({ id: 'connected', person: ANNA, lastWiring: { state: 'ok', at: 'x' } }),
      record({ id: 'old', lastWiring: { state: 'ok', at: 'x' } }),
      record({ id: 'later', person: ANNA, lastWiring: failed() }),
    ],
  };
  const mod = connectionKeys(world);
  const rewired: unknown[][] = [];
  const rewire = async (...args: unknown[]) => { rewired.push(args); };
  const added = await mod.addConnectionKey('mine', ANNA, 'anna-pasted', { rewire });
  assert.equal(added.outcome, 'added');
  assert.deepEqual(added.wiring, { state: 'ok', at: '2026-12-02T11:00:00.000Z' });
  assert.deepEqual(world.calls, [['add', 'immich', ANNA, 'anna-pasted'], ['activate', 'mine']]);
  // The person's other connections to Immich that waited for the key run again too.
  assert.deepEqual(rewired, [['immich', ANNA, 'mine']]);

  // A connection nobody signed in made becomes the person's who adds their key for it.
  world.calls.length = 0;
  assert.equal((await mod.addConnectionKey('nobodys', BEN, 'ben-pasted')).outcome, 'added');
  assert.deepEqual(world.calls, [['add', 'immich', BEN, 'ben-pasted'], ['update', 'nobodys', { person: BEN }], ['activate', 'nobodys']]);

  // A later run failed for something else (the app was stopped): the key is still missing, and can still be added.
  world.calls.length = 0;
  assert.equal((await mod.addConnectionKey('later', ANNA, 'anna-pasted', { rewire })).outcome, 'added');

  world.calls.length = 0;
  const refusals = [
    [await mod.addConnectionKey('gone', ANNA, 'k'), 404, 'not_found'],
    [await mod.addConnectionKey('bens', ANNA, 'k'), 403, 'not_yours'],
    [await mod.addConnectionKey('waiting', ANNA, 'k'), 409, 'not_active'],
    // Only a connection whose last run failed: one that works, with no person or not, is not anyone's to claim.
    [await mod.addConnectionKey('connected', ANNA, 'k'), 409, 'not_needed'],
    [await mod.addConnectionKey('old', ANNA, 'k'), 409, 'not_needed'],
  ] as const;
  for (const [result, status, code] of refusals) assert.deepEqual([result.outcome, result.status, result.code], ['refused', status, code]);
  assert.deepEqual(world.calls, []);

  // A key the app refuses is not kept (the vault throws) and the file does not run.
  world.addKey = async () => { throw new PersonKeyError('refused', 'Immich refused this key (HTTP 401)'); };
  await assert.rejects(mod.addConnectionKey('mine', ANNA, 'wrong'), /Immich refused this key/);
  assert.deepEqual(world.calls, [['add', 'immich', ANNA, 'wrong']]);
  // A key the app did not answer for is kept, and says so.
  world.calls.length = 0;
  world.addKey = async () => ({ unchecked: 'Immich did not answer the check' });
  assert.equal((await mod.addConnectionKey('mine', ANNA, 'k', { rewire })).unchecked, 'Immich did not answer the check');
});

test('two people adding their key for a connection with no person at once: the first makes it theirs, the other is refused', async () => {
  const world: KeyWorld = { calls: [], bridges: [record({ id: 'nobodys', lastWiring: failed({ needsKey: 'immich' }) })] };
  // Ben's add claims the connection while Anna's key is being checked.
  world.addKey = async (_app, person) => {
    if (person === ANNA) Object.assign(world.bridges[0], { person: BEN });
    return {};
  };
  const mod = connectionKeys(world);
  const result = await mod.addConnectionKey('nobodys', ANNA, 'anna-pasted', { rewire: async () => undefined });
  assert.deepEqual([result.outcome, result.status, result.code], ['refused', 403, 'not_yours']);
  assert.ok(!world.calls.some(([what]) => what === 'activate'), 'the file does not run with a key that is not its person\'s');
  assert.equal(world.bridges[0].person, BEN);
});

test('a key made or added in Keys and access sets up again that person\'s connections that waited for it', async () => {
  const world: KeyWorld = {
    calls: [],
    bridges: [
      record({ id: 'a', person: ANNA, lastWiring: failed({ needsKey: 'immich' }) }),
      record({ id: 'b', person: BEN, lastWiring: failed({ needsKey: 'immich' }) }),
      record({ id: 'c', person: ANNA, lastWiring: failed() }),
      record({ id: 'd', person: ANNA, lastWiring: failed({ needsKey: 'immich' }) }),
      record({ id: 'e', lastWiring: failed({ needsKey: 'immich' }) }),
    ],
  };
  const mod = connectionKeys(world);
  const ran: string[] = [];
  assert.deepEqual(await mod.rewireAfterKey('immich', ANNA, { activate: async (id: string) => {
    ran.push(id);
    if (id === 'a') throw new Error('busy');
  }, carriesKey: async () => false }), ['d']);
  assert.deepEqual(ran, ['a', 'd'], 'one after the other; a failure does not stop the next');
});

test('a key made new, replaced or removed sets up again every connection of that person to the app that uses their key', async () => {
  // a: Anna's working ImmichFrame → Immich, whose file sends her key: it still holds the old one, so it runs again.
  const world: KeyWorld = {
    calls: [],
    bridges: [
      record({ id: 'a', person: ANNA, lastWiring: { state: 'ok', at: 'x' } }),
      record({ id: 'b', from: 'backup', person: ANNA, lastWiring: { state: 'ok', at: 'x' } }),
      record({ id: 'c', person: BEN, lastWiring: { state: 'ok', at: 'x' } }),
      record({ id: 'd', from: 'album', person: ANNA, lastWiring: failed({ needsKey: 'immich' }) }),
      record({ id: 'e', person: ANNA, active: false }),
      record({ id: 'f', to: 'paperless', person: ANNA, lastWiring: { state: 'ok', at: 'x' } }),
      record({ id: 'g', person: ANNA }),
    ],
  };
  const mod = connectionKeys(world);
  const ran: string[] = [];
  const asked: string[] = [];
  // Only ImmichFrame's and Album's files send the person's key; Backup's sends Immich's own.
  const carriesKey = async (from: string, to: string) => { asked.push(`${from}→${to}`); return from !== 'backup'; };
  const activate = async (id: string) => { ran.push(id); };
  assert.deepEqual(await mod.rewireAfterKey('immich', ANNA, { activate, carriesKey }), ['a', 'd', 'g']);
  assert.deepEqual(ran, ['a', 'd', 'g']);
  assert.ok(!asked.includes('album→immich'), 'a connection that waits for the key runs again without asking');
  // The connection a key was just added for has run already.
  ran.length = 0;
  assert.deepEqual(await mod.rewireAfterKey('immich', ANNA, { activate, carriesKey, except: 'a' }), ['d', 'g']);
  // A person removed for good: every connection of theirs that carried their key runs again, to say it has none.
  ran.length = 0;
  assert.deepEqual(await mod.rewireAfterKey(null, ANNA, { activate, carriesKey }), ['a', 'd', 'f', 'g']);
});

/**
 * The real manager and connection-keys over one connection, ImmichFrame → Immich: `off` holds the stopped containers,
 * a lifecycle lock is held by one operation at a time and refuses the next (as outside a person's operation), and an
 * activation's grant refresh takes until `release` (a slow Incus). `changeKey` is Keys and access: Immich's lock, the
 * new key, then the connections in the background.
 */
function keyChangesOver(bridge: Record<string, unknown>, off: Set<string>) {
  let stored: Record<string, unknown> | null = structuredClone(bridge);
  const world = { key: 'key-0' as string | null, wiredWith: [] as Array<string | null>, held: new Set<string>(), refreshes: 0 };
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const lock = async (appId: string, work: () => Promise<unknown>) => {
    if (world.held.has(appId)) throw Object.assign(new Error('busy'), { name: 'AppLifecycleBusyError' });
    world.held.add(appId);
    try { return await work(); } finally { world.held.delete(appId); }
  };
  const store = {
    getBridge: async () => structuredClone(stored),
    loadBridges: async () => structuredClone(stored ? [stored] : []),
    getBridgesForApp: async () => structuredClone(stored ? [stored] : []),
    updateBridge: async (_id: string, changes: Record<string, unknown>) => { stored = { ...stored, ...changes }; return structuredClone(stored); },
    updateBridgeIf: async (_id: string, decide: (current: Record<string, unknown>) => Record<string, unknown> | null) => {
      const changes = stored && decide(structuredClone(stored));
      if (!changes) return null;
      stored = { ...stored, ...changes };
      return structuredClone(stored);
    },
  };
  const appOf = (container: string) => container.replace(/^app-/, '');
  const admission = {
    isAppHeld: () => false, withAppLifecycle: lock, withUserOperationLockWait: (work: () => unknown) => work(),
    outsideOperation: (work: () => unknown) => work(),
  };
  const manager = load('src/lib/bridges/manager.ts', {
    './store': store,
    '../incus/app-network': {
      withAppNetworkOperationLock: async (_lock: string, _operation: string, work: () => Promise<unknown>) => work(),
      refreshBridgeAccess: async () => { world.refreshes += 1; await released; return { aclChanged: false, dnsRuleAdded: false }; },
      SYSTEM_APP_IDS: new Set(),
    },
    '../incus/server': {
      incusRequest: async (_method: string, url: string) => ({
        type: 'sync',
        metadata: url.endsWith('/state')
          ? { status: off.has(appOf(url.split('/')[3])) ? 'Stopped' : 'Running', pid: 7 }
          : ['immich', 'immichframe'].map((appId) => ({ name: `app-${appId}`, status: off.has(appId) ? 'Stopped' : 'Running' })),
      }),
    },
    '../market/update-admission': admission,
    '../market/metadata': { readInstallMetadata: async (appId: string) => ({ appId, containers: [{ containerName: `app-${appId}` }] }) },
    '../market/install-tracker': { describeErrorChainForLog: (error: Error) => error.message },
    '../market/constants': { CONTAINER_DOMAIN: 'test' },
    '../market/wire-runner': {
      runConnectionWiring: async () => {
        if (off.size) return { ran: false, error: 'Could not wire immichframe → immich' };
        world.wiredWith.push(world.key);
        return { ran: true };
      },
    },
    '../apps/intended-restarts': { isIntendedRestart: () => false },
  });
  const keys = load('src/lib/bridges/connection-keys.ts', {
    '../vault/keys': {}, '../market/frozen-manifest': {}, './store': store, './manager': manager,
    '../market/update-admission': admission, '../market/wire-runner': { connectionCarriesPersonKey: async () => true },
  });
  const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };
  const runs: Array<Promise<unknown>> = [];
  return {
    world, manager, settle, release,
    bridge: () => stored as Record<string, unknown>,
    changeKey: async (key: string | null) => {
      await lock('immich', async () => { world.key = key; });
      runs.push(keys.rewireAfterKey('immich', ANNA));
      await settle();
    },
    finish: async () => { release(); await Promise.all(runs); await settle(); },
  };
}

test('a key made, removed and made again while the connected app is off: never busy, and its start wires it once with the newest key', async () => {
  const off = new Set(['immichframe']);
  const over = keyChangesOver(record({ person: ANNA, accessMode: 'network', lastWiring: { state: 'ok', at: '2026-12-02T10:00:00.000Z' } }), off);
  try {
    await over.changeKey('key-1');
    await over.changeKey(null);
    await over.changeKey('key-2');
    assert.equal(over.world.refreshes, 0, 'nothing is activated for a file that cannot run');
    assert.deepEqual(over.world.wiredWith, []);
    const [row] = await over.manager.withWaitingFor([over.bridge()]);
    assert.equal(row.waitingFor, 'immichframe', 'the connection says which app it waits for');
    assert.deepEqual([row.rewirePending, row.wiringDeferred, row.lastWiring], [true, true, undefined]);
    // ImmichFrame starts.
    off.clear();
    await over.manager.rewirePendingConnections('immichframe');
    await over.settle();
    assert.deepEqual(over.world.wiredWith, ['key-2'], 'its file runs once, with the key as it is now');
    assert.equal(over.bridge().rewirePending, undefined);
    await over.manager.rewirePendingConnections('immichframe');
    await over.settle();
    assert.equal(over.world.wiredWith.length, 1);
  } finally { await over.finish(); }
});

test('a key change with both apps running runs the file at once, and an uninstall\'s mark stays one', async () => {
  const both = keyChangesOver(record({ person: ANNA, accessMode: 'network' }), new Set());
  both.release();
  await both.changeKey('key-1');
  await both.finish();
  assert.deepEqual(both.world.wiredWith, ['key-1']);
  assert.equal(both.bridge().rewirePending, undefined);
  // Marked by an uninstall that did not complete: wired again under the locks at the start, as before.
  const marked = keyChangesOver(record({ person: ANNA, accessMode: 'network', rewirePending: true }), new Set(['immichframe']));
  await marked.changeKey('key-1');
  await marked.finish();
  assert.deepEqual([marked.bridge().rewirePending, marked.bridge().wiringDeferred], [true, undefined]);
  assert.equal(marked.world.refreshes, 0);
});

test('a connection whose person is gone (removed or turned off) can be taken over by the admin who adds their own key', async () => {
  const RITA = '3c2b1a0f-9e8d-4c7b-8a69-5f4e3d2c1b0a';
  const world: KeyWorld = {
    calls: [],
    gone: [RITA],
    bridges: [
      record({ id: 'ritas', person: RITA, lastWiring: failed({ needsKey: 'immich' }) }),
      record({ id: 'bens', person: BEN, lastWiring: failed({ needsKey: 'immich' }) }),
    ],
  };
  const mod = connectionKeys(world);
  const need = { app: 'immich', name: 'Immich', hint: 'Account settings → API keys' };
  const rows = await mod.withKeyNeeds(world.bridges, ANNA);
  assert.deepEqual(rows.map((row: { keyNeeded?: unknown }) => row.keyNeeded), [{ ...need, mine: true, anyone: true }, { ...need, mine: false }]);
  // The local admin (no YouEye ID person) is told to sign in, as for a connection with no person.
  const local = await mod.withKeyNeeds(world.bridges, null);
  assert.deepEqual([local[0].keyNeeded.mine, local[0].keyNeeded.anyone], [false, true]);

  const rewire = async () => undefined;
  const taken = await mod.addConnectionKey('ritas', ANNA, 'anna-pasted', { rewire });
  assert.equal(taken.outcome, 'added');
  assert.deepEqual(world.calls, [['add', 'immich', ANNA, 'anna-pasted'], ['update', 'ritas', { person: ANNA }], ['activate', 'ritas']]);
  assert.equal(world.bridges[0].person, ANNA);
  // A person who still has keys keeps their connection.
  const refused = await mod.addConnectionKey('bens', ANNA, 'k', { rewire });
  assert.deepEqual([refused.outcome, refused.status, refused.code], ['refused', 403, 'not_yours']);
});

function keyRoute(options: { person?: string | null; result?: unknown; throws?: Error } = {}) {
  const calls: unknown[][] = [];
  const route = load('src/app/api/bridges/[bridgeId]/key/route.ts', {
    'next/server': { NextResponse: Response },
    '@/lib/auth/rbac': { requireAdminCsrf: async () => ({ session: { username: 'anna', authMethod: 'sso', identityId: ANNA } }) },
    '@/lib/http/lifecycle-busy': { userOperationResponse: async (_label: string, work: () => Promise<Response>) => work() },
    '@/lib/bridges/connection-keys': {
      addConnectionKey: async (...args: unknown[]) => {
        calls.push(args);
        if (options.throws) throw options.throws;
        return options.result ?? { outcome: 'added', bridge: { id: 'immichframe-to-immich' }, wiring: { state: 'ok' } };
      },
    },
    '@/lib/vault/http': {
      sessionPerson: async () => (options.person === undefined ? ANNA : options.person),
      keysAnswer: async (work: () => Promise<Response>) => {
        try { return await work(); } catch (error) {
          if (error instanceof PersonKeyError) return Response.json({ error: error.code, message: error.message }, { status: 422 });
          throw error;
        }
      },
    },
  });
  const put = async (body: unknown) => {
    const response: Response = await route.PUT(new Request('http://box/api/bridges/immichframe-to-immich/key', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }), { params: Promise.resolve({ bridgeId: 'immichframe-to-immich' }) });
    return { status: response.status, body: await response.json() };
  };
  return { put, calls };
}

test('the key route: the signed-in person\'s key for the connection, every refusal with its code', async () => {
  const ok = keyRoute();
  assert.deepEqual(await ok.put({ key: 'anna-pasted' }),
    { status: 200, body: { added: true, bridge: { id: 'immichframe-to-immich' }, wiring: { state: 'ok' } } });
  assert.deepEqual(ok.calls, [['immichframe-to-immich', ANNA, 'anna-pasted']]);
  assert.equal((await ok.put({ key: 7 })).status, 400);
  assert.equal(ok.calls.length, 1);

  const local = keyRoute({ person: null });
  assert.deepEqual((await local.put({ key: 'k' })).body.error, 'no_person');
  assert.deepEqual(local.calls, []);
  const notYours = keyRoute({ result: { outcome: 'refused', status: 403, code: 'not_yours', error: 'only they can add it' } });
  assert.deepEqual(await notYours.put({ key: 'k' }), { status: 403, body: { error: 'not_yours', message: 'only they can add it' } });
  const wrong = keyRoute({ throws: new PersonKeyError('refused', 'Immich refused this key (HTTP 401)') });
  assert.deepEqual(await wrong.put({ key: 'k' }), { status: 422, body: { error: 'refused', message: 'Immich refused this key (HTTP 401)' } });
});

// ─── The provider switch ─────────────────────────────────────────────────

function switchWorld(previous: Record<string, unknown>, setupFailed?: Record<string, unknown>, gone: string[] = []) {
  const connected: unknown[][] = [];
  const deleted: string[] = [];
  const mod = load('src/lib/bridges/providers.ts', {
    '../vault/keys': { personHasKeys: async (person: string) => !gone.includes(person) },
    '../market/metadata': { listReadableInstalledApps: async () => ['frame', 'photos-a', 'photos-b'].map((appId) => ({ appId })) },
    '../market/frozen-manifest': { readInstalledAppManifest: async (appId: string) => ({ metadata: { name: appId.toUpperCase() } }) },
    './store': { loadBridges: async () => [{ active: true, id: 'frame-to-photos-a', from: 'frame', to: 'photos-a', ...previous }] },
    './suggestions': {
      installedWants: async () => [{ type: 'photos', name: 'Photos' }],
      installedProvides: async () => [{ type: 'photos', scope: 'user' }],
      wantResolvesToApp: () => true,
      forgetBridgeSuggestion: async () => {},
      suggestAgainAfterDisconnect: async () => false,
    },
    './disconnect': { endConnection: async (bridge: { id: string }, end: (id: string) => Promise<unknown>) => end(bridge.id) },
    './manager': {
      connectApps: async (...args: unknown[]) => {
        connected.push(args);
        return { bridge: { id: 'frame-to-photos-b' }, activated: true, ...(setupFailed ? { setupFailed } : {}) };
      },
      deleteBridge: async (id: string) => { deleted.push(id); return true; },
      pushConnectionsToUI: async () => {},
    },
  });
  return { mod, connected, deleted };
}

test('a provider switch keeps the connection\'s person; a new provider that needs their key keeps the old one and says so', async () => {
  const kept = switchWorld({ person: ANNA });
  assert.equal((await kept.mod.switchProvider('frame', 'photos-a', 'photos-b', { person: BEN })).outcome, 'switched');
  assert.deepEqual(kept.connected, [['frame', 'photos-b', 'settings', { person: ANNA }]]);
  assert.deepEqual(kept.deleted, ['frame-to-photos-a']);

  // One that had no person becomes the switching person's; with nobody, none.
  const nobodys = switchWorld({});
  await nobodys.mod.switchProvider('frame', 'photos-a', 'photos-b', { person: BEN });
  assert.deepEqual(nobodys.connected[0][3], { person: BEN });
  const local = switchWorld({});
  await local.mod.switchProvider('frame', 'photos-a', 'photos-b');
  assert.deepEqual(local.connected[0][3], {});

  // The old connection's person is gone (removed or turned off): the new one is the switching person's.
  const gone = switchWorld({ person: ANNA }, undefined, [ANNA]);
  await gone.mod.switchProvider('frame', 'photos-a', 'photos-b', { person: BEN });
  assert.deepEqual(gone.connected[0][3], { person: BEN });

  const needsKey = switchWorld({ person: ANNA }, { step: 'connect step 1 (http)', reason: 'PHOTOS-B made no key for you', needsKey: 'photos-b' });
  const result = await needsKey.mod.switchProvider('frame', 'photos-a', 'photos-b');
  assert.deepEqual([result.outcome, result.needsKey], ['not-connected', 'photos-b']);
  assert.match(result.error, /still uses PHOTOS-A\. Its setup failed: PHOTOS-B made no key for you/);
  assert.deepEqual(needsKey.deleted, ['frame-to-photos-b'], 'the unfinished new connection goes; the old one stays');
});

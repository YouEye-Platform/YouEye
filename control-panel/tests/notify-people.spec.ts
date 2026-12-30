/**
 * Apps whose notifications each person sets for themselves, items an app tells about without saying for whom, and
 * people's own lists in apps (docs/app-notifications.md): always with the person's own key, and only about them.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { notifyDirectoryDigest, parseNoticeDeliveries, type NoticeDeliveries, type NotifyBridgeState, type NotifyDirectoryPerson, type WaitingNotice } from '../../shared/app-notify';
import { appNotifyStoreAt, newNotifyToken, notifyVariables } from '../src/lib/market/app-notify';
import type { NotifyBridge } from '../src/lib/market/notify-bridge';
import { fetchInboxes, groupMessage, inboxEntries, sortItems, type NotifyFetchDeps } from '../src/lib/market/notify-fetch';
import { createNotifyKeeper, type NotifyKeeperDeps } from '../src/lib/market/notify-keeper';
import { clearPeople, setUpPeople, type NotifyKeyPerson, type NotifyPeopleDeps, type PersonKey } from '../src/lib/market/notify-people';
import type { AppManifest, InstallMetadata, NotifyInboxSpec } from '../src/lib/market/types';
import { PersonKeyError } from '../src/lib/vault/keys';
import { appFixture } from './fixtures/app-format';

const ANA = '11111111-1111-4111-8111-111111111111';
const BEN = '22222222-2222-4222-8222-222222222222';
const CAT = '33333333-3333-4333-8333-333333333333';
const who = (id: string, username: string): NotifyKeyPerson => ({ id, username, email: `${username}@home.test`, name: username });
const api = { auth: [{ id: 'own', principal: 'user', scheme: 'header:X-Api-Key', provision: 'setup' }] };
const apiUser = { schema: 'youeye.setup.v1', for: 'api-user', steps: [{ http: { path: '/me', save: { made: 'key' } } }, { keep: { into: 'vault', name: 'key', value: '${vars.made}' } }] };
const perPerson = () => appFixture({ notify: {}, api }, {
  'setup/api-user.yaml': apiUser,
  'setup/notify-user.yaml': { schema: 'youeye.setup.v1', for: 'notify-user',
    steps: [{ http: { method: 'PUT', path: '/me/notify', headers: { 'X-Api-Key': '${vault.key}' }, body: { url: '${notify.apprise_url}' } } }],
    remove: [{ http: { method: 'DELETE', path: '/me/notify', headers: { 'X-Api-Key': '${vault.key}' } } }] },
});

async function people(t: { after(work: () => unknown): void }) {
  const dir = await mkdtemp(join(tmpdir(), 'app-notify-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = appNotifyStoreAt(dir);
  const app = { meta: { appId: 'demo', containers: [{ name: 'main', containerName: 'app-demo', type: 'oci', primary: true }] } as unknown as InstallMetadata, manifest: perPerson() };
  const world = {
    now: new Date('2027-01-10T10:00:00Z'), gateway: '10.99.7.1', candidates: [who(ANA, 'ana')], keys: new Map<string, PersonKey>(), makes: true,
    fail: null as Error | null, runs: [] as string[], refused: [] as string[],
  };
  const deps: NotifyPeopleDeps = {
    store, auth: () => api.auth[0] as never,
    candidates: async () => world.candidates,
    key: async (_app, person, make) => {
      if (!world.keys.has(person) && make && world.makes) world.keys.set(person, { key: `key-${person[0]}`, kept: {} });
      return world.keys.get(person) ?? null;
    },
    refused: async (_app, person) => { world.refused.push(person); world.keys.delete(person); },
    token: async (_app, person) => {
      const made = { token: newNotifyToken('person') };
      await store.savePerson('demo', person, made);
      return made;
    },
    addresses: async (_app, token) => notifyVariables(world.gateway, token),
    runSetup: async (_app, person, key, notify, remove) => {
      if (world.fail) throw world.fail;
      world.runs.push(`${remove ? 'remove' : 'setup'} ${person.username} ${key.key} ${notify.apprise_url.slice(0, 21)}`);
    },
    now: () => world.now,
  };
  const later = (minutes: number) => { world.now = new Date(world.now.getTime() + minutes * 60_000); };
  return { store, app, world, deps, later, runs: () => world.runs.splice(0) };
}

test('each person is set up once with their own key and address; someone who signs in after that is too', async (t) => {
  const { app, world, deps, runs, store } = await people(t);
  await setUpPeople(app, deps);
  assert.deepEqual(runs(), ['setup ana key-1 json://10.99.7.1:3001']);
  await setUpPeople(app, deps);
  assert.deepEqual(runs(), [], 'done once');
  world.candidates = [who(ANA, 'ana'), who(BEN, 'ben')];
  await setUpPeople(app, deps);
  assert.deepEqual(runs(), ['setup ben key-2 json://10.99.7.1:3001']);
  assert.notEqual((await store.person('demo', ANA))!.token, (await store.person('demo', BEN))!.token);
  // A new key, or the app on another network (a restore): again, for whom it changed.
  world.keys.set(BEN, { key: 'key-new', kept: {} });
  await setUpPeople(app, deps);
  assert.deepEqual(runs(), ['setup ben key-new json://10.99.7.1:3001']);
  world.gateway = '10.99.8.1';
  await setUpPeople(app, deps);
  assert.equal(runs().length, 2);
});

test('a failure is kept for the person and tried again later each time; it stops nobody else, and a refused key is reported', async (t) => {
  const { app, world, deps, later, runs, store } = await people(t);
  world.candidates = [who(ANA, 'ana'), who(BEN, 'ben')];
  world.fail = Object.assign(new Error('HTTP 401'), { httpFailure: { statusCode: 401 } });
  await setUpPeople(app, deps);
  assert.deepEqual(world.refused, [ANA, BEN]);
  assert.equal((await store.person('demo', ANA))!.setup!.failures, 1);
  world.fail = new Error('HTTP 500');
  await setUpPeople(app, deps);
  world.fail = null;
  await setUpPeople(app, deps);
  assert.deepEqual(runs(), [], 'not before its time');
  later(5);
  await setUpPeople(app, deps);
  assert.equal(runs().length, 2);
  assert.equal((await store.person('demo', ANA))!.setup!.state, 'done');
  // No key and none can be made: nothing runs, nothing is counted.
  world.candidates = [who(CAT, 'cat')];
  world.makes = false;
  await setUpPeople(app, deps);
  assert.equal(await store.person('demo', CAT), null);
});

test('an app another operation holds is left for the next pass, without counting a failure', async (t) => {
  const { app, world, deps, store } = await people(t);
  world.fail = Object.assign(new Error('busy'), { name: 'AppLifecycleBusyError' });
  await setUpPeople(app, deps);
  assert.equal((await store.person('demo', ANA))!.setup, undefined);
});

test('turned off, each person\'s setting is taken out of the app; one that cannot be is given up after some tries', async (t) => {
  const { app, world, deps, later, runs, store } = await people(t);
  world.candidates = [who(ANA, 'ana'), who(BEN, 'ben')];
  await setUpPeople(app, deps);
  runs();
  world.candidates = [who(ANA, 'ana')];
  await clearPeople(app, deps);
  assert.deepEqual(runs(), ['remove ana key-1 json://10.99.7.1:3001'], 'someone the app no longer admits is not asked about');
  assert.equal((await store.person('demo', ANA))!.setup, undefined);
  assert.equal((await store.person('demo', BEN))!.setup!.state, 'done', 'it is still in the app');
  world.candidates = [who(ANA, 'ana'), who(BEN, 'ben')];
  await clearPeople(app, deps);
  assert.deepEqual(runs(), ['remove ben key-2 json://10.99.7.1:3001'], 'once they are back');
  world.candidates = [who(ANA, 'ana')];
  await setUpPeople(app, deps);
  world.fail = new Error('HTTP 500');
  for (let attempt = 0; attempt < 8; attempt += 1) { await clearPeople(app, deps); later(600); }
  assert.equal((await store.person('demo', ANA))!.setup, undefined);
});

// ─── Items and inboxes ────────────────────────────────────

const notice = (id: number, changes: Partial<WaitingNotice> = {}): WaitingNotice => ({
  id: `${id}0000000-0000-4000-8000-000000000000`, item: `item${id}`, group: null, title: `Film ${id}`, message: null, link: `/films/${id}`, createdAt: '2027-01-10T10:00:00Z', ...changes });

async function fetching(t: { after(work: () => unknown): void }, options: { waiting?: WaitingNotice[]; keyed?: string[]; get?: NotifyFetchDeps['get'] } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'app-notify-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = appNotifyStoreAt(dir);
  await store.saveState('demo', { enabled: true, token: newNotifyToken('app'), revision: 1 });
  const world = { now: new Date('2027-01-10T10:05:00Z'), told: [] as NoticeDeliveries[], waiting: options.waiting ?? [], asked: [] as string[], get: options.get ?? (async () => ({ status: 200, body: '{}' })) };
  const deps: NotifyFetchDeps = {
    store,
    bridge: {
      waiting: async () => world.waiting,
      deliver: async (_app: string, batch: NoticeDeliveries) => {
        assert.ok(parseNoticeDeliveries(JSON.parse(JSON.stringify(batch))), 'a valid document');
        world.told.push(batch);
        world.waiting = world.waiting.filter((item) => !batch.done.includes(item.id));
      },
    } as unknown as NotifyBridge,
    keyed: async () => options.keyed ?? [ANA, BEN],
    get: async (app, person, path, headers) => { world.asked.push(`${person[0]} ${path}`); return world.get(app, person, path, headers); },
    now: () => world.now,
  };
  return { world, deps };
}

test('an item goes only to the people the app shows it to; nobody else is told, and a person without a key is not asked about', async (t) => {
  const { world, deps } = await fetching(t, { waiting: [notice(1), notice(2)],
    get: async (_app, person, path) => ({ status: person === ANA || path.endsWith('item2') ? 200 : 404, body: '{}' }) });
  await sortItems('demo', '/Items/{id}', deps);
  assert.equal(world.told.length, 1);
  assert.deepEqual(world.told[0].deliver.map(({ people: to, title }) => [title, to]), [['Film 1', [ANA]], ['Film 2', [ANA, BEN]]]);
  assert.equal(world.told[0].done.length, 2);
  assert.deepEqual(world.asked, ['1 /Items/item1', '2 /Items/item1', '1 /Items/item2', '2 /Items/item2']);
});

test('an item that would lead to another page of the app is nobody\'s: the app is not asked', async (t) => {
  const { world, deps } = await fetching(t, { waiting: [notice(1, { item: '..' }), notice(2, { item: '.' }), notice(3, { item: '../web' })],
    get: async (_app, _person, path) => ({ status: path === '/Items/..%2Fweb' ? 404 : 200, body: '{}' }) });
  await sortItems('demo', '/Items/{id}', deps);
  assert.deepEqual(world.told.map(({ deliver, done }) => [deliver.length, done.length]), [[0, 3]]);
  assert.deepEqual(world.asked, ['1 /Items/..%2Fweb', '2 /Items/..%2Fweb']);
});

test('a person whose key the app refuses for good may not see the item: the others are told in the same pass', async (t) => {
  const refused = () => { throw new PersonKeyError('add_key', 'ana has no working key for Demo'); };
  const { world, deps } = await fetching(t, { waiting: [notice(1), notice(2)], get: async (_app, person) => person === ANA ? refused() : { status: 200, body: '{}' } });
  await sortItems('demo', '/Items/{id}', deps);
  assert.deepEqual(world.told.map(({ deliver, done }) => [deliver.map(({ people: to, title }) => [title, to]), done.length]), [[[['Film 1', [BEN]], ['Film 2', [BEN]]], 2]]);
  // Any other fault still ends the pass and is said.
  world.waiting = [notice(3)];
  world.get = async () => { throw new Error('the vault cannot be read'); };
  await assert.rejects(sortItems('demo', '/Items/{id}', deps), /the vault cannot be read/);
  assert.equal(world.told.length, 1);
  // Their own list is not read then, which is no fault of the app.
  world.get = async (_app, person) => person === ANA ? refused() : { status: 200, body: JSON.stringify({ data: [entry(1)] }) };
  await fetchInboxes('demo', inbox, deps);
  assert.equal(await deps.store.inbox('demo', ANA), null);
  assert.deepEqual((await deps.store.inbox('demo', BEN))?.seen, ['1:u1']);
});

test('while the app does not answer nothing is told; one person\'s trouble holds the others up only for a while', async (t) => {
  const { world, deps } = await fetching(t, { waiting: [notice(1)], get: async () => ({ status: 0, body: '' }) });
  await sortItems('demo', '/Items/{id}', deps);
  world.now = new Date('2027-01-10T12:00:00Z');
  await sortItems('demo', '/Items/{id}', deps);
  assert.deepEqual(world.told, [], 'it answers for nobody: it waits');
  world.get = async (_app, person) => ({ status: person === ANA ? 200 : 500, body: '' });
  world.now = new Date('2027-01-10T10:05:00Z');
  await sortItems('demo', '/Items/{id}', deps);
  assert.deepEqual(world.told, []);
  world.now = new Date('2027-01-10T10:40:00Z');
  await sortItems('demo', '/Items/{id}', deps);
  assert.deepEqual(world.told[0].deliver[0].people, [ANA]);
});

test('the same words about an item are told once; other words about it are another message', () => {
  const key = (changes: Partial<WaitingNotice>) => groupMessage([notice(1, changes)]).key;
  assert.equal(key({}), key({ id: '90000000-0000-4000-8000-000000000000', createdAt: '2027-01-11T10:00:00Z' }));
  assert.notEqual(key({}), key({ message: 'Now in 4K' }));
});

test('the episodes of a season become one message, once no more come; each person\'s names only what they may see', async (t) => {
  const episodes = [1, 2, 3].map((id) => notice(id, { group: 'A Series, season 2', title: `Episode ${id}` }));
  const { world, deps } = await fetching(t, { waiting: episodes, get: async (_app, person, path) => ({ status: person === ANA || path.endsWith('item3') ? 200 : 403, body: '' }) });
  world.now = new Date('2027-01-10T10:01:00Z');
  await sortItems('demo', '/Items/{id}', deps);
  assert.deepEqual(world.told, [], 'more may come');
  world.now = new Date('2027-01-10T10:03:00Z');
  await sortItems('demo', '/Items/{id}', deps);
  assert.deepEqual(world.told[0].deliver.map(({ people: to, title, message }) => [to, title, message]),
    [[[ANA], 'A Series, season 2', 'Episode 1\nEpisode 2\nEpisode 3'], [[BEN], 'Episode 3', null]]);
  assert.match(groupMessage(Array.from({ length: 12 }, (_, id) => notice(id, { group: 'g' }))).message!, /\n\+4$/);
});

const inbox: NotifyInboxSpec = { path: '/api/notifications', list: 'data', id: 'id', when: { unread: true }, changed: 'updated', kind: 'subject.type', titles: { Issue: 'Issue: {subject.title}' }, title: '{subject.title}', message: '{repo.name}', link: '{url}' };
const entry = (id: number, changes: Record<string, unknown> = {}) => ({ id, unread: true, updated: `u${id}`, subject: { type: 'Pull', title: `Title ${id}` }, repo: { name: 'home/site' }, url: `/n/${id}`, ...changes });

test('entries of a list: only what the manifest asks for, filled from the entry', () => {
  assert.deepEqual(inboxEntries(inbox, { data: [entry(1), entry(2, { unread: false }), entry(3, { subject: { type: 'Issue', title: 'Broken' } }), { unread: true }] }), [
    { mark: '1:u1', title: 'Title 1', message: 'home/site', link: '/n/1' }, { mark: '3:u3', title: 'Issue: Broken', message: 'home/site', link: '/n/3' }]);
  assert.equal(inboxEntries(inbox, { error: 'x' }), null);
  assert.deepEqual(inboxEntries({ path: '/x', id: 'id', title: '{id}', when: { read_at: null } }, [{ id: 1, read_at: null }, { id: 2, read_at: '2027-01-01' }, { id: 3 }])!
    .map((item) => item.title), ['1']);
  assert.deepEqual(inboxEntries({ path: '/x', id: 'id', title: '{__proto__.x}{constructor}!' } as NotifyInboxSpec, [{ id: 1 }])!.map((item) => item.title), ['!']);
});

test('what is new in a person\'s own list goes to that person; what was there at the first look does not', async (t) => {
  const lists: Record<string, unknown[]> = { [ANA]: [entry(1)], [BEN]: [entry(7)] };
  const { world, deps } = await fetching(t, { get: async (_app, person) => ({ status: 200, body: JSON.stringify({ data: lists[person] }) }) });
  await fetchInboxes('demo', inbox, deps);
  assert.deepEqual(world.told, []);
  lists[ANA] = [entry(2), entry(1)];
  await fetchInboxes('demo', inbox, deps);
  assert.deepEqual(world.told.map(({ deliver }) => deliver.map(({ key, people: to }) => [key, to])), [[[`inbox:${(await deps.store.inbox('demo', ANA))!.id}:2:u2`, [ANA]]]]);
  await fetchInboxes('demo', inbox, deps);
  assert.equal(world.told.length, 1, 'once');
  // The same entry changed (another comment): news again.
  lists[BEN] = [entry(7, { updated: 'later' })];
  await fetchInboxes('demo', inbox, deps);
  assert.deepEqual(world.told[1].deliver[0].people, [BEN]);
});

test('several new entries are stored oldest first; what comes while they are turned off is not news later', async (t) => {
  let list = [entry(1)];
  const { world, deps } = await fetching(t, { keyed: [ANA], get: async () => ({ status: 200, body: JSON.stringify({ data: list }) }) });
  await fetchInboxes('demo', inbox, deps);
  list = [entry(3), entry(2), entry(1)];
  await fetchInboxes('demo', inbox, deps);
  assert.deepEqual(world.told[0].deliver.map(({ title }) => title), ['Title 2', 'Title 3']);
  // Turned off while the app was being asked: the look is not kept.
  await deps.store.saveState('demo', { enabled: false, revision: 2 });
  await deps.store.forgetInboxes('demo');
  await fetchInboxes('demo', inbox, deps);
  assert.equal(await deps.store.inbox('demo', ANA), null);
});

test('an app that answers one person with something else is said, and the others are still read', async (t) => {
  const { world, deps } = await fetching(t, { get: async (_app, person) => person === ANA ? { status: 200, body: '<html>' } : { status: 200, body: JSON.stringify({ data: [entry(1)] }) } });
  await assert.rejects(fetchInboxes('demo', inbox, deps), /no list of notifications/);
  assert.deepEqual((await deps.store.inbox('demo', BEN))?.seen, ['1:u1']);
  world.get = async () => ({ status: 401, body: '' });
  await fetchInboxes('demo', inbox, deps);
});

test('an answer without a body is an empty list: the first real entry after it is news', async (t) => {
  let answer = { status: 204, body: '' };
  const { world, deps } = await fetching(t, { get: async (_app, person) => person === ANA ? answer : { status: 401, body: '' } });
  await fetchInboxes('demo', inbox, deps);
  assert.deepEqual((await deps.store.inbox('demo', ANA))?.seen, []);
  answer = { status: 200, body: JSON.stringify({ data: [entry(1)] }) };
  await fetchInboxes('demo', inbox, deps);
  assert.deepEqual(world.told.map(({ deliver }) => deliver.map(({ title }) => title)), [['Title 1']]);
});

/** The dashboard's rule for a message with a key: stored once for a person (`noticeId`, `storeAppNotice`). */
function listOf(world: { told: NoticeDeliveries[] }, person: string): string[] {
  const rows = new Map<string, string>();
  for (const { key, title } of world.told.flatMap(({ deliver }) => deliver).filter(({ people: to }) => to.includes(person))) {
    if (!rows.has(key)) rows.set(key, title);
  }
  return [...rows.values()];
}
const counted: NotifyInboxSpec = { path: '/notifications', id: 'id', title: '{subject}' };

test('an app put back or installed again counts its entries from 1 again: the new ones are told', async (t) => {
  let list: { id: number; subject: string }[] = [];
  const { world, deps } = await fetching(t, { keyed: [ANA], get: async () => ({ status: 200, body: JSON.stringify(list) }) });
  await fetchInboxes('demo', counted, deps);
  list = [{ id: 1, subject: 'Ben shared Photos' }];
  await fetchInboxes('demo', counted, deps);
  await deps.store.forgetInboxes('demo');
  list = [];
  await fetchInboxes('demo', counted, deps);
  list = [{ id: 1, subject: 'Cleo shared Holiday' }];
  await fetchInboxes('demo', counted, deps);
  assert.deepEqual(listOf(world, ANA), ['Ben shared Photos', 'Cleo shared Holiday']);
});

test('a delivery whose look could not be kept is sent again and stored once', async (t) => {
  let list: { id: number; subject: string }[] = [];
  const { world, deps } = await fetching(t, { keyed: [ANA], get: async () => ({ status: 200, body: JSON.stringify(list) }) });
  await fetchInboxes('demo', counted, deps);
  list = [{ id: 1, subject: 'Ben shared Photos' }];
  const store = deps.store;
  deps.store = { ...store, saveInbox: async () => { throw new Error('no space left'); } };
  await assert.rejects(fetchInboxes('demo', counted, deps), /no space left/);
  deps.store = store;
  await fetchInboxes('demo', counted, deps);
  assert.equal(world.told.length, 2, 'sent again');
  assert.deepEqual(listOf(world, ANA), ['Ben shared Photos']);
  // Kept with every later save too.
  list = [{ id: 2, subject: 'Cleo shared Holiday' }, ...list];
  await fetchInboxes('demo', counted, deps);
  await fetchInboxes('demo', counted, deps);
  assert.deepEqual(listOf(world, ANA), ['Ben shared Photos', 'Cleo shared Holiday']);
  assert.equal(world.told.length, 3);
});

test('the longest entry still makes a valid key', async (t) => {
  let list: { id: string; subject: string }[] = [];
  const { world, deps } = await fetching(t, { keyed: [ANA], get: async () => ({ status: 200, body: JSON.stringify(list) }) });
  await fetchInboxes('demo', counted, deps);
  list = [{ id: 'x'.repeat(400), subject: 'Long' }];
  await fetchInboxes('demo', counted, deps);
  assert.deepEqual(listOf(world, ANA), ['Long']);
});

// ─── The keeper ───────────────────────────────────────────

async function keeper(t: { after(work: () => unknown): void }) {
  const p = await people(t);
  const directory: NotifyDirectoryPerson[] = [{ id: ANA, username: 'ana', email: 'ana@home.test', admin: true }];
  const calls: string[] = [];
  const world = { directory, dashboard: { apps: [], people: null } as NotifyBridgeState, apps: [p.app.meta], manifest: p.app.manifest as AppManifest, running: true, busy: false, settleFails: false, now: 0, gone: [] as string[], known: null as string[] | null, get: null as NotifyFetchDeps['get'] | null, keyed: [] as string[] };
  const deps: NotifyKeeperDeps = {
    store: p.store,
    bridge: {
      state: async () => world.dashboard, savePeople: async (list: readonly NotifyDirectoryPerson[]) => { calls.push(`people:${list.length}`); world.dashboard.people = notifyDirectoryDigest(list); },
      remove: async (appId: string) => { calls.push(`forget:${appId}`); },
    } as unknown as NotifyBridge,
    notify: {
      syncDashboard: async ({ meta }, digest) => { calls.push(`sync:${meta.appId}:${digest ?? '-'}`); return true; },
      settle: async ({ meta }) => {
        calls.push(`settle:${meta.appId}`);
        if (world.settleFails) throw new Error('HTTP 500');
        const state = (await p.store.state(meta.appId))!;
        delete state.pending;
        await p.store.saveState(meta.appId, { ...state, ran: true });
      },
    },
    people: async () => world.directory, everyone: async () => world.known ?? world.directory.map((person) => person.id), apps: async () => world.apps, manifest: async () => world.manifest,
    gone: async (appId) => world.gone.includes(appId), running: async () => world.running, busy: () => world.busy,
    hold: async (_app, work) => work(),
    personDeps: p.deps, fetchDeps: { bridge: { waiting: async () => [] } as unknown as NotifyBridge, store: p.store, keyed: async () => world.keyed, get: async (...args) => world.get ? world.get(...args) : { status: 200, body: '[]' }, now: () => new Date() },
    now: () => world.now, log: (message) => calls.push(`log:${message}`),
  };
  return { ...p, w: world, calls, take: () => calls.splice(0), tick: createNotifyKeeper(deps).tick };
}

test('a pass tells the dashboard its people and each app, finishes what waits and sets people up; the next one only checks', async (t) => {
  const { store, w, take, tick, runs } = await keeper(t);
  await store.saveState('demo', { enabled: true, token: newNotifyToken('app'), revision: 1, pending: 'setup' });
  await store.savePerson('demo', CAT, { token: newNotifyToken('person') });
  w.dashboard.apps = [{ appId: 'old', revision: 3, digest: 'x', waiting: 0 }];
  w.gone = ['old'];
  await tick();
  assert.deepEqual(take(), ['people:1', 'sync:demo:-', 'settle:demo', 'forget:old']);
  assert.deepEqual(runs(), ['setup ana key-1 json://10.99.7.1:3001']);
  assert.deepEqual(await store.people('demo'), [ANA], 'a person who is gone leaves no address behind');
  w.dashboard.apps = [{ appId: 'demo', revision: 2, digest: 'd', waiting: 0 }];
  await tick();
  assert.deepEqual(take(), ['sync:demo:d']);
  assert.deepEqual(runs(), []);
});

test('a person who is only turned off, or removed but can still come back, keeps their address', async (t) => {
  const { store, w, tick } = await keeper(t);
  await store.saveState('demo', { enabled: true, token: newNotifyToken('app'), revision: 1 });
  for (const person of [BEN, CAT]) await store.savePerson('demo', person, { token: newNotifyToken('person') });
  await store.saveInbox('demo', BEN, { id: 'one', seen: ['1'] });
  w.known = [ANA, BEN];
  await tick();
  assert.deepEqual([await store.people('demo'), await store.inboxPeople('demo')], [[ANA, BEN], [BEN]], 'only who is gone for good loses it');
});

test('an app that leaves people without an answer is asked once for each in a pass, and holds up no other app', async (t) => {
  const { store, w, app, tick } = await keeper(t);
  const spec = { path: '/list', id: 'id', title: '{title}' };
  w.manifest = { ...app.manifest, notify: { inbox: spec } } as AppManifest;
  w.apps = [app.meta, { ...app.meta, appId: 'other' }];
  w.keyed = [ANA, BEN];
  const asked: string[] = [];
  let answerSlow = () => {};
  const slow = new Promise<void>((resolve) => { answerSlow = resolve; });
  w.get = async (appId, person) => {
    asked.push(`${appId} ${person[0]}`);
    if (appId === 'other') { if (person === BEN) answerSlow(); return { status: 200, body: '[]' }; }
    await slow; // Answers only once the other app was read to its end.
    return { status: 0, body: '' };
  };
  for (const appId of ['demo', 'other']) await store.saveState(appId, { enabled: true, token: newNotifyToken('app'), revision: 1 });
  await tick();
  assert.deepEqual(asked.sort(), ['demo 1', 'demo 2', 'other 1', 'other 2']);
});

test('nobody known yet is not "everyone is gone"; a held or stopped app waits; a failing one is tried less and less often', async (t) => {
  const { store, w, take, tick, runs } = await keeper(t);
  await store.saveState('demo', { enabled: true, token: newNotifyToken('app'), revision: 1 });
  await store.savePerson('demo', CAT, { token: newNotifyToken('person') });
  w.directory = [];
  w.known = [];
  w.running = false;
  await tick();
  assert.deepEqual(await store.people('demo'), [CAT]);
  assert.deepEqual(runs(), []);
  await store.saveState('demo', { ...(await store.state('demo'))!, pending: 'setup' });
  w.busy = true;
  take();
  await tick();
  assert.deepEqual(take(), ['sync:demo:-']);
  w.busy = false;
  w.settleFails = true;
  let tries = 0;
  for (let minute = 0; minute < 60; minute += 1) { await tick(); tries += take().filter((call) => call === 'settle:demo').length; w.now += 60_000; }
  assert.ok(tries >= 5 && tries <= 7, `${tries} tries in an hour`);
});

test('an app that was never turned on is not touched, and one that is only unreadable is not forgotten', async (t) => {
  const { w, take, tick } = await keeper(t);
  w.dashboard = { people: notifyDirectoryDigest(w.directory), apps: [] };
  await tick();
  assert.deepEqual(take(), []);
});

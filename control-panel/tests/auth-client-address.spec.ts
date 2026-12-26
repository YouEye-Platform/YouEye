/**
 * Attempt limits key on the real client: the TCP peer (set by the launcher), and Caddy's X-Forwarded-For only
 * when the peer is Caddy. An app behind its doorway can write any header; it can neither dodge nor reset a limit.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, mock, test } from 'node:test';

import {
  clientAddressFrom,
  loadPeerRoles,
  loadPeerRolesThroughSpine,
  normalizeAddress,
  PEER_HEADER,
  PEER_HEADER_FLAG,
  peerRoles,
  peerRolesFrom,
  resetPeerRoles,
  warmPeerRoles,
  type PeerRoles,
  requestClientAddress,
} from '../src/lib/auth/client-address';
import {
  beginSignInAttempt,
  resetSignInLimits,
  SIGN_IN_ADDRESS_ATTEMPTS,
  SIGN_IN_MAX_DELAY_SECONDS,
  signInRetryAfterSeconds,
  signInSucceeded,
} from '../src/lib/identity/sign-in-limit';
import { forgetKeptNetworks } from '../src/lib/incus/kept-networks';
import { announceIncusChange } from '../src/lib/incus/network-changes';

// Not the usual offset on purpose: Caddy's addresses come from Incus, never from a constant.
const CADDY = '10.80.3.7';
const HOST = '10.80.3.1';
const ROLES: PeerRoles = peerRolesFrom(
  { network: { lo: { addresses: [{ family: 'inet', address: '127.0.0.1' }] }, eth0: { addresses: [
    { family: 'inet', address: CADDY }, { family: 'inet6', address: 'fd42:1::13' }] } } },
  [
    { managed: true, config: { 'ipv4.address': `${HOST}/24`, 'ipv6.address': 'fd42:1::1/64' } },
    { managed: true, config: { 'ipv4.address': '10.76.0.1/27' } },
    { managed: false, config: { 'ipv4.address': '192.168.10.243/24' } },
  ],
);
const root = process.env.CONTROL_PANEL_ROOT ?? process.cwd();

function request(peer: string | null, headers: Record<string, string> = {}): Headers {
  return new Headers({ ...headers, ...(peer === null ? {} : { [PEER_HEADER]: peer }) });
}

beforeEach(() => {
  resetSignInLimits();
  resetPeerRoles();
  forgetKeptNetworks();
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-23T12:00:00Z') });
});
afterEach(() => mock.timers.reset());

test('through Caddy the client is the X-Forwarded-For entry Caddy wrote', () => {
  assert.equal(clientAddressFrom(request(CADDY, { 'x-forwarded-for': '192.168.10.192' }), ROLES), '192.168.10.192');
  assert.equal(clientAddressFrom(request(`::ffff:${CADDY}`, { 'x-forwarded-for': '192.168.10.192' }), ROLES), '192.168.10.192');
  assert.equal(clientAddressFrom(request(CADDY, { 'x-forwarded-for': '6.6.6.6, 192.168.10.192' }), ROLES), '192.168.10.192',
    'only the last entry, the one Caddy added');
  assert.equal(clientAddressFrom(request(CADDY, { 'x-forwarded-for': 'FE80::1' }), ROLES), 'fe80::1');
  // Before 0.6.17's proxy devices every client reaches Caddy as 127.0.0.1: no address limit, nobody locked out.
  assert.equal(clientAddressFrom(request(CADDY, { 'x-forwarded-for': '127.0.0.1' }), ROLES), null);
  assert.equal(clientAddressFrom(request(CADDY, {}), ROLES), null);
  assert.equal(clientAddressFrom(request(CADDY, { 'x-forwarded-for': 'unknown' }), ROLES), null);
});

test('any other peer is the client itself; its X-Forwarded-For and X-Real-IP are ignored', () => {
  const forged = { 'x-forwarded-for': '203.0.113.9', 'x-real-ip': '203.0.113.10' };
  assert.equal(clientAddressFrom(request('10.76.0.2', forged), ROLES), '10.76.0.2', "an app's own address (doorway)");
  assert.equal(clientAddressFrom(request('10.76.1.2', forged), ROLES), '10.76.1.2', 'another app');
  assert.equal(clientAddressFrom(request('10.76.0.2', { 'x-forwarded-for': '127.0.0.1' }), ROLES), '10.76.0.2',
    'an app cannot pass for loopback either');
  assert.equal(clientAddressFrom(request('10.45.18.13', { 'x-forwarded-for': '192.168.1.5' }), ROLES), '10.45.18.13',
    'the usual Caddy offset is not trusted unless Incus says it is Caddy');
});

test('peer roles come from Incus: Caddy\'s live addresses, the host\'s bridge addresses', async () => {
  assert.deepEqual([...ROLES.caddy].sort(), [CADDY, 'fd42:1::13']);
  assert.deepEqual([...ROLES.shared].sort(), ['10.76.0.1', HOST, 'fd42:1::1']);
  assert.equal(clientAddressFrom(request('fd42:1::13', { 'x-forwarded-for': '192.168.10.50' }), ROLES), '192.168.10.50');

  forgetKeptNetworks();
  const paths: string[] = [];
  const get = async <T>(path: string) => {
    paths.push(path);
    if (path === '/1.0/instances/youeye-caddy/state') {
      return { type: 'sync', metadata: { network: { eth0: { addresses: [{ family: 'inet', address: '10.76.200.13' }] } } } as T };
    }
    if (path === '/1.0/networks') return { type: 'sync', metadata: ['/1.0/networks/incusbr0', '/1.0/networks/ens18'] as T };
    if (path === '/1.0/networks/incusbr0') return { type: 'sync', metadata: { managed: true, type: 'bridge', config: { 'ipv4.address': '10.76.200.1/24' } } as T };
    if (path === '/1.0/networks/ens18') return { type: 'sync', metadata: { managed: false, type: 'physical', config: {} } as T };
    throw new Error(`unexpected ${path}`);
  };
  const loaded = await loadPeerRoles(get);
  assert.deepEqual(paths.sort(), ['/1.0/instances/youeye-caddy/state', '/1.0/networks', '/1.0/networks/ens18', '/1.0/networks/incusbr0']);
  assert.deepEqual([...loaded!.caddy], ['10.76.200.13']);
  assert.deepEqual([...loaded!.shared], ['10.76.200.1']);
  // The next load reads Caddy and the list of names only: each network is kept.
  paths.length = 0;
  assert.deepEqual([...(await loadPeerRoles(get))!.shared], ['10.76.200.1']);
  assert.deepEqual(paths.sort(), ['/1.0/instances/youeye-caddy/state', '/1.0/networks']);
  forgetKeptNetworks();

  // Caddy unreadable (Incus down, no Caddy, no address): unknown, so no per-address key at all.
  assert.equal(await loadPeerRoles(async () => { throw new Error('incus down'); }), null);
  assert.equal(await loadPeerRoles(async <T>(path: string) => ({ type: path.includes('state') ? 'error' : 'sync', metadata: [] as T })), null);
  assert.equal(await loadPeerRoles(async <T>() => ({ type: 'sync', metadata: { network: { eth0: { addresses: [] } } } as T })), null);
  for (const peer of [CADDY, '10.76.0.2', HOST]) {
    assert.equal(clientAddressFrom(request(peer, { 'x-forwarded-for': '192.168.10.50' }), null), null, peer);
  }
});

test('the host\'s bridge address (every NATing app, the UI) is no client: one app cannot lock out the others', () => {
  assert.equal(clientAddressFrom(request(HOST, { 'x-forwarded-for': '192.168.10.50' }), ROLES), null);
  assert.equal(clientAddressFrom(request('fd42:1::1'), ROLES), null);
  assert.equal(clientAddressFrom(request('10.76.0.1'), ROLES), null, 'an app bridge gateway too');
  // A NATing app fails 100 times across usernames through the doorway; another NATing app can still sign in.
  for (let i = 0; i < 100; i++) {
    const attempt = beginSignInAttempt(`spray-${i}`, clientAddressFrom(request(HOST, { 'x-forwarded-for': `198.51.100.${i}` }), ROLES));
    assert.equal(attempt.allowed, true, `attempt ${i + 1}`);
  }
  assert.equal(beginSignInAttempt('alice', clientAddressFrom(request(HOST), ROLES)).allowed, true);
  // The per-username slow-down still holds there, whatever X-Forwarded-For the app sends, and never locks.
  for (let i = 0; i < 30; i++) {
    const attempt = beginSignInAttempt('owner', clientAddressFrom(request(HOST, { 'x-forwarded-for': `203.0.113.${i}` }), ROLES));
    if (!attempt.allowed) {
      assert.equal(attempt.refusal, 'wait', `attempt ${i + 1}`);
      assert.ok(signInRetryAfterSeconds(attempt) <= SIGN_IN_MAX_DELAY_SECONDS);
      mock.timers.tick(signInRetryAfterSeconds(attempt) * 1000);
    }
  }
  // One more failure (after any wait), then a new forged address must wait too: it is still the one shared source.
  const fromApp = (xff: string) => beginSignInAttempt('owner', clientAddressFrom(request(HOST, { 'x-forwarded-for': xff }), ROLES));
  const next = fromApp('198.51.100.249');
  if (!next.allowed) {
    mock.timers.tick(signInRetryAfterSeconds(next) * 1000);
    assert.equal(fromApp('198.51.100.249').allowed, true);
  }
  assert.equal(fromApp('198.51.100.250').refusal, 'wait');
  // A browser through Caddy is another source: the owner's right password works at once.
  const browser = beginSignInAttempt('owner', clientAddressFrom(request(CADDY, { 'x-forwarded-for': '192.168.10.50' }), ROLES));
  assert.equal(browser.allowed, true);
});

test('roles that lack a network (partial) give an unknown peer no address: it may be a bridge not read yet', () => {
  const partial = { ...ROLES, partial: true };
  assert.equal(clientAddressFrom(request('10.76.0.2'), partial), null);
  assert.equal(clientAddressFrom(request(HOST), partial), null);
  assert.equal(clientAddressFrom(request(CADDY, { 'x-forwarded-for': '192.168.10.192' }), partial), '192.168.10.192', 'Caddy still counts');
  assert.equal(clientAddressFrom(request('10.76.0.2'), ROLES), '10.76.0.2', 'whole roles key it again');
});

test('loopback and no peer are no client address; local callers are never limited by address', () => {
  for (let i = 0; i < 100; i++) {
    const address = clientAddressFrom(request(i % 2 ? '127.0.0.1' : '::ffff:127.0.0.1', { 'x-forwarded-for': '192.168.1.5' }), ROLES);
    assert.equal(beginSignInAttempt(`local-${i}`, address, 'cp-login').allowed, true);
  }
  for (const peer of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '127.0.0.53']) {
    assert.equal(clientAddressFrom(request(peer, { 'x-forwarded-for': '192.168.1.5' }), ROLES), null, peer);
  }
  assert.equal(clientAddressFrom(request(null, { 'x-forwarded-for': '192.168.1.5' }), ROLES), null, 'no launcher');
  assert.equal(clientAddressFrom(request('', { 'x-forwarded-for': '192.168.1.5' }), ROLES), null);
  assert.equal(clientAddressFrom(request('not an address'), ROLES), null);
});

test('a forged x-youeye-peer is not a peer: the launcher replaces it (node-runtime.spec.mjs); here only its value counts', () => {
  // Through Caddy the launcher writes Caddy's address; through the doorway the app's. A forged copy never reaches here.
  const viaCaddy = new Headers({ [PEER_HEADER]: CADDY, 'x-forwarded-for': '192.168.10.192' });
  assert.equal(clientAddressFrom(viaCaddy, ROLES), '192.168.10.192');
  const viaDoorway = new Headers({ [PEER_HEADER]: '10.76.0.2', 'x-forwarded-for': CADDY });
  assert.equal(clientAddressFrom(viaDoorway, ROLES), '10.76.0.2');
});

test('requestClientAddress: without the launcher the peer header is a client\'s, so it counts for nothing', async () => {
  const saved = process.env[PEER_HEADER_FLAG];
  delete process.env[PEER_HEADER_FLAG];
  try {
    assert.equal(await requestClientAddress(request(CADDY, { 'x-forwarded-for': '192.168.1.5' })), null);
    assert.equal(await requestClientAddress(request('10.76.0.2')), null);
  } finally {
    if (saved !== undefined) process.env[PEER_HEADER_FLAG] = saved;
  }
});

test('requestClientAddress: loopback and no peer need no lookup', async () => {
  process.env[PEER_HEADER_FLAG] = '1';
  assert.equal(await requestClientAddress(request('127.0.0.1', { 'x-forwarded-for': '192.168.1.5' })), null);
  assert.equal(await requestClientAddress(request(null, { 'x-forwarded-for': '192.168.1.5' })), null);
});

test('normalizeAddress', () => {
  assert.equal(normalizeAddress(' ::FFFF:192.168.1.2 '), '192.168.1.2');
  assert.equal(normalizeAddress('2001:DB8::1'), '2001:db8::1');
  assert.equal(normalizeAddress('::ffff:abcd'), '::ffff:abcd', 'only an IPv4-mapped prefix is stripped');
  for (const bad of ['', 'unknown', 'a'.repeat(50), '1.2.3.4; drop', '<script>', 'abc']) assert.equal(normalizeAddress(bad), null, bad);
});

test("an app's forged X-Forwarded-For neither dodges nor resets YouEye ID's per-address limit", () => {
  const app = '10.76.0.2';
  for (let i = 0; i < SIGN_IN_ADDRESS_ATTEMPTS; i++) {
    const address = clientAddressFrom(request(app, { 'x-forwarded-for': `198.51.100.${i}` }), ROLES);
    assert.equal(beginSignInAttempt(`spray-${i}`, address).allowed, true, `failure ${i + 1}`);
  }
  // A new forged address, or a forged Caddy-like chain, or one of its own accounts' successes: still the app.
  const forgedNew = clientAddressFrom(request(app, { 'x-forwarded-for': '198.51.100.250' }), ROLES);
  assert.equal(beginSignInAttempt('spray-new', forgedNew).allowed, false);
  const chain = clientAddressFrom(request(app, { 'x-forwarded-for': `1.1.1.1, ${CADDY}` }), ROLES);
  assert.equal(beginSignInAttempt('spray-new', chain).allowed, false);
  const ownAccount = beginSignInAttempt('mine', clientAddressFrom(request(app, { 'x-forwarded-for': '198.51.100.251' }), ROLES));
  assert.equal(ownAccount.allowed, false, 'a success cannot even be tried to refund the count');
  signInSucceeded(ownAccount);
  assert.equal(beginSignInAttempt('spray-new', app).allowed, false);

  // Browsers through Caddy, and another app, are not affected.
  const browser = clientAddressFrom(request(CADDY, { 'x-forwarded-for': app }), ROLES);
  assert.equal(browser, app, 'a LAN client whose address happens to match');
  assert.equal(beginSignInAttempt('owner', clientAddressFrom(request(CADDY, { 'x-forwarded-for': '192.168.10.192' }), ROLES)).allowed, true);
  assert.equal(beginSignInAttempt('owner', clientAddressFrom(request('10.76.1.2'), ROLES)).allowed, true);
});

/** A loader that answers only when released, counting its loads. */
function slowLoader(roles: PeerRoles | null = ROLES) {
  const pending: Array<() => void> = [];
  const loader = {
    loads: 0,
    load: () => {
      loader.loads += 1;
      return new Promise<PeerRoles | null>((resolve) => { pending.push(() => resolve(roles)); });
    },
    release: async () => {
      for (const done of pending.splice(0)) done();
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
  return loader;
}

test('kept roles answer at once when stale; one refresh runs behind them', async () => {
  const loader = slowLoader();
  const first = peerRoles(CADDY, loader.load, Date.now());
  assert.equal(loader.loads, 1, 'no roles yet: the first request waits for the first load');
  await loader.release();
  assert.equal(await first, ROLES);

  mock.timers.tick(61_000);
  const stale = await Promise.race([
    peerRoles(CADDY, loader.load, Date.now()),
    new Promise((resolve) => setImmediate(() => resolve('waited'))),
  ]);
  assert.equal(stale, ROLES, 'a stale cache answers without waiting for Incus');
  assert.equal(loader.loads, 2, 'and starts one refresh');
  for (let i = 0; i < 5; i++) assert.equal(await peerRoles(HOST, loader.load, Date.now()), ROLES);
  assert.equal(loader.loads, 2, 'one refresh at a time');
  await loader.release();
  assert.equal(await peerRoles(CADDY, loader.load, Date.now()), ROLES);
  assert.equal(loader.loads, 2, 'the refreshed roles are fresh again');
});

test('a peer no role knows waits for a refresh once the roles are older than 5 s', async () => {
  const fresh = peerRolesFrom({ network: { eth0: { addresses: [{ address: '10.80.3.9' }] } } }, []);
  let roles: PeerRoles = ROLES;
  let loads = 0;
  const load = async () => { loads += 1; return roles; };
  await peerRoles(CADDY, load, Date.now());
  assert.equal(loads, 1);
  mock.timers.tick(2_000);
  assert.equal(await peerRoles('10.80.3.9', load, Date.now()), ROLES, 'younger than 5 s: no new load');
  assert.equal(loads, 1);
  mock.timers.tick(4_000);
  roles = fresh;
  assert.equal(await peerRoles('10.80.3.9', load, Date.now()), fresh, 'Caddy restarted with a new address: found at once');
  assert.equal(loads, 2);
  roles = null as unknown as PeerRoles;
  mock.timers.tick(6_000);
  assert.equal(await peerRoles('10.76.9.9', async () => { loads += 1; return null; }, Date.now()), fresh,
    'Incus unreadable: the kept roles stay');
});

test('after a network change (an app install or removal) or a change to Caddy, the next request waits for a refresh', async () => {
  let loads = 0;
  const load = async () => { loads += 1; return ROLES; };
  await peerRoles(CADDY, load, Date.now());
  assert.equal(loads, 1);
  await peerRoles(CADDY, load, Date.now());
  assert.equal(loads, 1, 'fresh roles: no load');
  announceIncusChange({ network: 'yeapp7' });
  assert.equal(await peerRoles(CADDY, load, Date.now()), ROLES);
  assert.equal(loads, 2, 'read again before the answer');
  await peerRoles(CADDY, load, Date.now());
  assert.equal(loads, 2);
  announceIncusChange({ instance: 'memos' });
  await peerRoles(CADDY, load, Date.now());
  assert.equal(loads, 2, "another app's instance is not a role change");
  announceIncusChange({ instance: 'youeye-caddy' });
  await peerRoles(CADDY, load, Date.now());
  assert.equal(loads, 3, "Caddy's NICs changed");
});

test('roles older than 5 minutes (a quiet box) are read again before they are used', async () => {
  let loads = 0;
  const load = async () => { loads += 1; return ROLES; };
  await peerRoles(CADDY, load, Date.now());
  mock.timers.tick(4 * 60_000);
  await peerRoles(CADDY, load, Date.now());
  assert.equal(loads, 2, 'stale: a refresh behind the answer');
  await new Promise((resolve) => setImmediate(resolve));
  mock.timers.tick(60 * 60_000);
  let waited = false;
  await peerRoles(CADDY, async () => { await new Promise((resolve) => setImmediate(resolve)); waited = true; loads += 1; return ROLES; }, Date.now());
  assert.equal(waited, true);
  assert.equal(loads, 3);
});

/** `run` as YouEye ID's own process, which hears of no change. */
async function asYouEyeId(run: () => Promise<void>): Promise<void> {
  const saved = { service: process.env.IDENTITY_SERVICE, standalone: process.env.IDENTITY_STANDALONE };
  process.env.IDENTITY_SERVICE = 'true';
  process.env.IDENTITY_STANDALONE = 'true';
  try { await run(); } finally {
    for (const [name, value] of [['IDENTITY_SERVICE', saved.service], ['IDENTITY_STANDALONE', saved.standalone]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
}
const settled = () => new Promise((resolve) => setImmediate(resolve));
/** What `answer` gives without anything else happening, or 'waited'. */
const atOnce = <T>(answer: Promise<T>) => Promise.race([answer, settled().then(() => 'waited' as const)]);

test("YouEye ID: past a minute, a peer kept as Caddy waits for the refresh, and an app at Caddy's old address is an app", async () => {
  await asYouEyeId(async () => {
    // Caddy moved to another address and a new app got its old one; nothing tells YouEye ID.
    const moved: PeerRoles = { caddy: new Set(['10.80.3.9']), shared: ROLES.shared };
    await peerRoles(CADDY, async () => ROLES, Date.now());
    mock.timers.tick(30_000);
    assert.equal(await atOnce(peerRoles(CADDY, async () => { throw new Error('not asked'); }, Date.now())), ROLES, 'younger than a minute: at once');

    mock.timers.tick(60_000);
    const loader = slowLoader(moved);
    const ten = Array.from({ length: 10 }, () => peerRoles(CADDY, loader.load, Date.now()));
    assert.equal(await atOnce(ten[0]), 'waited');
    assert.equal(loader.loads, 1, 'ten requests, one load');
    // Another peer keeps its answer at once.
    assert.equal(await atOnce(peerRoles(HOST, loader.load, Date.now())), ROLES);
    assert.equal(loader.loads, 1);
    await loader.release();
    for (const roles of await Promise.all(ten)) {
      assert.equal(roles, moved);
      assert.equal(clientAddressFrom(request(CADDY, { 'x-forwarded-for': '203.0.113.9' }), roles), CADDY, "the app's own address, not the header it wrote");
    }
  });
});

test('YouEye ID: Spine silent holds a sign-in 3 s at most, once, and the kept roles answer', async () => {
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-11-23T12:00:00Z') });
  await asYouEyeId(async () => {
    await peerRoles(CADDY, async () => ROLES, Date.now());
    mock.timers.tick(90_000);
    const silent = slowLoader(null);
    const first = peerRoles(CADDY, silent.load, Date.now());
    mock.timers.tick(2_900);
    assert.equal(await atOnce(first), 'waited');
    const second = peerRoles(CADDY, silent.load, Date.now());
    mock.timers.tick(100);
    assert.equal(await atOnce(first), ROLES, 'the kept roles after 3 s');
    assert.equal(await atOnce(second), ROLES, 'a later request shares that wait');
    assert.equal(await atOnce(peerRoles(CADDY, silent.load, Date.now())), ROLES, 'and one after it does not wait again');
    assert.equal(silent.loads, 1);
    // Spine refuses at last: still the kept roles, and the next request asks again.
    await silent.release();
    assert.equal(await peerRoles(CADDY, async () => null, Date.now()), ROLES);
  });
});

test("the Control Panel's own process, which hears of changes, still answers a stale Caddy peer at once", async () => {
  await peerRoles(CADDY, async () => ROLES, Date.now());
  mock.timers.tick(90_000);
  const loader = slowLoader();
  assert.equal(await atOnce(peerRoles(CADDY, loader.load, Date.now())), ROLES);
  assert.equal(loader.loads, 1, 'refreshed behind the answer');
  await loader.release();
});

test('a change during a refresh: the request waits for the refresh that follows it, one load at a time', async () => {
  const loader = slowLoader();
  const first = peerRoles(CADDY, loader.load, Date.now());
  await loader.release();
  await first;
  mock.timers.tick(61_000);
  await peerRoles(CADDY, loader.load, Date.now());
  assert.equal(loader.loads, 2, 'a background refresh is running');
  announceIncusChange({ network: 'yeapp8' });
  announceIncusChange({ network: 'yeapp9' });
  let answered = 0;
  const waiting = [1, 2, 3].map(() => peerRoles(CADDY, loader.load, Date.now()).then((roles) => { answered += 1; return roles; }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(loader.loads, 2, 'still one load at a time');
  await loader.release();
  assert.equal(loader.loads, 3, 'one more load follows the one the changes came during');
  assert.equal(answered, 0, 'the requests wait for it');
  await loader.release();
  assert.deepEqual(await Promise.all(waiting), [ROLES, ROLES, ROLES]);
  await peerRoles(CADDY, loader.load, Date.now());
  assert.equal(loader.loads, 3, 'and then the roles are fresh');

  // No roles yet and changes keep coming (installs right after a start): requests share the loads, and the
  // answers are used and kept, not thrown away.
  resetPeerRoles();
  const busy = slowLoader();
  const early = peerRoles(CADDY, busy.load, Date.now());
  announceIncusChange({ network: 'yeapp10' });
  const late = peerRoles(HOST, busy.load, Date.now());
  assert.equal(busy.loads, 1);
  let lateAnswered = false;
  void late.then(() => { lateAnswered = true; });
  await busy.release();
  assert.equal(await early, ROLES, 'the request from before the change takes the first load');
  assert.equal(busy.loads, 2, 'the follow-up load');
  assert.equal(lateAnswered, false, 'the request after the change waits for the follow-up');
  await busy.release();
  assert.equal(await late, ROLES);
  assert.equal(await peerRoles(CADDY, async () => { throw new Error('not asked'); }, Date.now()), ROLES);
});

test('a partial read (one network unreadable) keeps the last shared addresses and is read again after 5 s', async () => {
  let loads = 0;
  await peerRoles(CADDY, async () => { loads += 1; return ROLES; }, Date.now());
  mock.timers.tick(61_000);
  const partial: PeerRoles = { caddy: ROLES.caddy, shared: new Set(['10.76.0.1']), partial: true };
  await peerRoles(CADDY, async () => { loads += 1; return partial; }, Date.now());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(loads, 2);
  const kept = await peerRoles(CADDY, async () => { throw new Error('not asked yet'); }, Date.now());
  assert.ok(kept!.shared.has(HOST), "the host's bridge address stays shared");
  assert.equal(clientAddressFrom(request(HOST), kept), null);
  mock.timers.tick(5_000);
  await peerRoles(CADDY, async () => { loads += 1; return ROLES; }, Date.now());
  assert.equal(loads, 3, 'looked at again after 5 s');

  forgetKeptNetworks();
  const get = async <T>(path: string) => {
    if (path === '/1.0/instances/youeye-caddy/state') return { type: 'sync', metadata: { network: { eth0: { addresses: [{ address: CADDY }] } } } as T };
    if (path === '/1.0/networks') return { type: 'sync', metadata: ['/1.0/networks/incusbr0'] as T };
    return { type: 'error', error: 'busy', error_code: 503 };
  };
  assert.equal((await loadPeerRoles(get))!.partial, true);
  forgetKeptNetworks();
});

test("Spine's partial answer is passed on; a load waits at most 3 s for networks it never read", async () => {
  const through = await loadPeerRolesThroughSpine(async () => ({ caddy: [CADDY], shared: [HOST], partial: true }));
  assert.equal(through!.partial, true);
  assert.equal((await loadPeerRolesThroughSpine(async () => ({ caddy: [CADDY], shared: [HOST] })))!.partial, undefined);

  forgetKeptNetworks();
  const get = async <T>(path: string) => {
    if (path === '/1.0/instances/youeye-caddy/state') return { type: 'sync', metadata: { network: { eth0: { addresses: [{ address: CADDY }] } } } as T };
    return new Promise<never>(() => undefined);
  };
  const started = performance.now();
  const roles = await loadPeerRoles(get);
  const waited = performance.now() - started;
  assert.ok(waited >= 2_900 && waited < 4_800, `waited ${Math.round(waited)} ms`);
  assert.equal(roles!.partial, true);
  assert.deepEqual([...roles!.caddy], [CADDY]);
});

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

test('the start-up load is tried again until it gives roles (Spine\'s door can come a moment after the start), then stops', async () => {
  let loads = 0;
  const roles = await warmPeerRoles(async () => { loads += 1; return loads < 3 ? null : ROLES; }, 1);
  assert.equal(loads, 3);
  assert.equal(roles, ROLES);
  loads = 0;
  assert.equal(await peerRoles(CADDY, async () => { loads += 1; return ROLES; }), ROLES);
  assert.equal(loads, 0, 'the warmed roles answer the first request');

  resetPeerRoles();
  loads = 0;
  assert.equal(await warmPeerRoles(async () => { loads += 1; throw new Error('no door'); }, 1, 4), null);
  assert.equal(loads, 4, 'a bounded number of tries');
});

test('only client-address.ts reads a client address header; the limited routes use it', () => {
  const readers = sources(join(root, 'src'))
    .filter((path) => /['"]x-(forwarded-for|real-ip)['"]/i.test(readFileSync(path, 'utf8')))
    .map((path) => relative(root, path));
  assert.deepEqual(readers, ['src/lib/auth/client-address.ts']);

  const read = (path: string) => readFileSync(join(root, path), 'utf8');
  const login = read('src/app/api/auth/login/route.ts');
  assert.match(login, /beginSignInAttempt\(username, ip, 'cp-login'\)/);
  assert.match(login, /const ip = await requestClientAddress\(request\.headers\);/);
  assert.match(login, /signInSucceeded\(attempt\);/);
  assert.doesNotMatch(login, /login:\$\{ip\}/, 'the old per-address-only key, shared by every client without a header');

  const claim = read('src/app/api/appliance/claim/route.ts');
  assert.match(claim, /beginSignInAttempt\(\n\s+typeof body\.username === 'string' \? body\.username : '',\n\s+await requestClientAddress\(request\.headers\),\n\s+'appliance-claim',\n\s+\)/);
  assert.equal(claim.match(/signInNotCounted\(attempt\);/g)?.length, 7, 'form errors, 409s and failures count against nothing');
  assert.match(claim, /signInSucceeded\(attempt\);/);

  const reset = read('src/app/api/auth/reset-owner/route.ts');
  assert.match(reset, /beginSignInAttempt\(OWNER, await requestClientAddress\(request\.headers\), 'owner-reset'\)/);
  assert.match(reset, /if \(result\.status === 200\) \{\n\s+signInSucceeded\(attempt\);/);
  assert.match(reset, /if \(result\.code !== 'invalid_code'\) signInNotCounted\(attempt\);/);

  const launcher = readFileSync(join(root, 'scripts/bundle-node-runtime.mjs'), 'utf8');
  assert.match(launcher, /request\.headers\['x-youeye-peer'\] = \(request\.socket && request\.socket\.remoteAddress\) \|\| '';/);
  assert.match(launcher, /process\.env\.YOUEYE_PEER_HEADER = '1';/);
});

// Run: node --import tsx --test tests/pihole-ask-again.spec.ts
// Pi-hole's web restarts a moment after some changes of its settings: a question it cut off or refused is asked again.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import * as piholeReady from '../src/lib/apps/pihole-ready';
import { sensitivitySafeInstallError } from '../src/lib/market/install-tracker';

type Api = typeof import('../src/lib/apps/pihole-api');
/** The module's clock runs this much faster than the real one. */
const SPEED = 10;

const source = ts.transpileModule(readFileSync('src/lib/apps/pihole-api.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

/** A Pi-hole on a real port, asked with the real `fetch`, so a cut or refused connection is a real one. */
async function pihole(t: TestContext) {
  const state = {
    hosts: ['192.0.2.1 old.example'], cnameRecords: ['old.example,box.example'],
    asked: [] as string[],
    /** Per request: `before` cuts it off before Pi-hole acts on it, `after` once it did, a number answers that status. */
    next: [] as Array<'before' | 'after' | 'half' | number | null>,
    silent: false,
    /** Pi-hole's sessions (webserver.api.max_sessions = 16): they live through a restart of its web. */
    seats: new Set<string>(), signIns: 0,
    /** Its web goes away this long after a change of its settings, for `awayMs`. */
    restartsAfter: 0, awayMs: 400,
    /** Its web goes away for this long as soon as it has answered the next read. */
    awayAfterRead: 0,
  };
  let server: Server;
  let port = 0;
  const start = async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => {
        state.asked.push(`${request.method} ${request.url}`);
        if (state.silent) return;
        const fault = state.next.shift() ?? null;
        if (fault === 'before') { request.socket.destroy(); return; }
        const answer = (status: number, value: unknown) => {
          response.writeHead(status, { 'Content-Type': 'application/json' });
          if (fault === 'half') { response.write('{"config":'); setTimeout(() => request.socket.destroy(), 20); return; }
          response.end(status === 204 ? undefined : JSON.stringify(value));
        };
        if (typeof fault === 'number') { answer(fault, { error: { message: `refused with ${fault}` } }); return; }
        if (request.url === '/api/auth' && request.method === 'DELETE') {
          answer(state.seats.delete(String(request.headers['x-ftl-sid'])) ? 204 : 401, {});
          return;
        }
        if (request.url === '/api/auth') {
          if (state.seats.size >= 16) { answer(429, { error: { key: 'api_seats_exceeded', message: 'API seats exceeded' } }); return; }
          const sid = `s${++state.signIns}`;
          state.seats.add(sid);
          answer(200, { session: { valid: true, sid, csrf: 'c' } });
          return;
        }
        if (request.method === 'PATCH') {
          Object.assign(state, JSON.parse(body).config.dns);
          if (state.restartsAfter) setTimeout(() => void away(state.awayMs), state.restartsAfter / SPEED);
        }
        if (fault === 'after') { request.socket.destroy(); return; }
        if (request.method === 'GET' && state.awayAfterRead) {
          const ms = state.awayAfterRead;
          state.awayAfterRead = 0;
          response.on('finish', () => void away(ms));
        }
        answer(200, { config: { dns: { hosts: state.hosts, cnameRecords: state.cnameRecords } } });
      });
    });
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  };
  const stop = () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
  await start();
  t.after(() => stop().catch(() => undefined));

  const exports = {} as Api;
  const modules: Record<string, unknown> = {
    '@/lib/incus/container-ip': { getContainerIP: async () => '127.0.0.1' },
    '@/lib/incus/operations': {},
    '@/lib/apps/secrets': { getPiholePassword: async () => 'test' },
    '@/lib/apps/manifest': { PIHOLE_MANIFEST: { containerName: 'test' } },
    '@/lib/apps/pihole-ready': piholeReady,
  };
  const origin = Date.now();
  const now = () => origin + (Date.now() - origin) * SPEED;
  runInNewContext(source, {
    exports, globalThis: {}, AbortSignal, console: { log() {}, warn() {}, error() {} },
    Date: { now },
    fetch: (url: string, init: RequestInit) => fetch(url.replace(':80/', `:${port}/`), init),
    require: (id: string) => modules[id],
    setTimeout: (work: () => void, ms: number) => setTimeout(work, ms / SPEED),
    clearTimeout,
  });
  /** Away for `ms` of the module's time, then back on the same port. */
  const away = async (ms: number) => {
    await stop();
    setTimeout(() => void start(), ms / SPEED);
  };
  return { api: exports, state, stop, away, now };
}

const writes = (asked: string[]) => asked.filter((line) => line.startsWith('PATCH')).length;

test('a read on a kept connection that Pi-hole closed is asked again on another one', async (t) => {
  const { api, state } = await pihole(t);
  await api.getDNSRecords();
  state.next = ['before'];
  assert.equal((await api.getDNSRecords())[0].domain, 'old.example');
  // Two at once, as an install asks; the answer of one breaks off half way.
  state.next = ['before', 'half'];
  const [cnames, records] = await Promise.all([api.getCNAMERecords(), api.getDNSRecords()]);
  assert.equal(cnames[0].target, 'box.example');
  assert.equal(records[0].ip, '192.0.2.1');
});

test('the sign-in is asked again too', async (t) => {
  const { api, state } = await pihole(t);
  state.next = ['before'];
  assert.equal((await api.getDNSRecords()).length, 1);
  assert.deepEqual(state.asked.slice(0, 2), ['POST /api/auth', 'POST /api/auth']);
});

const changes: Array<[string, (api: Api) => Promise<void>, 'hosts' | 'cnameRecords', string[]]> = [
  ['add a DNS record', (api) => api.addDNSRecord('192.0.2.2', 'new.example'), 'hosts', ['192.0.2.1 old.example', '192.0.2.2 new.example']],
  ['remove a DNS record', (api) => api.removeDNSRecord('192.0.2.1', 'old.example'), 'hosts', []],
  ['add a CNAME', (api) => api.addCNAMERecord('new.example', 'box.example'), 'cnameRecords', ['old.example,box.example', 'new.example,box.example']],
  ['remove a CNAME', (api) => api.removeCNAMERecord('old.example', 'box.example'), 'cnameRecords', []],
];
for (const [name, change, list, wanted] of changes) {
  test(`${name}: done once, whether Pi-hole is away or the write is cut off before or after it took it`, async (t) => {
    const refused = await pihole(t);
    await refused.api.getDNSRecords();
    await refused.away(3_000);
    await change(refused.api);
    assert.deepEqual([...refused.state[list]], wanted);

    for (const [fault, sent] of [['before', 2], ['after', 1]] as const) {
      const cut = await pihole(t);
      await cut.api.getDNSRecords();
      cut.state.next = [null, fault];
      await change(cut.api);
      assert.deepEqual([...cut.state[list]], wanted, `cut off ${fault}`);
      // One that arrived is seen in the list and not sent again.
      assert.equal(writes(cut.state.asked), sent, `cut off ${fault}`);
    }
  });
}

test('Pi-hole that never comes back: the named error after the limit, and the install says so', async (t) => {
  const { api, stop, now } = await pihole(t);
  await api.getDNSRecords();
  await stop();
  for (const ask of [() => api.getCNAMERecords(), () => api.addDNSRecord('192.0.2.2', 'new.example')]) {
    const started = now();
    const error = await ask().then(() => null, (reason: Error) => reason);
    const took = now() - started;
    assert.equal(error?.name, 'PiholeNotAnsweringError');
    assert.ok(took >= 13_000 && took < 25_000, `gave up after ${took} ms`);
    assert.doesNotMatch(error!.message, /install/, 'Settings shows these words too');
    assert.equal(sensitivitySafeInstallError(error), piholeReady.PIHOLE_NOT_ANSWERING_MESSAGE);
  }
});

test('an HTTP error answer is not asked again, and a write that only adds is never sent twice', async (t) => {
  const { api, state } = await pihole(t);
  await api.getDNSRecords();
  state.asked = [];
  state.next = [400];
  await assert.rejects(api.getDNSRecords(), /refused with 400/);
  assert.equal(state.asked.length, 1);
  state.asked = [];
  state.next = ['before'];
  await assert.rejects(api.addDomain('ads.example', 'blacklist'), /fetch failed/);
  assert.equal(state.asked.length, 1);
});

test('a request that joins a sign-in under way has its own full time', async (t) => {
  const { api, stop, away } = await pihole(t);
  await stop();
  const first = api.getDNSRecords().then(() => null, (reason: Error) => reason);
  await new Promise((resolve) => setTimeout(resolve, 13_000 / SPEED));
  const second = api.getCNAMERecords();
  await away(6_000);
  assert.equal((await first)?.name, 'PiholeNotAnsweringError');
  assert.equal((await second).length, 1);
});

test('a write whose sign-in was cut off had not gone out: it is sent once the sign-in works', async (t) => {
  const { api, state } = await pihole(t);
  state.next = ['before'];
  await api.addDomain('ads.example', 'blacklist');
  assert.deepEqual(state.asked, ['POST /api/auth', 'POST /api/auth', 'POST /api/domains/deny/exact']);
});

test('a caller with its own time limit is not held longer by a sign-in under way', async (t) => {
  const { api, state } = await pihole(t);
  state.silent = true;
  const started = Date.now();
  await assert.rejects(api.getPiholeVersion(200), { name: 'TimeoutError' });
  assert.ok(Date.now() - started < 2_000);
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms / SPEED));
const REMOVAL = { waitForSeat: true };

test('forty removals in a row leave Pi-hole\'s sessions free, though its web restarts after every change', async (t) => {
  const { api, state } = await pihole(t);
  const names = Array.from({ length: 40 }, (_, index) => `app${index}.example`);
  state.hosts = names.map((name) => `192.0.2.1 ${name}`);
  state.restartsAfter = 1_000;
  let most = 0;
  for (const name of names) {
    await api.getCNAMERecords(REMOVAL);
    await api.removeDNSRecord('192.0.2.1', name, REMOVAL);
    await Promise.all([api.getCNAMERecords(REMOVAL), api.getDNSRecords(REMOVAL)]);
    // The rest of the removal: the login is let go just as the web restarts.
    await wait(1_300);
    most = Math.max(most, state.seats.size);
  }
  await wait(3_000);
  assert.equal(state.hosts.length, 0);
  assert.ok(state.signIns >= 20, `the login was let go between removals (${state.signIns} sign-ins)`);
  assert.ok(most <= 2, `${most} sessions taken at once`);
  assert.equal(state.seats.size, 0);
});

test('a removal waits for a free session: it goes on once one is, and says Pi-hole is busy after a minute', async (t) => {
  const { api, state, now } = await pihole(t);
  for (let index = 0; index < 16; index++) state.seats.add(`other${index}`);
  // A page is told at once.
  let started = now();
  await assert.rejects(api.getDNSRecords(), { name: 'PiholeBusyError', message: 'Pi-hole is busy' });
  assert.ok(now() - started < 5_000);

  setTimeout(() => state.seats.delete('other0'), 20_000 / SPEED);
  started = now();
  await api.removeDNSRecord('192.0.2.1', 'old.example', REMOVAL);
  assert.ok(now() - started >= 19_000 && now() - started < 35_000, `took ${now() - started} ms`);
  assert.equal(state.hosts.length, 0);

  await wait(3_000);
  for (let index = 0; index < 16; index++) state.seats.add(`other${index}`);
  started = now();
  await assert.rejects(api.removeCNAMERecord('old.example', 'box.example', REMOVAL), { name: 'PiholeBusyError' });
  assert.ok(now() - started >= 50_000 && now() - started < 70_000, `gave up after ${now() - started} ms`);
});

test('two changes at once keep both records, also when Pi-hole goes away between one\'s read and its write', async (t) => {
  const rounds = await Promise.all(Array.from({ length: 20 }, async () => {
    const { api, state } = await pihole(t);
    await api.getDNSRecords();
    state.awayAfterRead = 900;
    const first = api.addDNSRecord('192.0.2.2', 'first.example');
    while (state.awayAfterRead) await new Promise((resolve) => setImmediate(resolve));
    // A little later, so its own tries fall between those of the first: it gets through before the first does.
    await wait(250);
    await Promise.all([first, api.addDNSRecord('192.0.2.3', 'second.example')]);
    return [...state.hosts].sort();
  }));
  for (const hosts of rounds) {
    assert.deepEqual(hosts, ['192.0.2.1 old.example', '192.0.2.2 first.example', '192.0.2.3 second.example']);
  }
});

test('a change made on Pi-hole\'s own page while a write was refused is kept', async (t) => {
  const { api, state } = await pihole(t);
  await api.getDNSRecords();
  state.awayAfterRead = 900;
  const change = api.addDNSRecord('192.0.2.2', 'new.example');
  while (state.awayAfterRead) await new Promise((resolve) => setImmediate(resolve));
  state.hosts = [...state.hosts, '192.0.2.9 by-hand.example'];
  await change;
  assert.deepEqual([...state.hosts], ['192.0.2.1 old.example', '192.0.2.9 by-hand.example', '192.0.2.2 new.example']);
});

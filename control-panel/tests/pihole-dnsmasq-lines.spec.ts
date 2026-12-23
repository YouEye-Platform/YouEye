import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { withRealOperations } from './fixtures/update-provider-harness';

const root = process.cwd();

/**
 * pihole-api.ts with Incus and Pi-hole's HTTP API replaced. `ftl` is what FTL serves as `misc.dnsmasq_lines`;
 * `loadAfter` is how many reads pass before FTL shows a `pihole-FTL --config` write (never, when null).
 */
function load(options: { exitCode?: number; loadAfter?: number | null; initial?: string[] } = {}) {
  const source = ts.transpileModule(readFileSync(path.join(root, 'src/lib/apps/pihole-api.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const state = { ftl: options.initial ?? [], pending: null as string[] | null, reads: 0, execs: [] as string[][], patches: 0 };
  const exports: Record<string, unknown> = {};
  const fetch = async (url: string, init: RequestInit = {}) => {
    const json = (body: unknown, status = 200) => ({ ok: status < 300, status, json: async () => body });
    if (url.endsWith('/api/auth')) return json({ session: { valid: true, sid: 's', csrf: 'c', validity: 1800 } });
    if (url.includes('/api/config/misc')) {
      // Pi-hole 2026.11.0's answer to an API write of misc.dnsmasq_lines (checked on a box).
      if (init.method === 'PATCH') {
        state.patches += 1;
        return json({ error: { key: 'bad_request', hint: 'misc.dnsmasq_lines', message: 'This config option can only be set in pihole.toml, through an environment variable or using pihole-FTL --config, not via the API' } }, 400);
      }
      state.reads += 1;
      if (state.pending && options.loadAfter !== null && state.reads > (options.loadAfter ?? 0)) {
        state.ftl = state.pending; state.pending = null;
      }
      return json({ config: { misc: { dnsmasq_lines: state.ftl } } });
    }
    throw new Error(`unexpected request ${url}`);
  };
  const modules: Record<string, unknown> = {
    '@/lib/incus/container-ip': { getContainerIP: async () => '10.0.0.3' },
    '@/lib/apps/secrets': { getPiholePassword: async () => 'pw' },
    '@/lib/apps/manifest': { PIHOLE_MANIFEST: { containerName: 'youeye-pihole' } },
    '@/lib/incus/server': {
      async execCommand(container: string, command: string[]) {
        assert.equal(container, 'youeye-pihole');
        state.execs.push(command);
        if ((options.exitCode ?? 0) === 0) state.pending = JSON.parse(command[3]);
        return { exitCode: options.exitCode ?? 0, stdout: '', stderr: options.exitCode ? 'Invalid value' : '' };
      },
    },
  };
  let now = 0;
  const clock = { now: () => now };
  // Each copy of the module in a function of its own, all in one realm (as Next.js loads a module once per bundle).
  const second: Record<string, unknown> = {};
  runInNewContext(`(function (exports) {${source}\n})(exports); (function (exports) {${source}\n})(second);`, {
    exports, second, fetch, AbortSignal, console: { log() {}, warn() {}, error() {} },
    Date: { now: () => clock.now() }, JSON, Promise, Set,
    setTimeout: (fn: () => void, ms: number) => { now += ms; fn(); },
    require: withRealOperations((id: string) => { if (!(id in modules)) throw new Error(`unexpected module ${id}`); return modules[id]; }),
  });
  type Api = Record<string, (...args: string[]) => Promise<void>>;
  return { api: exports as Api, otherCopy: second as Api, state };
}

test('DNS lines are written with pihole-FTL --config, never the API Pi-hole refuses them on', async () => {
  const { api, state } = load({ initial: ['address=/old.example/192.0.2.1', 'server=/lan/192.0.2.9'], loadAfter: 2 });
  await api.setDomainDNS('box.example', '192.0.2.10', 'old.example');
  assert.equal(state.patches, 0);
  assert.equal(JSON.stringify(state.execs), JSON.stringify([['pihole-FTL', '--config', 'misc.dnsmasq_lines',
    JSON.stringify(['server=/lan/192.0.2.9', 'address=/box.example/192.0.2.10'])]]));
  // It returns once FTL shows the new lines (it read until it did).
  assert.equal(JSON.stringify(state.ftl), JSON.stringify(['server=/lan/192.0.2.9', 'address=/box.example/192.0.2.10']));
  assert.ok(state.reads >= 3);
});

test('a refused write or one FTL never loads fails, so the caller can say DNS was not set', async () => {
  const refused = load({ exitCode: 5 });
  await assert.rejects(refused.api.setDomainDNS('box.example', '192.0.2.10'), /pihole-FTL --config exited 5: Invalid value/);
  const unloaded = load({ loadAfter: null });
  await assert.rejects(unloaded.api.setDomainDNS('box.example', '192.0.2.10'), /has not loaded them/);
});

test('removing a domain that has no lines writes nothing', async () => {
  const { api, state } = load({ initial: ['server=/lan/192.0.2.9'] });
  await api.removeDomainDNS('box.example');
  assert.equal(state.execs.length, 0);
});

test('the address Pi-hole gives each of the box\'s names, in the order asked; a name without a line is left out', async () => {
  const { api } = load({ initial: ['server=/lan/192.0.2.1', 'address=/Home.Example.Test/192.0.2.20', 'address=/id.old.example.test/192.0.2.21',
    'address=/blocked.example.test/#', 'address=/bad.example.test/999.1.1.1'] });
  const getNameAddresses = api.getNameAddresses as unknown as (names: string[]) => Promise<Array<{ name: string; ip: string }>>;
  // A line whose address is not a well-formed IPv4 one (999.1.1.1) is left out like a missing one.
  assert.equal(JSON.stringify(await getNameAddresses(['id.old.example.test', 'home.example.test', 'missing.example.test', 'blocked.example.test', 'bad.example.test', 'home.example.test'])),
    JSON.stringify([{ name: 'id.old.example.test', ip: '192.0.2.21' }, { name: 'home.example.test', ip: '192.0.2.20' }]));
});

test('host records for the box\'s names: owned ones replaced, others kept, a write only when the set changes', async () => {
  const owner = 'host-record=nas.box.example,alias.box.example,192.0.2.50';
  const mark = ' # YouEye box host record';
  const { api, state } = load({ initial: ['server=/lan/192.0.2.9', 'address=/box.example/192.0.2.10', owner,
    `host-record=gone.box.example,192.0.2.10${mark}`] });
  const setBoxHostRecords = api.setBoxHostRecords as unknown as
    (records: Array<{ name: string; ip: string }>) => Promise<boolean>;
  const records = [{ name: 'notes.box.example', ip: '192.0.2.10' }, { name: 'id.Box.Example', ip: '192.0.2.10' },
    { name: 'alias.box.example', ip: '192.0.2.10' }];
  assert.equal(await setBoxHostRecords(records), true);
  assert.equal(JSON.stringify(state.ftl), JSON.stringify(['server=/lan/192.0.2.9', 'address=/box.example/192.0.2.10',
    owner, `host-record=id.box.example,192.0.2.10${mark}`, `host-record=notes.box.example,192.0.2.10${mark}`]));
  // The same set in another order, or the lines moved by a later address= write: nothing written.
  state.ftl = [`host-record=notes.box.example,192.0.2.10${mark}`, 'server=/lan/192.0.2.9', owner,
    `host-record=id.box.example,192.0.2.10${mark}`, 'address=/box.example/192.0.2.10'];
  assert.equal(await setBoxHostRecords([...records].reverse()), false);
  assert.equal(state.execs.length, 1);
  await assert.rejects(setBoxHostRecords([{ name: 'bad name', ip: '192.0.2.10' }]), /Invalid host record/);
  await assert.rejects(setBoxHostRecords([{ name: 'box.example', ip: '2001:db8::1' }]), /Invalid host record/);
  assert.equal(state.execs.length, 1);
  assert.equal(await setBoxHostRecords([]), true);
  assert.equal(JSON.stringify(state.ftl), JSON.stringify(['server=/lan/192.0.2.9', owner, 'address=/box.example/192.0.2.10']));
});

test('two line writes at once both land: each reads what the other wrote', async () => {
  const { api, state } = load({ initial: ['server=/lan/192.0.2.9'] });
  const setBoxHostRecords = api.setBoxHostRecords as unknown as (records: Array<{ name: string; ip: string }>) => Promise<boolean>;
  await Promise.all([api.setDomainDNS('box.example', '192.0.2.10'),
    setBoxHostRecords([{ name: 'box.example', ip: '192.0.2.10' }])]);
  assert.equal(JSON.stringify(state.ftl), JSON.stringify(['server=/lan/192.0.2.9', 'address=/box.example/192.0.2.10',
    'host-record=box.example,192.0.2.10 # YouEye box host record']));
});

test('two copies of the module (a route bundle and the health pass) share the one queue of line writes', async () => {
  const { api, otherCopy, state } = load({ initial: ['server=/lan/192.0.2.9'] });
  await Promise.all([api.setDomainDNS('box.example', '192.0.2.10'),
    (otherCopy.setBoxHostRecords as unknown as (records: Array<{ name: string; ip: string }>) => Promise<boolean>)(
      [{ name: 'id.box.example', ip: '192.0.2.10' }])]);
  assert.equal(JSON.stringify(state.ftl), JSON.stringify(['server=/lan/192.0.2.9', 'address=/box.example/192.0.2.10',
    'host-record=id.box.example,192.0.2.10 # YouEye box host record']));
});

test('the route and startup share one login, release it when idle and retry an expired session only once', async () => {
  const source = ts.transpileModule(readFileSync('src/lib/apps/pihole-api.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  let logins = 0;
  let rejected = false;
  let full = false;
  const closed: string[] = [];
  const shared = {};
  const timers = new Set<() => void>();
  const runTimers = () => { for (const fn of timers) fn(); timers.clear(); };
  const fake = async (url: string, init: RequestInit) => {
    assert.doesNotMatch(url, /sid=/);
    if (init.method === 'POST') {
      if (full) return new Response(null, { status: 429 });
      return Response.json({ session: { valid: true, sid: String(++logins), csrf: 'c' } });
    }
    const sid = new Headers(init.headers).get('X-FTL-SID')!;
    if (init.method === 'DELETE') {
      closed.push(sid);
      return new Response(null, { status: 204 });
    }
    assert.equal(sid, String(logins));
    return Response.json({}, { status: rejected ? 401 : 200 });
  };
  function bundle() {
    const exports = {} as typeof import('../src/lib/apps/pihole-api');
    const modules: Record<string, unknown> = {
      '@/lib/incus/container-ip': { getContainerIP: async () => 'localhost' },
      '@/lib/incus/operations': {},
      '@/lib/apps/secrets': { getPiholePassword: async () => 'test' },
      '@/lib/apps/manifest': { PIHOLE_MANIFEST: { containerName: 'test' } },
    };
    runInNewContext(source, {
      exports, globalThis: shared, AbortSignal, fetch: fake, require: (id: string) => modules[id],
      setTimeout(fn: () => void) { timers.add(fn); return { fn, unref() {} }; },
      clearTimeout(timer: { fn: () => void }) { timers.delete(timer.fn); },
    });
    return exports.piholeRequest;
  }
  const startup = bundle(), route = bundle();
  await Promise.all([startup('/api/info/version'), route('/api/config/dns')]);
  assert.equal(logins, 1);
  const read = route('/api/config/dns');
  await read;
  assert.equal(timers.size, 1);
  runTimers();
  assert.deepEqual(closed, ['1']);
  full = true;
  await assert.rejects(route('/api/config/dns'), { name: 'PiholeBusyError' });
  full = false;
  rejected = true;
  await assert.rejects(startup('/api/info/version'), /401/);
  assert.equal(logins, 3);
  assert.equal(timers.size, 0);
  rejected = false;
  await route('/api/info/version');
  assert.equal(logins, 4);
  runTimers();
  assert.deepEqual(closed, ['1', '4']);
});

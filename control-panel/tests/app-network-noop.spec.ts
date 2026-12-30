import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import * as ipam from '../src/lib/incus/app-network-ipam';
import * as equality from '../src/lib/incus/config-equality';
import * as caddy from '../src/lib/incus/app-network-caddy-nic';
import * as nicIpv6 from '../src/lib/incus/nic-ipv6';
import * as connectionNic from '../src/lib/incus/connection-nic';
import * as changes from '../src/lib/incus/network-changes';
import * as keptReads from '../src/lib/incus/kept-reads';
import * as appExec from '../src/lib/market/app-exec';
import * as containerOrder from '../src/lib/apps/container-order';
import { spineClient } from '../src/lib/spine/client';
import { withRealOperations } from './fixtures/update-provider-harness';
const require = createRequire(import.meta.url);

function fixture(count = 1, options: { stopped?: boolean; stoppedAnswers?: boolean[]; exec?: boolean; reach?: { lanAccess?: boolean; internet?: boolean }; nat?: string;
  /** The app that uses the shared database, so a doorway of it leads to `youeye-postgres`. */
  sharedDatabase?: string;
  /** A restore of the app was cut while it replaced it. */
  restoreCut?: boolean;
  /** The box's names as Pi-hole answers them (`readBoxNameAddresses`); null: Pi-hole unreadable. None by default. */
  boxNames?: Array<{ name: string; ip: string; local?: boolean }> | null } = {}) {
  const box: { names: Array<{ name: string; ip: string; local?: boolean }> | null; duringRead?: () => Promise<unknown> } = {
    names: options.boxNames === undefined ? [] : options.boxNames };
  const lease = { appId: 'example', bridgeId: 1, bridgeName: 'yeapp1', cidr: '10.76.0.0/27', gateway: '10.76.0.1', state: 'active', operationId: 'fixture-operation' };
  const network = { name: 'yeapp1', config: { 'ipv4.address': '10.76.0.1/27', 'raw.dnsmasq': 'server=192.0.2.14\naddress=/id.youeye/10.76.0.1\nlocal=/id.youeye/', 'user.youeye.kind': 'app-network', 'user.youeye.app_id': 'example', 'user.youeye.cidr': lease.cidr, 'user.youeye.operation_id': lease.operationId } };
  const instances: Record<string, any> = {
    'youeye-control': { devices: { 'youeye-host-ipv4-routes': { type: 'disk', source: '/proc/net/route', path: '/host/proc/net/route', readonly: 'true' } } },
    'youeye-ui': { devices: { unrelated: { type: 'disk', path: '/unrelated' } } },
    'youeye-caddy': { devices: {} },
    'app-example': { status: 'Stopped', devices: { eth0: { type: 'nic', network: 'yeapp1', name: 'eth0' } } },
  };
  const leases = Array.from({ length: count }, (_, i) => ({ ...lease, appId: i ? `example${i + 1}` : lease.appId, bridgeId: i + 1, bridgeName: `yeapp${i + 1}`, cidr: `10.76.${Math.floor(i / 8)}.${(i % 8) * 32}/27`, gateway: `10.76.${Math.floor(i / 8)}.${(i % 8) * 32 + 1}` }));
  if (options.nat) network.config['ipv4.nat'] = options.nat;
  const networks = leases.map(l => ({ ...structuredClone(network), name: l.bridgeName, config: { ...network.config, 'ipv4.address': `${l.gateway}/27`, 'raw.dnsmasq': `server=192.0.2.14\naddress=/id.youeye/${l.gateway}\nlocal=/id.youeye/`, 'user.youeye.app_id': l.appId, 'user.youeye.cidr': l.cidr } }));
  for (const l of leases) instances[`app-${l.appId}`] = { status: 'Stopped', devices: { eth0: { type: 'nic', network: l.bridgeName, name: 'eth0' } } };
  // exec:: a running app whose main runs commands in its running `ws` sidecar.
  if (options.exec) {
    instances['app-example'].status = 'Running';
    instances['app-example-ws'] = { status: 'Running', devices: { eth0: { type: 'nic', network: 'yeapp1', name: 'eth0' } } };
  }
  const issues: any[] = []; const resolved: string[] = [];
  // The pass's own globals: what it keeps between passes (`kept` below).
  const context: Record<string, any> = {};
  /** Bridges Incus still lists and no longer has: another app's removal deleted them after the list was answered. */
  const removed = new Set<string>();
  /** Moves the reconciler's clock; Incus's unfinished operations; a request that Incus refuses. */
  const world: { ahead: number; operations: any[]; refuse?: (method: string, url: string) => string | undefined } = { ahead: 0, operations: [] };
  const acls: Record<string, any> = {}; const reads: string[] = []; let failNextAclRead = false; let advanceAtAudit = false; let networkReads = 0; let raced = false;
  const writes: string[] = []; let inventories = 0; let admitted = 0; let locked = false; let deny = false; let advance = false;
  const ips: Record<string, string> = { 'youeye-ui': '192.0.2.11', 'youeye-postgres': '192.0.2.12', 'youeye-control': '192.0.2.13', 'youeye-pihole': '192.0.2.14', 'youeye-caddy': '192.0.2.15', 'youeye-pointer': '192.0.2.16' };
  const ok = (metadata: any) => ({ type: 'sync', status_code: 200, metadata: structuredClone(metadata) });
  class AdmissionError extends Error {}
  const mocks: Record<string, any> = {
    './server': { incusRequest: async (method: string, url: string, body?: any) => {
      if (method !== 'GET') { assert.ok(locked, 'every effect stays under app admission and lock'); writes.push(`${method} ${url}`); }
      // As the real request does (network-changes.ts).
      const network = changes.networkChangedBy(method, url, body); const acl = changes.aclChangedBy(method, url, body);
      if (network !== undefined || acl !== undefined) changes.announceIncusChange({ network, acl });
      if (method === 'GET') reads.push(url);
      const refusal = world.refuse?.(method, url);
      if (refusal) return { type: 'error', error_code: 400, error: refusal };
      if (url === '/1.0/operations?recursion=1') return ok({ running: world.operations });
      if (url === '/1.0/networks') { inventories++; return ok(networks.map(n => `/1.0/networks/${n.name}`)); }
      const net = networks.find(n => url === `/1.0/networks/${n.name}`);
      if (method === 'GET' && net && removed.has(net.name)) return { type: 'error', status: 'Error', status_code: 0, error_code: 404, error: 'Network not found' };
      if (net) {
        networkReads++;
        if (advanceAtAudit && networkReads === count + 1) { leases[0].operationId = 'new-operation'; networks[0].config['user.youeye.operation_id'] = 'new-operation'; raced = true; }
        if (method !== 'GET') Object.assign(net.config, body.config); return ok(net);
      }
      if (url === '/1.0/network-acls' && method === 'POST') { acls[body.name] = structuredClone(body); return ok({}); }
      if (url.startsWith('/1.0/network-acls/')) {
        if (method === 'GET' && failNextAclRead) { failNextAclRead = false; throw new Error('provider disconnected'); }
        const name = url.split('/').pop()!;
        if (method === 'PUT') acls[name] = structuredClone(body);
        return acls[name] ? ok(acls[name]) : { type: 'error', error_code: 404 };
      }
      const name = url.split('/')[3];
      if (instances[name]) { if (method === 'PATCH') Object.assign(instances[name].devices, structuredClone(body.devices)); return ok(instances[name]); }
      if (method === 'GET' && /^\/1\.0\/instances\/youeye-[a-z]+$/.test(url)) return { type: 'error', error_code: 404, error: 'Instance not found' };
      throw Error(`Unexpected request ${method} ${url}`);
    } },
    './config-equality': equality,
    './kept-reads': keptReads,
    './instance-round': { listInstancesByName: async () => {
      reads.push('/1.0/instances?recursion=1');
      return new Map(Object.entries(structuredClone(instances)).map(([name, record]) => [name, { name, ...record }]));
    } },
    './app-network-caddy-nic': caddy,
    // Closed: the gate's own spec is boot-start-order.spec.ts.
    './nic-ipv6': { ...nicIpv6, nicIpv6Gate: async () => ({ allowed: false, noIpv6Networks: new Set<string>() }) },
    './connection-nic': connectionNic,
    '@/lib/apps/container-order': containerOrder,
    './snapshot': { stopTimeoutSec: () => 1, stopContainerOrForce: async (name: string) => { assert.ok(locked); writes.push(`PUT /1.0/instances/${name}/state`); instances[name].status = 'Stopped'; } },
    './static-ips': { getSystemStaticIP: async (name: string) => ips[name], getSubnetBase: async () => '192.0.2' },
    'fs/promises': { readFile: async (p: string) => p.endsWith('route') ? 'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n' : '{}' },
    'yaml': { parse: JSON.parse },
    './app-network-ipam': { ...ipam, readIpamState: async () => structuredClone({ leases }), withAppNetworkOperationLock: async (_app: string, _operation: string, fn: () => Promise<any>) => {
      locked = true; try { return await fn(); } finally { locked = false; }
    } },
    '@/lib/market/update-admission': { AppLifecycleAdmissionError: AdmissionError, withAppLifecycle: async (_app: string, fn: () => Promise<any>) => {
      admitted++; if (deny) throw new AdmissionError('reserved');
      if (advance) { leases[0].operationId = 'new-operation'; networks[0].config['user.youeye.operation_id'] = 'new-operation'; }
      return fn();
    } },
    '@/lib/health/issues': { resolveIssue: async (id: string) => { resolved.push(id); }, observeIssue: async (issue: any) => { issues.push(issue); } },
    '../market/app-exec': appExec,
    '../market/install-tracker': { getAllActiveInstalls: () => [], isInterruptedInstallCleanupPending: () => false },
    // The background route check after a network gains its route line logs its failure with it.
    '@/lib/identity/location': { CONTROL_CONTAINER: 'youeye-control', IDENTITY_CONTAINER: 'youeye-id', IDENTITY_PORT: 3001, identityContainer: async () => 'youeye-control' },
    '@/lib/market/install-tracker': { describeErrorChainForLog: String },
    '../market/app-prober': { shouldSuppressAppRecovery: () => options.stoppedAnswers?.length ? options.stoppedAnswers.shift()! : !!options.stopped },
    // `duringRead`: something that happens after Pi-hole answered and before the pass writes (a domain change).
    '../apps/box-names-dns': { readBoxNameAddresses: async () => { const names = structuredClone(box.names); await box.duringRead?.(); return names; } },
    '../apps/unfinished-removal': { restoreUnfinished: async () => options.restoreCut === true },
    '../market/metadata': { readInstallMetadata: async (appId: string) => (options.exec
      ? { appId, installationId: 'inst-example', lifecycleState: 'installed', containers: [{ name: 'main', containerName: `app-${appId}`, type: 'oci', primary: true }, { name: 'ws', containerName: `app-${appId}-ws`, type: 'oci' }], execSidecars: ['ws'], databaseMode: 'none', hasSSO: false }
      : { appId, lifecycleState: 'installed', containers: [{ name: 'main', containerName: `app-${appId}`, type: 'oci' }], databaseMode: options.sharedDatabase === appId ? 'shared' : 'none', hasSSO: false, ...options.reach }) },
  };
  const exports: Record<string, any> = {};
  vm.runInNewContext(ts.transpileModule(readFileSync('src/lib/incus/app-network.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText, Object.assign(context, {
    exports, structuredClone, process: { env: { HOST_IP: '198.51.100.20' } }, console: { log() {}, warn() {}, error() {} },
    Date: class extends Date { static now() { return Date.now() + world.ahead; } }, setTimeout, clearTimeout,
    require: withRealOperations((name: string) => { if (name in mocks) return mocks[name]; if (['crypto', 'path', 'node:async_hooks'].includes(name)) return require(name); return {}; }),
  }));
  return { removed, leases, reconcile: exports.reconcileAppNetworks, writeBoxNames: exports.writeBoxNamesToAppBridges, box, issues, resolved, world, instances,
    /** When a stopped app's network was audited, and when its bridge was read. */
    kept: { get audits() { return context.__youeyeStoppedNetworkAudits as Map<string, number>; }, get bridges() { return context.__youeyeKeptBridgeReads as Map<string, { at: number; network: { config: Record<string, string> } }>; } },
    writes, reads, networks, get acl() { return acls['ye-app-example-egress']; }, disconnect() { failNextAclRead = true; }, race() { advanceAtAudit = true; networkReads = 0; acls['ye-app-example-egress'].description = 'racing drift'; }, raced: () => raced, inventories: () => inventories, admitted: () => admitted, deny() { deny = true; }, advance() { advance = true; }, moveOn() { leases[0].operationId = 'new-operation'; networks[0].config['user.youeye.operation_id'] = 'new-operation'; } };
}

test('real network reconciler converges then performs zero unchanged writes with one full inventory per pass', async () => {
  const f = fixture();
  assert.equal((await f.reconcile()).unresolved.length, 0);
  assert.ok(f.writes.length >= 4);
  // A bridge made before 0.6.21 gets Caddy's DNS rule once, its other lines unchanged (connection-nic.ts).
  assert.equal(f.writes.filter((write) => write === 'PATCH /1.0/networks/yeapp1').length, 1);
  assert.equal(f.networks[0].config['raw.dnsmasq'], 'server=192.0.2.14\naddress=/id.youeye/10.76.0.1\nlocal=/id.youeye/'
    + '\ndhcp-name-match=set:ye-connection,youeye-caddy\ndhcp-option=tag:ye-connection,6\ndhcp-option=tag:ye-connection,121,10.76.0.1/32,0.0.0.0');
  f.writes.length = 0; const before = f.inventories(); const admissions = f.admitted();
  const unchanged = await f.reconcile();
  assert.equal(unchanged.unresolved.length, 0);
  assert.equal(unchanged.observedNetworks.length, 1);
  assert.equal(f.admitted(), admissions, 'no-effect audits do not acquire mutation leases');
  assert.deepEqual(f.writes, []);
  assert.equal(f.inventories() - before, 1, 'unchanged audit never enters full mutation observation');
  assert.equal(f.instances['app-example'].status, 'Stopped');
  assert.equal(f.instances['youeye-ui'].devices.unrelated.path, '/unrelated');
});

const CADDY_LINES = '\ndhcp-name-match=set:ye-connection,youeye-caddy\ndhcp-option=tag:ye-connection,6';

test('a bridge from before gains the box\'s names at the first pass, keeps them, and follows Pi-hole\'s', async () => {
  const f = fixture(1, { boxNames: [{ name: 'box.example.test', ip: '192.0.2.20' }, { name: 'id.box.example.test', ip: '192.0.2.20', local: true }] });
  assert.equal((await f.reconcile()).unresolved.length, 0);
  assert.equal(f.writes.filter((write) => write === 'PATCH /1.0/networks/yeapp1').length, 1, 'one write for every new line');
  assert.equal(f.networks[0].config['raw.dnsmasq'], 'server=192.0.2.14\naddress=/id.youeye/10.76.0.1\nlocal=/id.youeye/'
    + `${CADDY_LINES}\ndhcp-option=tag:ye-connection,121,10.76.0.1/32,0.0.0.0`
    + '\naddress=/box.example.test/192.0.2.20\naddress=/id.box.example.test/192.0.2.20\nlocal=/id.box.example.test/');
  f.writes.length = 0;
  const unchanged = await f.reconcile();
  assert.equal(unchanged.unresolved.length, 0);
  assert.equal(unchanged.observedNetworks.length, 1);
  assert.deepEqual(f.writes, []);
  // A rename the pass sees in Pi-hole (a domain change whose bridge write failed): the old lines go.
  f.box.names = [{ name: 'home.example.test', ip: '192.0.2.21' }, { name: 'id.home.example.test', ip: '192.0.2.21', local: true }];
  await f.reconcile();
  assert.match(f.networks[0].config['raw.dnsmasq'], /\naddress=\/home\.example\.test\/192\.0\.2\.21\naddress=\/id\.home\.example\.test\/192\.0\.2\.21\nlocal=\/id\.home\.example\.test\/$/);
  assert.doesNotMatch(f.networks[0].config['raw.dnsmasq'], /box\.example\.test/);
  assert.match(f.networks[0].config['raw.dnsmasq'], /^server=192\.0\.2\.14\naddress=\/id\.youeye\/10\.76\.0\.1\nlocal=\/id\.youeye\//);
});

test('a pass that read the names before a domain change leaves the bridges as the change wrote them', async () => {
  // The bridge has no box names yet (setup has just given the box its domain), so the pass has a repair to make.
  const f = fixture(1, { boxNames: [] });
  await f.reconcile();
  f.box.names = [{ name: 'box.example.test', ip: '192.0.2.20' }];
  const renamed = [{ name: 'home.example.test', ip: '192.0.2.20' }, { name: 'id.home.example.test', ip: '192.0.2.20', local: true }];
  // The domain changes while the next pass holds the old names: the change writes the bridges at once.
  f.box.duringRead = async () => { f.box.duringRead = undefined; f.box.names = renamed; await f.writeBoxNames(renamed); };
  await f.reconcile();
  const dns = f.networks[0].config['raw.dnsmasq'];
  assert.match(dns, /\naddress=\/home\.example\.test\/192\.0\.2\.20\naddress=\/id\.home\.example\.test\/192\.0\.2\.20\nlocal=\/id\.home\.example\.test\/$/);
  assert.doesNotMatch(dns, /box\.example\.test/, 'the old names were not put back');
  // The next pass reads the new names and changes nothing.
  f.writes.length = 0;
  await f.reconcile();
  assert.equal(f.networks[0].config['raw.dnsmasq'], dns);
  assert.deepEqual(f.writes, []);
});

test('Pi-hole unreadable: every bridge keeps the names it has, and the pass says so', async () => {
  const f = fixture(1, { boxNames: [{ name: 'box.example.test', ip: '192.0.2.20' }] });
  await f.reconcile();
  const before = f.networks[0].config['raw.dnsmasq'];
  f.box.names = null; f.writes.length = 0;
  const result = await f.reconcile();
  assert.equal(JSON.stringify(result.unresolved), JSON.stringify(['app-network-box-names:Pi-hole could not be read']));
  assert.equal(f.networks[0].config['raw.dnsmasq'], before);
  assert.deepEqual(f.writes, []);
  // An old bridge gets its other lines and no box names while Pi-hole is unreadable.
  const old = fixture(1, { boxNames: null });
  await old.reconcile();
  assert.doesNotMatch(old.networks[0].config['raw.dnsmasq'], /box\.example|address=\/(?!id\.youeye)/);
  assert.match(old.networks[0].config['raw.dnsmasq'], /youeye-caddy/);
});

test('a domain change: every active bridge follows at once, and a bridge already right is not written', async () => {
  const f = fixture(3, { boxNames: [{ name: 'box.example.test', ip: '192.0.2.20' }] });
  await f.reconcile(); f.writes.length = 0;
  const names = [{ name: 'home.example.test', ip: '192.0.2.20' }, { name: 'id.old.example.test', ip: '192.0.2.20', local: true }];
  assert.equal(JSON.stringify(await f.writeBoxNames(names)), JSON.stringify({ changed: ['example', 'example2', 'example3'], failed: [] }));
  for (const network of f.networks) {
    const lines = network.config['raw.dnsmasq'].split('\n');
    assert.deepEqual(lines.slice(-3), ['address=/home.example.test/192.0.2.20',
      'address=/id.old.example.test/192.0.2.20', 'local=/id.old.example.test/'], network.name);
    assert.ok(lines.includes(`address=/id.youeye/${network.config['ipv4.address'].split('/')[0]}`));
    assert.ok(!lines.some((line) => line.includes('box.example.test')));
  }
  f.writes.length = 0;
  assert.equal(JSON.stringify(await f.writeBoxNames(names)), JSON.stringify({ changed: [], failed: [] }));
  assert.deepEqual(f.writes.filter((write) => write.startsWith('PATCH')), []);
  // An app busy with its own work is not waited for: its bridge is left for the health pass.
  f.deny(); f.writes.length = 0;
  assert.equal(JSON.stringify(await f.writeBoxNames([{ name: 'other.example.test', ip: '192.0.2.20' }])),
    JSON.stringify({ changed: [], failed: ['example', 'example2', 'example3'] }));
  assert.deepEqual(f.writes.filter((write) => write.startsWith('PATCH')), []);
});

test('real ACL and device drift are repaired once; the next pass is read-only', async () => {
  const f = fixture(); await f.reconcile(); f.writes.length = 0;
  f.acl.egress[0].action = 'reject';
  f.instances['app-example'].devices.eth0['security.mac_filtering'] = 'false';
  f.instances['youeye-ui'].devices['app-example-ui-proxy'].connect = 'tcp:192.0.2.99:3000';
  const repaired = await f.reconcile();
  assert.equal(repaired.unresolved.length, 0);
  assert.equal(repaired.observedNetworks, undefined, 'a repair must refresh the outer inventory');
  assert.equal(f.writes.length, 3);
  f.writes.length = 0; await f.reconcile(); assert.deepEqual(f.writes, []);
});

test('reserved or advanced app ownership prevents reconciliation effects', async () => {
  for (const change of ['deny', 'advance'] as const) {
    const f = fixture(); f[change]();
    const changed = await f.reconcile();
    assert.equal(changed.unresolved.length, 0);
    assert.equal(changed.observedNetworks, undefined, 'ownership/admission races must not lend stale inventory');
    assert.deepEqual(f.writes, []); assert.equal(f.admitted(), 1);
  }
});

test('ACL equality tolerates only empty optional fields and ordering, and detects extra permissions', () => {
  const expected = { description: 'owned', egress: [{ action: 'reject', state: 'enabled', destination: '192.0.2.0/24' }] };
  const actual = { ...expected, config: {}, ingress: [], egress: [{ ...expected.egress[0], source: '' }] };
  assert.equal(equality.sameIncusAcl(actual, expected), true);
  actual.egress.push({ action: 'allow', state: 'enabled', destination: '198.51.100.0/24', source: '' });
  assert.equal(equality.sameIncusAcl(actual, expected), false);
});


test('17 unchanged apps share one full audit and one system-device read per pass', async () => {
  const f = fixture(17); await f.reconcile(); f.writes.length = 0; f.reads.length = 0;
  const before = f.inventories();
  assert.equal((await f.reconcile()).unresolved.length, 0);
  assert.equal(f.inventories() - before, 1);
  assert.deepEqual(f.writes, []);
  assert.equal(f.reads.filter(p => p === '/1.0/instances?recursion=1').length, 1);
  assert.deepEqual(f.reads.filter(p => /^\/1\.0\/instances\/[^/]+$/.test(p)), ['/1.0/instances/youeye-control'],
    'every container comes from the one list, but the Control Panel\'s own (its route view)');
  // An externally changed ACL is never hidden by the preceding pass's reads.
  f.acl.description = 'external drift';
  await f.reconcile();
  assert.deepEqual(f.writes, ['PUT /1.0/network-acls/ye-app-example-egress']);
});

test('a stopped app\'s network is audited every 10 minutes, a running one every pass', async () => {
  // The first pass converges; the second audits clean and records the time; the third skips the stopped app.
  const f = fixture(1, { stopped: true }); await f.reconcile(); await f.reconcile(); f.reads.length = 0;
  await f.reconcile();
  assert.ok(!f.reads.includes('/1.0/network-acls/ye-app-example-egress'), 'skipped within 10 minutes');
  assert.ok(!f.reads.includes('/1.0/instances/app-example'));
  const running = fixture(1); await running.reconcile(); await running.reconcile(); running.reads.length = 0;
  await running.reconcile();
  assert.ok(running.reads.includes('/1.0/network-acls/ye-app-example-egress'), 'a running app is audited every pass');
});

test('a pass reads only the bridges of apps that run, or whose audit is due: a stopped app\'s read is kept', async () => {
  const bridgeReads = (reads: string[]) => reads.filter((url) => /^\/1\.0\/networks\/yeapp\d+$/.test(url)).length;
  // Twenty apps stopped on purpose: the first passes converge and audit, the next ones read no bridge at all.
  const f = fixture(20, { stopped: true }); await f.reconcile(); await f.reconcile(); f.reads.length = 0;
  for (let i = 0; i < 3; i++) assert.equal((await f.reconcile()).unresolved.length, 0);
  assert.equal(bridgeReads(f.reads), 0, 'no bridge read for 20 stopped apps');
  assert.equal(f.reads.filter((url) => url === '/1.0/networks').length, 3, 'the name list is still read every pass');
  // A stopped app updated meanwhile (its bridge's ownership moved on): the kept read no longer matches the allocator, so
  // the pass looks again with every bridge read, and raises nothing.
  f.moveOn();
  f.reads.length = 0;
  const changed = await f.reconcile();
  assert.equal(changed.unresolved.length, 0, changed.unresolved.join('; '));
  assert.deepEqual(f.issues, []);
  assert.equal(bridgeReads(f.reads), 20, 'one fresh look, every bridge read once');
  // Started while the pass ran (stopped when it observed, running when it audits): its audit reads the bridge now.
  const started = { stopped: true, stoppedAnswers: [] as boolean[] };
  const s = fixture(1, started); await s.reconcile(); await s.reconcile(); s.reads.length = 0;
  started.stoppedAnswers.push(true, false);
  started.stopped = false;
  assert.equal((await s.reconcile()).unresolved.length, 0);
  assert.equal(bridgeReads(s.reads), 1, 'the started app\'s bridge was read for its audit');
  // Running apps: every bridge is read every pass, as before.
  const running = fixture(3); await running.reconcile(); running.reads.length = 0;
  await running.reconcile();
  assert.equal(bridgeReads(running.reads), 3);
});

test('a time kept from before the box\'s clock went back counts as over: a stopped app\'s bridge is read, its network audited', async () => {
  const BRIDGE = '/1.0/networks/yeapp1'; const ACL = '/1.0/network-acls/ye-app-example-egress';
  const later = () => Date.now() + 60 * 60_000;
  const box = async () => { const f = fixture(1, { stopped: true }); await f.reconcile(); await f.reconcile(); f.reads.length = 0; return f; };
  // The times as they should be: neither is read.
  const quiet = await box();
  await quiet.reconcile();
  assert.ok(!quiet.reads.includes(BRIDGE) && !quiet.reads.includes(ACL), quiet.reads.join());
  // The bridge read's time is in the future: read again, and kept with the time it is now.
  const read = await box();
  read.kept.bridges.get('yeapp1')!.at = later();
  await read.reconcile();
  assert.ok(read.reads.includes(BRIDGE), read.reads.join());
  assert.ok(!read.reads.includes(ACL), 'its audit is not due');
  read.reads.length = 0;
  await read.reconcile();
  assert.ok(!read.reads.includes(BRIDGE), 'kept again');
  // The audit's time is in the future: the bridge is read with the inventory (not kept for an audit that is due), and
  // the network is audited.
  const audited = await box();
  audited.kept.audits.set('example', later());
  audited.networks[0].config['user.note'] = 'now';
  await audited.reconcile();
  assert.ok(audited.reads.includes(ACL), audited.reads.join());
  assert.equal(audited.kept.bridges.get('yeapp1')!.network.config['user.note'], 'now', 'the inventory has the bridge as it is now');
  audited.reads.length = 0;
  await audited.reconcile();
  assert.ok(!audited.reads.includes(ACL) && !audited.reads.includes(BRIDGE), 'both kept again');
});

test('while Incus\'s events are watched, a pass that finds all in place asks the same for 5 running apps and for 100', async () => {
  try {
    for (const count of [5, 100]) {
      keptReads.incusEventsWatched(true, Date.now() - 60_000);
      const f = fixture(count); await f.reconcile(); await f.reconcile(); f.reads.length = 0; f.writes.length = 0;
      assert.equal((await f.reconcile()).unresolved.length, 0);
      assert.deepEqual(f.reads, ['/1.0/networks', '/1.0/instances/youeye-control', '/1.0/instances?recursion=1',
        '/1.0/instances/youeye-caddy/state'], `${count} apps`);
      assert.deepEqual(f.writes, []);
      // Changed from outside: the event says so, and the next pass repairs it.
      f.acl.description = 'external drift';
      keptReads.noteIncusEvent({ action: 'network-acl-updated', source: '/1.0/network-acls/ye-app-example-egress?project=default' });
      await f.reconcile();
      assert.deepEqual(f.writes, ['PUT /1.0/network-acls/ye-app-example-egress']);
      // The stream ended: every running app's bridge and ACL are read on every pass again.
      keptReads.incusEventsWatched(false);
      for (let i = 0; i < 2; i++) {
        f.reads.length = 0;
        await f.reconcile();
        const own = f.reads.filter((url) => /^\/1\.0\/network(s|-acls)\/./.test(url));
        // Caddy's own ACL besides.
        assert.equal(own.length, 2 * count + 1, own.join());
      }
    }
  } finally { keptReads.incusEventsWatched(false); }
});

test('a kept answer that no longer fits is read again, and does not keep the app in the locked path', async () => {
  try {
    keptReads.incusEventsWatched(true, Date.now() - 60_000);
    const f = fixture(2); await f.reconcile(); await f.reconcile();
    // The app moved on (an update) and no event came: the first pass admits a look of its own, the next needs none.
    f.moveOn();
    await f.reconcile();
    const admitted = f.admitted();
    assert.equal((await f.reconcile()).unresolved.length, 0);
    assert.equal(f.admitted(), admitted);
    assert.deepEqual(f.issues, []);
  } finally { keptReads.incusEventsWatched(false); }
});

test('a provider disconnect cannot authorize a cached repair and the next live read recovers', async () => {
  const f = fixture(); await f.reconcile(); f.writes.length = 0;
  f.acl.description = 'drift'; f.disconnect();
  assert.equal((await f.reconcile()).unresolved.length, 0);
  assert.deepEqual(f.writes, ['PUT /1.0/network-acls/ye-app-example-egress']);
});

test('ownership changing during the no-effect audit is rechecked before any repair', async () => {
  const f = fixture(); await f.reconcile(); f.writes.length = 0; f.race();
  assert.equal((await f.reconcile()).unresolved.length, 0);
  assert.equal(f.raced(), true);
  assert.deepEqual(f.writes, []);
});

test('global ownership collisions still fail the full audit before the fast path', async () => {
  const f = fixture(); await f.reconcile(); f.writes.length = 0;
  f.networks[0].config['user.youeye.kind'] = 'foreign';
  assert.ok((await f.reconcile()).unresolved.length > 0);
  assert.deepEqual(f.writes, []);
});

test('a read-only drift detection cannot bypass a reserved mutation lease', async () => {
  const f = fixture(); await f.reconcile(); f.writes.length = 0;
  f.acl.description = 'drift while updater owns the app'; f.deny();
  const result = await f.reconcile();
  assert.deepEqual(f.writes, []);
  assert.equal(f.acl.description, 'drift while updater owns the app');
  assert.equal(result.observedNetworks, undefined);
  // Reported as busy, so the start-up pass looks at it again once the update lets go.
  assert.deepEqual([...(result.skipped ?? [])], ['example']);
  assert.deepEqual([...result.unresolved], []);
});

test('Spine not answering or refusing during a pass never stops an exec: app nor raises an isolation issue', async () => {
  const f = fixture(1, { exec: true });
  const original = { list: spineClient.listAppExec, put: spineClient.putAppExec };
  let puts = 0;
  spineClient.putAppExec = async (registration) => {
    puts++;
    return { ...registration, gateway: '10.76.0.1', address: '10.76.0.1:2375', listening: true };
  };
  const unharmed = (result: { unresolved: string[] }, when: string) => {
    assert.equal(result.unresolved.length, 0, `${when}: ${result.unresolved.join('; ')}`);
    assert.deepEqual(f.issues, [], `${when}: no network isolation issue`);
    assert.deepEqual(f.writes.filter((write) => write.includes('/state')), [], `${when}: no container stopped`);
    assert.equal(f.instances['app-example'].status, 'Running');
    assert.equal(f.instances['app-example-ws'].status, 'Running');
  };
  try {
    // youeye.service restarting (a core update's trial restart, a crash): the socket refuses, for two passes.
    spineClient.listAppExec = async () => { throw new Error('connect ECONNREFUSED /var/run/youeye/youeye.sock'); };
    unharmed(await f.reconcile(), 'first pass, Spine down');
    unharmed(await f.reconcile(), 'second pass, Spine down');
    assert.equal(puts, 0);
    // Spine back without the registration: the audit sees a definite difference and the repair registers it.
    spineClient.listAppExec = async () => ({ apps: [] });
    unharmed(await f.reconcile(), 'Spine back');
    assert.equal(puts, 1);
    // Spine refusing the registration (its gateway port taken) is logged and retried, never an isolation failure.
    spineClient.putAppExec = async () => { throw new Error('Spine: listen on 10.76.0.1:2375: address already in use'); };
    unharmed(await f.reconcile(), 'Spine refusing');
  } finally {
    spineClient.listAppExec = original.list;
    spineClient.putAppExec = original.put;
  }
});

test('the reconciler keeps NAT and the home network rules as the record says, and leaves an old record\'s NAT alone', async () => {
  // Installed before the choices were recorded: NAT stays as it is, the rule list has no home network rules.
  const old = fixture(1, { nat: 'true' });
  assert.equal((await old.reconcile()).unresolved.length, 0);
  assert.equal(old.networks[0].config['ipv4.nat'], 'true');
  assert.ok(!old.acl.egress.some((rule: any) => /home network|internet:/.test(rule.description)));

  // Home network off, internet on: NAT on, the home ranges rejected; the next pass writes nothing.
  const off = fixture(1, { nat: 'false', reach: { lanAccess: false, internet: true } });
  assert.equal((await off.reconcile()).unresolved.length, 0);
  assert.equal(off.networks[0].config['ipv4.nat'], 'true');
  const home = off.acl.egress.filter((rule: any) => rule.description.startsWith('home network'));
  assert.ok(home.length > 0 && home.every((rule: any) => rule.action === 'reject' && rule.state === 'enabled'));
  assert.ok(home.some((rule: any) => ipam.cidrContains(rule.destination, '192.168.1.30/32')));
  assert.ok(!home.some((rule: any) => ['10.76.0.0/27', '192.0.2.0/24', '198.51.100.20/32'].some((kept) => ipam.cidrOverlaps(rule.destination, kept))));
  off.writes.length = 0;
  await off.reconcile();
  assert.deepEqual(off.writes, []);

  // Neither: NAT goes off.
  const none = fixture(1, { nat: 'true', reach: { lanAccess: false, internet: false } });
  assert.equal((await none.reconcile()).unresolved.length, 0);
  assert.equal(none.networks[0].config['ipv4.nat'], 'false');
});

test('an installed app with sidecars gets its short names from its record in one pass, then no writes', async () => {
  const f = fixture(1, { exec: true });
  assert.equal((await f.reconcile()).unresolved.length, 0);
  const dns = f.networks[0].config['raw.dnsmasq'];
  assert.ok(dns.startsWith('server=192.0.2.14\naddress=/id.youeye/10.76.0.1\nlocal=/id.youeye/'), 'the other lines stay first');
  assert.deepEqual(dns.split('\n').filter((line: string) => line.startsWith('cname=')), [
    'cname=main,app-example', 'cname=main.youeye,app-example.youeye', 'cname=ws,app-example-ws', 'cname=ws.youeye,app-example-ws.youeye',
  ]);
  assert.equal(f.writes.filter((write) => write === 'PATCH /1.0/networks/yeapp1').length, 1, 'one DNS write for every line');
  f.writes.length = 0;
  await f.reconcile();
  assert.deepEqual(f.writes.filter((write) => write.includes('/networks/')), []);
});

test('another app\'s bridge that goes away between the list and its read is not there, and nothing fails', async () => {
  const f = fixture(3, { boxNames: [{ name: 'box.example.test', ip: '192.0.2.20' }] });
  await f.reconcile();
  // The removal deleted the bridge and gave its lease back.
  f.removed.add('yeapp2'); f.leases.splice(1, 1);
  const names = [{ name: 'home.example.test', ip: '192.0.2.20' }];
  assert.equal(JSON.stringify(await f.writeBoxNames(names)), JSON.stringify({ changed: ['example', 'example3'], failed: [] }));
});

test('a look between a removal\'s two steps is taken once more; a contradiction that stays is refused', async () => {
  const f = fixture(3, { boxNames: [{ name: 'box.example.test', ip: '192.0.2.20' }] });
  await f.reconcile();
  // The bridge was read just before the removal deleted it, the leases just after it gave the lease back.
  f.leases.splice(1, 1);
  const names = [{ name: 'home.example.test', ip: '192.0.2.20' }];
  const answer = f.writeBoxNames(names);
  setTimeout(() => { f.networks.splice(1, 1); }, 200);
  assert.equal(JSON.stringify(await answer), JSON.stringify({ changed: ['example', 'example3'], failed: [] }));

  f.leases.splice(1, 1);
  await assert.rejects(f.writeBoxNames(names), /yeapp3 has no durable .* lease/);
});

/** A running app, whose doorways lead to the dashboard's container (`youeye-ui`). */
async function runningApp(options: Parameters<typeof fixture>[1] = {}) {
  const f = fixture(1, options);
  f.instances['app-example'].status = 'Running';
  assert.equal((await f.reconcile()).unresolved.length, 0);
  f.writes.length = 0; f.issues.length = 0; f.resolved.length = 0;
  const part = structuredClone(f.instances['youeye-ui']);
  return { ...f, f, part, acl: f.acl, keptRunning(result: any, when: string) {
    assert.deepEqual([...result.unresolved], [], when);
    assert.deepEqual([...result.waiting], ['example'], when);
    assert.deepEqual(f.writes.filter((write) => write.includes('/state')), [], `${when}: nothing stopped`);
    assert.equal(f.instances['app-example'].status, 'Running', when);
  } };
}

test('a YouEye part that is replaced: its apps keep running, everything else of their network is checked, and the doorway follows', async () => {
  const { f, part, acl, keptRunning } = await runningApp();
  delete f.instances['youeye-ui'];
  acl.description = 'drift';
  for (const when of ['first pass', 'second pass']) {
    keptRunning(await f.reconcile(), when);
    assert.deepEqual(f.issues, [], when);
  }
  assert.deepEqual(f.writes, ['PUT /1.0/network-acls/ye-app-example-egress'], 'the outgoing rules were repaired meanwhile');
  assert.ok(f.resolved.includes('market.app-network.example'), 'an issue of an earlier pass closes');
  // Back as a new container without the devices.
  f.instances['youeye-ui'] = { ...part, devices: {} }; f.writes.length = 0;
  const back = await f.reconcile();
  assert.deepEqual([...back.unresolved, ...back.waiting], []);
  assert.deepEqual(f.writes, ['PATCH /1.0/instances/youeye-ui']);
  assert.equal(f.instances['youeye-ui'].devices['app-example-ui-proxy'].type, 'proxy');
  f.writes.length = 0;
  assert.equal((await f.reconcile()).observedNetworks.length, 1);
  assert.deepEqual(f.writes, []);
});

test('the proxy missing, or refusing a change while it stops, stops no app either', async () => {
  const { f, acl, keptRunning } = await runningApp();
  const caddy = structuredClone(f.instances['youeye-caddy']);
  delete f.instances['youeye-caddy'];
  acl.description = 'drift';
  keptRunning(await f.reconcile(), 'missing');
  assert.deepEqual(f.writes, ['PUT /1.0/network-acls/ye-app-example-egress'], 'the outgoing rules were repaired meanwhile');
  f.instances['youeye-caddy'] = { ...caddy, devices: {}, status: 'Running' };
  f.world.operations = [{ id: 'op-1', class: 'task', status_code: 103, resources: { instances: ['/1.0/instances/youeye-caddy'] } }];
  f.world.refuse = (method: string, url: string) => method === 'PATCH' && url.endsWith('/youeye-caddy') ? 'Instance is busy running a "stop" operation' : undefined;
  keptRunning(await f.reconcile(), 'stopping');
  assert.deepEqual(f.issues, []);
  // Both away: both are named in the one result.
  delete f.instances['youeye-caddy']; delete f.instances['youeye-ui'];
  f.world.ahead = 0; await f.reconcile(); f.world.ahead = 6 * 60_000; await f.reconcile();
  assert.deepEqual(f.issues.map((issue: any) => issue.id).sort(), ['market.app-network-part.youeye-caddy', 'market.app-network-part.youeye-ui']);
  // Running, with nothing under way: its refusal is a failure of its own.
  const { f: g } = await runningApp();
  g.instances['youeye-caddy'] = { ...caddy, devices: {}, status: 'Running' };
  g.world.refuse = (method: string, url: string) => method === 'PATCH' && url.endsWith('/youeye-caddy') ? 'refused' : undefined;
  const failed = await g.reconcile();
  assert.match(failed.unresolved.join(), /^app-network:example:/);
  assert.equal(g.issues[0].severity, 'critical');
});

test('a part being created, started or stopped is not ready, by what Incus says of it and not by its message', async () => {
  const cases: Record<string, (f: any) => void> = {
    'not started yet': (f) => { f.instances['youeye-ui'].status = 'Stopped'; f.world.refuse = (method: string, url: string) => method === 'PATCH' && url.endsWith('/youeye-ui') ? 'any words' : undefined; },
    'a stop under way': (f) => {
      f.world.operations = [{ id: 'op-1', class: 'task', status_code: 103, resources: { instances: ['/1.0/instances/youeye-ui'] } }];
      f.world.refuse = (method: string, url: string) => method === 'PATCH' && url.endsWith('/youeye-ui') ? 'Instance is busy running a "stop" operation' : undefined;
    },
  };
  for (const [when, arrange] of Object.entries(cases)) {
    const { f, keptRunning } = await runningApp();
    f.instances['youeye-ui'].status = 'Running';
    f.instances['youeye-ui'].devices = {};
    arrange(f);
    keptRunning(await f.reconcile(), when);
    assert.deepEqual(f.issues, [], when);
  }
  // Running, with nothing under way: a refusal is a failure of its own, whatever its words say.
  const { f } = await runningApp();
  f.instances['youeye-ui'] = { status: 'Running', devices: {} };
  f.world.operations = [{ id: 'op-2', class: 'websocket', status_code: 103, resources: { instances: ['/1.0/instances/youeye-ui'] } }];
  f.world.refuse = (method, url) => method === 'PATCH' && url.endsWith('/youeye-ui') ? 'Instance is busy running a "start" operation' : undefined;
  const failed = await f.reconcile();
  assert.deepEqual([...failed.waiting], []);
  assert.match(failed.unresolved.join(), /^app-network:example:/);
  assert.equal(f.issues[0].severity, 'critical');
});

test('a part that became ready between the refusal and the look at it is tried once more in the same pass', async () => {
  const { f } = await runningApp();
  f.instances['youeye-ui'] = { status: 'Running', devices: {} };
  let refusals = 1;
  f.world.refuse = (method, url) => method === 'PATCH' && url.endsWith('/youeye-ui') && refusals-- > 0 ? 'Instance is busy running a "start" operation' : undefined;
  const result = await f.reconcile();
  assert.deepEqual([...result.unresolved, ...result.waiting], []);
  assert.equal(f.instances['youeye-ui'].devices['app-example-ui-proxy'].type, 'proxy');
});

test('a part missing for more than 5 minutes: one warning that names it, closed by itself', async () => {
  const { f, part, keptRunning } = await runningApp();
  delete f.instances['youeye-ui'];
  await f.reconcile();
  f.world.ahead = 4 * 60_000; await f.reconcile();
  assert.deepEqual(f.issues, []);
  f.world.ahead = 6 * 60_000; keptRunning(await f.reconcile(), '6 minutes');
  assert.equal(f.issues.length, 1);
  assert.equal(f.issues[0].severity, 'warning');
  assert.equal(f.issues[0].id, 'market.app-network-part.youeye-ui');
  assert.match(f.issues[0].title, /the YouEye dashboard/);
  assert.match(f.issues[0].body, /example/);
  assert.ok(!f.resolved.includes('market.app-network-part.youeye-ui'));
  f.instances['youeye-ui'] = part;
  await f.reconcile();
  assert.ok(f.resolved.includes('market.app-network-part.youeye-ui'));
  // Away again later: the five minutes start anew.
  f.issues.length = 0; delete f.instances['youeye-ui']; f.world.ahead = 20 * 60_000;
  await f.reconcile();
  assert.deepEqual(f.issues, []);
});

test('two parts missing: each warning names only the apps that wait for that part', async () => {
  const f = fixture(2, { sharedDatabase: 'example2' });
  f.instances['youeye-postgres'] = { devices: {} };
  for (const app of ['app-example', 'app-example2']) f.instances[app].status = 'Running';
  assert.deepEqual([...(await f.reconcile()).unresolved], []);
  delete f.instances['youeye-ui']; delete f.instances['youeye-postgres']; f.issues.length = 0;
  await f.reconcile();
  f.world.ahead = 6 * 60_000;
  assert.deepEqual([...(await f.reconcile()).waiting].sort(), ['example', 'example2']);
  const waits = Object.fromEntries(f.issues.map((issue: any) => [issue.id.split('.').pop(), /can't reach it: (.*?)\. /.exec(issue.body)?.[1].split(', ').sort()]));
  assert.deepEqual(waits, { 'youeye-ui': ['example', 'example2'], 'youeye-postgres': ['example2'] });
});

test('an app whose own isolation fails in the pass that misses a part is stopped, with its critical issue', async () => {
  const { f, acl } = await runningApp();
  delete f.instances['youeye-ui'];
  acl.description = 'drift';
  f.world.refuse = (method, url) => method === 'PUT' && url.endsWith('/ye-app-example-egress') ? 'the rules could not be written' : undefined;
  const result = await f.reconcile();
  assert.deepEqual([...result.waiting], []);
  assert.match(result.unresolved.join(), /^app-network:example:/);
  assert.equal(f.instances['app-example'].status, 'Stopped');
  assert.equal(f.issues.length, 1);
  assert.equal(f.issues[0].severity, 'critical');
  assert.equal(f.issues[0].id, 'market.app-network.example');
});

test('an app a cut restore had begun to replace: the issue says to restore it again, and offers no repair', async () => {
  const { f, acl } = await runningApp({ restoreCut: true });
  acl.description = 'drift';
  f.world.refuse = (method, url) => method === 'PUT' && url.endsWith('/ye-app-example-egress') ? 'the rules could not be written' : undefined;
  const result = await f.reconcile();
  assert.match(result.unresolved.join(), /^app-network:example:/);
  assert.equal(f.issues.length, 1);
  assert.deepEqual([f.issues[0].id, f.issues[0].severity, f.issues[0].fixable, f.issues[0].title],
    ['market.app-network.example', 'critical', false, 'The restore of example was cut off']);
  assert.match(f.issues[0].body, /Restore it again in Settings → Backup/);
});

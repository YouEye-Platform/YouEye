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
import * as appExec from '../src/lib/market/app-exec';
import { spineClient } from '../src/lib/spine/client';
import { withRealOperations } from './fixtures/update-provider-harness';
const require = createRequire(import.meta.url);

function fixture(count = 1, options: { stopped?: boolean; exec?: boolean; reach?: { lanAccess?: boolean; internet?: boolean }; nat?: string } = {}) {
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
  const issues: any[] = [];
  const acls: Record<string, any> = {}; const reads: string[] = []; let failNextAclRead = false; let advanceAtAudit = false; let networkReads = 0; let raced = false;
  const writes: string[] = []; let inventories = 0; let admitted = 0; let locked = false; let deny = false; let advance = false;
  const ips: Record<string, string> = { 'youeye-ui': '192.0.2.11', 'youeye-postgres': '192.0.2.12', 'youeye-control': '192.0.2.13', 'youeye-pihole': '192.0.2.14', 'youeye-caddy': '192.0.2.15', 'youeye-pointer': '192.0.2.16' };
  const ok = (metadata: any) => ({ type: 'sync', status_code: 200, metadata: structuredClone(metadata) });
  class AdmissionError extends Error {}
  const mocks: Record<string, any> = {
    './server': { incusRequest: async (method: string, url: string, body?: any) => {
      if (method !== 'GET') { assert.ok(locked, 'every effect stays under app admission and lock'); writes.push(`${method} ${url}`); }
      if (method === 'GET') reads.push(url);
      if (url === '/1.0/networks') { inventories++; return ok(networks.map(n => `/1.0/networks/${n.name}`)); }
      const net = networks.find(n => url === `/1.0/networks/${n.name}`);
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
      if (instances[name]) { if (method === 'PATCH') instances[name].devices = structuredClone(body.devices); return ok(instances[name]); }
      throw Error(`Unexpected request ${method} ${url}`);
    } },
    './config-equality': equality,
    './app-network-caddy-nic': caddy,
    // Closed: the gate's own spec is boot-start-order.spec.ts.
    './nic-ipv6': { ...nicIpv6, nicIpv6Gate: async () => ({ allowed: false, noIpv6Networks: new Set<string>() }) },
    './connection-nic': connectionNic,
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
    '@/lib/health/issues': { resolveIssue: async () => {}, observeIssue: async (issue: any) => { issues.push(issue); } },
    '../market/app-exec': appExec,
    '../market/install-tracker': { getAllActiveInstalls: () => [], isInterruptedInstallCleanupPending: () => false },
    // The background route check after a network gains its route line logs its failure with it.
    '@/lib/identity/location': { CONTROL_CONTAINER: 'youeye-control', IDENTITY_CONTAINER: 'youeye-id', IDENTITY_PORT: 3001, identityContainer: async () => 'youeye-control' },
    '@/lib/market/install-tracker': { describeErrorChainForLog: String },
    '../market/app-prober': { shouldSuppressAppRecovery: () => !!options.stopped },
    '../market/metadata': { readInstallMetadata: async (appId: string) => (options.exec
      ? { appId, installationId: 'inst-example', lifecycleState: 'installed', containers: [{ name: 'main', containerName: `app-${appId}`, type: 'oci', primary: true }, { name: 'ws', containerName: `app-${appId}-ws`, type: 'oci' }], execSidecars: ['ws'], databaseMode: 'none', hasSSO: false }
      : { appId, lifecycleState: 'installed', containers: [{ name: 'main', containerName: `app-${appId}`, type: 'oci' }], databaseMode: 'none', hasSSO: false, ...options.reach }) },
  };
  const exports: Record<string, any> = {};
  vm.runInNewContext(ts.transpileModule(readFileSync('src/lib/incus/app-network.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText, {
    exports, structuredClone, process: { env: { HOST_IP: '198.51.100.20' } }, console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout,
    require: withRealOperations((name: string) => { if (name in mocks) return mocks[name]; if (['crypto', 'path', 'node:async_hooks'].includes(name)) return require(name); return {}; }),
  });
  return { reconcile: exports.reconcileAppNetworks, issues, instances, writes, reads, networks, get acl() { return acls['ye-app-example-egress']; }, disconnect() { failNextAclRead = true; }, race() { advanceAtAudit = true; networkReads = 0; acls['ye-app-example-egress'].description = 'racing drift'; }, raced: () => raced, inventories: () => inventories, admitted: () => admitted, deny() { deny = true; }, advance() { advance = true; } };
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
  assert.equal(f.reads.filter(p => p === '/1.0/instances/youeye-ui').length, 1);
  assert.equal(f.reads.filter(p => p === '/1.0/instances/youeye-caddy').length, 1);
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

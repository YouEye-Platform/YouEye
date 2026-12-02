import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { connectionPort } from '../src/lib/market/connection-port';
import * as caddy from '../src/lib/incus/app-network-caddy-nic';
import * as connectionNic from '../src/lib/incus/connection-nic';
import { connectionInterface } from '../src/lib/incus/connection-nic';
import * as ipam from '../src/lib/incus/app-network-ipam';
const require = createRequire(import.meta.url);

// Load app-network.ts with a fake Incus: instances, ACLs and leases in memory.
function fixture(options: { sourceExists: boolean; targetAddress?: string; targetNetwork?: string; consumers?: string[]; stopped?: string[]; execExit?: number }) {
  const acls: Record<string, any> = {};
  // Instances Incus reports stopped (all others run); an exec in one fails as Incus's does.
  const stopped = new Set(options.stopped ?? []);
  const instances: Record<string, any> = {
    'app-prowlarr': { devices: { eth0: { type: 'nic', network: 'yeapp1', name: 'eth0' } } },
    'youeye-control': { devices: { 'youeye-host-ipv4-routes': { type: 'disk', source: '/proc/net/route', path: '/host/proc/net/route', readonly: 'true' } } },
    ...(options.sourceExists ? { 'app-sonarr': { devices: { eth0: { type: 'nic', network: 'yeapp3', name: 'eth0' } } } } : {}),
    ...Object.fromEntries((options.consumers ?? []).map((name, i) => [name, { devices: { eth0: { type: 'nic', network: `yeapp${4 + i}`, name: 'eth0' } } }])),
  };
  const writes: string[] = [];
  const execs: string[] = [];
  const stopDuringExec = new Set<string>();
  // Host-side addresses (NIC lease by MAC), as `hostSideNICAddress` reads them; the target's may change.
  const target = { address: options.targetAddress ?? '10.76.0.5', network: options.targetNetwork ?? 'yeapp1' };
  const addressLookups: Array<{ name: string; iface: string; allowStopped?: boolean }> = [];
  const ok = (metadata: any) => ({ type: 'sync', status_code: 200, metadata: structuredClone(metadata) });
  const lease = { appId: 'prowlarr', bridgeId: 1, bridgeName: 'yeapp1', cidr: '10.76.0.0/27', gateway: '10.76.0.1', state: 'active', operationId: 'op' };
  const network = { name: 'yeapp1', type: 'bridge', managed: true, used_by: ['/1.0/instances/app-prowlarr'], config: { 'ipv4.address': '10.76.0.1/27', 'raw.dnsmasq': 'server=192.0.2.14\naddress=/id.youeye/10.76.0.1\nlocal=/id.youeye/', 'user.youeye.kind': 'app-network', 'user.youeye.app_id': 'prowlarr', 'user.youeye.cidr': lease.cidr, 'user.youeye.operation_id': lease.operationId } };
  const mocks: Record<string, any> = {
    './server': {
      incusRequest: async (method: string, url: string, body?: any) => {
        if (method !== 'GET') writes.push(`${method} ${url}`);
        if (url === '/1.0/networks' || url.startsWith('/1.0/networks?')) return ok(url.includes('recursion') ? [network] : ['/1.0/networks/yeapp1']);
        if (url.startsWith('/1.0/networks/')) {
          if (method === 'PATCH') network.config = { ...network.config, ...body.config };
          return ok(network);
        }
        if (url === '/1.0/network-acls' && method === 'POST') {
          // Incus refuses a rule without an explicit state.
          if ([...(body.egress ?? []), ...(body.ingress ?? [])].some((rule: any) => !['enabled', 'disabled', 'logged'].includes(rule.state))) {
            return { type: 'error', error_code: 400, error: 'Invalid egress rule 0: State must be one of: enabled, disabled, logged' };
          }
          acls[body.name] = structuredClone(body); return ok({});
        }
        if (url.startsWith('/1.0/network-acls/')) {
          const name = url.split('/').pop()!;
          if (method === 'DELETE') { delete acls[name]; return ok({}); }
          if (method === 'PUT') acls[name] = structuredClone(body);
          return acls[name] ? ok(acls[name]) : { type: 'error', error_code: 404 };
        }
        if (url === '/1.0/instances?recursion=1') {
          return ok(Object.keys(instances).map((name) => ({ name, status: stopped.has(name) ? 'Stopped' : 'Running' })));
        }
        const name = decodeURIComponent(url.split('/')[3]);
        if (url.endsWith('/state')) return instances[name] ? ok({ status: stopped.has(name) ? 'Stopped' : 'Running' }) : { type: 'error', error_code: 404, error: 'Instance not found' };
        if (instances[name]) {
          if (method === 'PATCH' || method === 'PUT') instances[name].devices = structuredClone(body.devices);
          return ok({ ...instances[name], expanded_devices: instances[name].devices });
        }
        return { type: 'error', error_code: 404, error: 'Instance not found' };
      },
      execShell: async (container: string, script: string) => {
        if (stopped.has(container)) throw new Error(`Incus exec request failed for ${container}: Instance is not running`);
        execs.push(`${container}: ${script}`);
        // A consumer that stops while its NIC is brought up (`stopDuringExec`).
        if (stopDuringExec.has(container)) { stopped.add(container); throw new Error(`Incus exec request failed for ${container}: Instance is not running`); }
        return { exitCode: options.execExit ?? 0, stdout: '', stderr: '' };
      },
    },
    './app-network-caddy-nic': caddy,
    './connection-nic': connectionNic,
    '@/lib/market/install-tracker': { describeErrorChainForLog: (error: unknown) => String(error) },
    './container-ip': {
      getContainerIP: async () => null,
      hostSideNICAddress: async (name: string, iface: string, opts: { allowStopped?: boolean } = {}) => {
        addressLookups.push({ name, iface, ...opts });
        return name === 'app-prowlarr' ? { ...target } : null;
      },
    },
    'fs/promises': { readFile: async (p: string) => p.endsWith('route') ? 'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n' : '{}' },
    'yaml': { parse: JSON.parse },
    './app-network-ipam': {
      ...ipam,
      getAppNetworkLease: async (appId: string) => (appId === 'prowlarr' ? lease : null),
      readIpamState: async () => ({ leases: [lease] }),
      parseCIDR: () => ({ prefix: 27 }),
      cidrUsableAddresses: () => 30,
    },
  };
  // The default-route guard: called right after the NIC is brought up.
  const repairs: string[][] = [];
  mocks['./default-route-watch'] = {
    defaultRouteGuard: async () => ({ repairNow: async (name: string, reason: string) => { repairs.push([name, reason]); return 'unchanged'; } }),
  };
  // Two loads of the module in one process (Next.js bundles it more than once) share one global object, as here.
  const context = vm.createContext({
    structuredClone, process: { env: {} }, console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout,
  });
  const source = ts.transpileModule(readFileSync('src/lib/incus/app-network.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
  const load = () => {
    const loaded: Record<string, any> = {};
    vm.runInContext(`(function (exports, require) {\n${source}\n})`, context)(loaded, (name: string) => {
      if (name in mocks) return mocks[name]; if (['crypto', 'path', 'node:async_hooks'].includes(name)) return require(name); return {};
    });
    return loaded;
  };
  const exports = load();
  return { exports, load, acls, instances, writes, execs, target, addressLookups, repairs, network, stopped, stopDuringExec,
    incusRequest: mocks['./server'].incusRequest as (method: string, url: string, body?: any) => Promise<any> };
}

test('revoking a connection whose source container is already deleted still removes its ACL', async () => {
  const f = fixture({ sourceExists: false });
  f.acls['ye-grant-app-sonarr-to-prowlarr'] = { name: 'ye-grant-app-sonarr-to-prowlarr', egress: [] };
  await f.exports.revokeBridgeAccess('app-sonarr', 'prowlarr');
  assert.equal(f.acls['ye-grant-app-sonarr-to-prowlarr'], undefined);
  assert.deepEqual(f.writes, ['DELETE /1.0/network-acls/ye-grant-app-sonarr-to-prowlarr']);
});

test('revoking a connection on a running source removes its NIC, then the ACL', async () => {
  const f = fixture({ sourceExists: true });
  f.instances['app-sonarr'].devices['net-prowlarr'] = { type: 'nic', network: 'yeapp1', name: 'eth-prowlarr' };
  f.acls['ye-grant-app-sonarr-to-prowlarr'] = { name: 'ye-grant-app-sonarr-to-prowlarr', egress: [] };
  await f.exports.revokeBridgeAccess('app-sonarr', 'prowlarr');
  assert.equal(f.instances['app-sonarr'].devices['net-prowlarr'], undefined);
  assert.equal(f.instances['app-sonarr'].devices.eth0.network, 'yeapp3');
  assert.equal(f.acls['ye-grant-app-sonarr-to-prowlarr'], undefined);
});

test('granting a connection allows only the target\'s main container, both ways, and brings the NIC up without systemd tools', async () => {
  const f = fixture({ sourceExists: true });
  await f.exports.grantBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr');
  assert.deepEqual(f.repairs, [['app-sonarr', 'connection activated']], 'default route checked after the NIC came up');
  const acl = f.acls['ye-grant-app-sonarr-to-prowlarr'];
  assert.ok(acl, 'integration ACL created');
  assert.deepEqual(acl.egress.map((rule: any) => [rule.action, rule.state, rule.destination]), [['allow', 'enabled', '10.76.0.5/32']]);
  // The target calls the consumer back on this NIC (Prowlarr → Sonarr); nobody else on its network may.
  assert.deepEqual(acl.ingress.map((rule: any) => [rule.action, rule.state, rule.source]), [['allow', 'enabled', '10.76.0.5/32']]);
  const nic = f.instances['app-sonarr'].devices['net-prowlarr'];
  const ifName = connectionNic.connectionInterface('prowlarr');
  assert.equal(nic.name, ifName);
  assert.equal(nic['security.acls'], 'ye-grant-app-sonarr-to-prowlarr');
  assert.equal(nic['security.acls.default.egress.action'], 'reject');
  assert.equal(nic['security.acls.default.ingress.action'], 'reject');
  // The NIC is only brought up: no per-link DNS for the peer network, whatever resolver the consumer runs.
  assert.equal(f.execs.length, 1);
  const [activation] = f.execs;
  assert.match(activation, /udhcpc -i "\$IF" -s "\$HOOK"/);
  assert.ok(activation.includes(`else ip link set ${ifName} up && dhclient ${ifName}; fi`));
  assert.doesNotMatch(activation, /resolvectl/);
});

test('two copies of the module share one raw.dnsmasq queue per bridge: two grants at once keep both rules', async () => {
  const f = fixture({ sourceExists: true, consumers: ['app-radarr'] });
  const other = f.load();
  await Promise.all([
    f.exports.grantBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr'),
    other.grantBridgeAccess('app-radarr', 'prowlarr', 'app-prowlarr'),
  ]);
  const dns = f.network.config['raw.dnsmasq'];
  assert.match(dns, /dhcp-name-match=set:ye-connection,app-sonarr/);
  assert.match(dns, /dhcp-name-match=set:ye-connection,app-radarr/);
});

test('a connection is refused unless the target\'s host-side address is a host on its own network', async () => {
  for (const [address, network, refusal] of [
    ['10.76.0.1', 'yeapp1', /gateway/],
    ['10.0.3.10', 'yeapp1', /outside the app network/],
    ['10.76.0.5', 'yeapp9', /not on prowlarr's network/],
  ] as const) {
    const f = fixture({ sourceExists: true, targetAddress: address, targetNetwork: network });
    await assert.rejects(f.exports.grantBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr'), refusal);
    assert.equal(f.instances['app-sonarr'].devices['net-prowlarr'], undefined);
  }
});

test('a connection to a stopped target uses its reserved address', async () => {
  const f = fixture({ sourceExists: true });
  await f.exports.grantBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr');
  assert.deepEqual(f.addressLookups, [{ name: 'app-prowlarr', iface: 'eth0', allowStopped: true }]);
});

test('a refresh points an existing connection at the target\'s new address, and never creates one', async () => {
  const f = fixture({ sourceExists: true });
  assert.equal((await f.exports.refreshBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr')).aclChanged, false);
  assert.equal(f.acls['ye-grant-app-sonarr-to-prowlarr'], undefined, 'no connection, no ACL');
  await f.exports.grantBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr');
  const writes = f.writes.length;
  assert.equal((await f.exports.refreshBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr')).aclChanged, false);
  assert.equal(f.writes.length, writes, 'an unchanged address writes nothing');
  f.target.address = '10.76.0.9';
  assert.equal((await f.exports.refreshBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr')).aclChanged, true);
  const acl = f.acls['ye-grant-app-sonarr-to-prowlarr'];
  assert.deepEqual(acl.egress.map((rule: any) => rule.destination), ['10.76.0.9/32']);
  assert.deepEqual(acl.ingress.map((rule: any) => rule.source), ['10.76.0.9/32']);
  f.target.address = '10.76.0.1';
  assert.equal((await f.exports.refreshBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr')).aclChanged, false, 'an unchecked address is never granted');
  assert.deepEqual(f.acls['ye-grant-app-sonarr-to-prowlarr'].egress.map((rule: any) => rule.destination), ['10.76.0.9/32']);
});

test('connection interface names are distinct for ids sharing their first 11 characters, and fit Linux', () => {
  const a = connectionInterface('paperless-ngx');
  const b = connectionInterface('paperless-ng-ai');
  assert.notEqual(a, b);
  for (const name of [a, b]) assert.match(name, /^eth-[0-9a-f]{11}$/);
  assert.equal(connectionInterface('paperless-ngx'), a);
});

// Incus writes an OCI container's DNS servers from all its leases in random order, so the target's network
// must hand none to a consumer (or to Caddy).
const BASE_DNS = 'server=192.0.2.14\naddress=/id.youeye/10.76.0.1\nlocal=/id.youeye/';
const SONARR_RULE = 'dhcp-name-match=set:ye-connection,app-sonarr';
const NO_DNS = 'dhcp-option=tag:ye-connection,6';

test('an app network withholds its DNS server from named clients and keeps every other line', () => {
  const { connectionDnsConfig } = connectionNic;
  const withSonarr = connectionDnsConfig(BASE_DNS, { add: ['app-sonarr'] });
  assert.equal(withSonarr, `${BASE_DNS}\n${SONARR_RULE}\n${NO_DNS}`);
  assert.equal(connectionDnsConfig(withSonarr!, { add: ['app-sonarr'] }), null, 'idempotent');
  assert.equal(connectionDnsConfig(`${withSonarr}\n`, { add: ['app-sonarr'] }), null, 'a trailing newline is no change');
  const both = connectionDnsConfig(withSonarr!, { add: ['youeye-caddy'] });
  assert.equal(both, `${BASE_DNS}\n${SONARR_RULE}\n${NO_DNS}\ndhcp-name-match=set:ye-connection,youeye-caddy`);
  // Removing a client keeps the option line (a tag nobody has changes nothing) and the others' rules.
  assert.equal(connectionDnsConfig(both!, { remove: ['app-sonarr'] }), `${BASE_DNS}\n${NO_DNS}\ndhcp-name-match=set:ye-connection,youeye-caddy`);
  assert.equal(connectionDnsConfig(BASE_DNS, { remove: ['app-sonarr'] }), null);
  // Never a second dnsmasq line through a name, never a bridge without its forwarding policy.
  assert.throws(() => connectionDnsConfig(BASE_DNS, { add: ['app-x\nserver=8.8.8.8'] }), /Invalid container name/);
  assert.throws(() => connectionDnsConfig(BASE_DNS, { add: ['App-X'] }), /Invalid container name/);
  assert.throws(() => connectionDnsConfig('address=/id.youeye/10.76.0.1', { add: ['app-sonarr'] }), /no DNS forwarding/);
  assert.throws(() => connectionDnsConfig(undefined, { add: ['app-sonarr'] }), /no DNS forwarding/);
});

test('a grant withholds the target network\'s DNS server from the consumer before its NIC exists; a revoke hands it back', async () => {
  const f = fixture({ sourceExists: true });
  await f.exports.grantBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr');
  assert.equal(f.network.config['raw.dnsmasq'], `${BASE_DNS}\n${SONARR_RULE}\n${NO_DNS}`);
  const dnsWrite = f.writes.indexOf('PATCH /1.0/networks/yeapp1');
  const nicWrite = f.writes.indexOf('PATCH /1.0/instances/app-sonarr');
  assert.ok(dnsWrite >= 0 && dnsWrite < nicWrite, `DNS rule before the NIC: ${f.writes.join(', ')}`);
  // Granting again (a re-activation) writes the bridge no more.
  const writes = f.writes.filter((write) => write.startsWith('PATCH /1.0/networks/')).length;
  await f.exports.grantBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr');
  assert.equal(f.writes.filter((write) => write.startsWith('PATCH /1.0/networks/')).length, writes);
  await f.exports.revokeBridgeAccess('app-sonarr', 'prowlarr');
  assert.equal(f.network.config['raw.dnsmasq'], `${BASE_DNS}\n${NO_DNS}`);
});

test('a refresh gives a connection made before 0.6.21 its DNS rule, and a revoke whose bridge write fails still succeeds', async () => {
  const f = fixture({ sourceExists: true });
  await f.exports.grantBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr');
  f.network.config['raw.dnsmasq'] = BASE_DNS; // as an older Control Panel left it
  // The consumer started without the rule: it gets its one restart.
  assert.deepEqual({ ...await f.exports.refreshBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr') },
    { aclChanged: false, dnsRuleAdded: true }, 'the ACL is unchanged');
  assert.equal(f.network.config['raw.dnsmasq'], `${BASE_DNS}\n${SONARR_RULE}\n${NO_DNS}`);
  // The rule is there now: later passes ask for no restart.
  assert.deepEqual({ ...await f.exports.refreshBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr') },
    { aclChanged: false, dnsRuleAdded: false });
  // No connection NIC: a refresh never adds a rule.
  const g = fixture({ sourceExists: true });
  await g.exports.refreshBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr');
  assert.equal(g.network.config['raw.dnsmasq'], BASE_DNS);
  // A rule left behind is harmless (it withholds DNS only from a container that isn't the network's own).
  f.network.config['user.youeye.app_id'] = 'someone-else';
  await f.exports.revokeBridgeAccess('app-sonarr', 'prowlarr');
  assert.equal(f.instances['app-sonarr'].devices['net-prowlarr'], undefined);
  assert.equal(f.acls['ye-grant-app-sonarr-to-prowlarr'], undefined);
  assert.ok(f.network.config['raw.dnsmasq'].includes(SONARR_RULE), 'the refused bridge write left the rule');
});

// ─── Batch 6 gate: a connection whose consumer is stopped (a restore, `youeye app connect`) ───

test('a grant on a stopped consumer makes the NIC, its ACL and its DNS rule, and runs nothing in it: Incus brings the NIC up at start', async () => {
  const f = fixture({ sourceExists: true, stopped: ['app-sonarr'] });
  await f.exports.grantBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr');
  const nic = f.instances['app-sonarr'].devices['net-prowlarr'];
  assert.equal(nic?.name, connectionInterface('prowlarr'));
  assert.equal(nic['security.acls'], 'ye-grant-app-sonarr-to-prowlarr');
  assert.deepEqual(f.acls['ye-grant-app-sonarr-to-prowlarr'].egress.map((rule: any) => rule.destination), ['10.76.0.5/32']);
  assert.equal(f.network.config['raw.dnsmasq'], `${BASE_DNS}\n${SONARR_RULE}\n${NO_DNS}`);
  assert.deepEqual(f.execs, [], 'no exec in a stopped container');
  assert.deepEqual(f.repairs, [], 'its start repairs the default route (default-route-watch)');
});

test('a consumer that stops while its NIC is brought up keeps the NIC; a running one whose activation fails loses it', async () => {
  const f = fixture({ sourceExists: true });
  f.stopDuringExec.add('app-sonarr');
  await f.exports.grantBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr');
  assert.ok(f.instances['app-sonarr'].devices['net-prowlarr'], 'kept for its next start');
  assert.ok(f.acls['ye-grant-app-sonarr-to-prowlarr']);
  // Running, and the DHCP client fails: revoked, and the grant fails as before.
  const g = fixture({ sourceExists: true, execExit: 1 });
  await assert.rejects(g.exports.grantBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr'), /Failed to activate scoped integration NIC net-prowlarr/);
  assert.equal(g.instances['app-sonarr'].devices['net-prowlarr'], undefined);
  assert.equal(g.acls['ye-grant-app-sonarr-to-prowlarr'], undefined);
});

/**
 * The real `manager.ts` over the real `app-network.ts` (the fixture's fake Incus): `connectApps` sonarr → prowlarr as a
 * restore or `youeye app connect` runs it. The wire runner fails while sonarr is stopped, as the real one does (the
 * connect file needs both apps' addresses).
 */
function managerOver(f: ReturnType<typeof fixture>) {
  let bridges: any[] = [];
  const wired: string[] = [];
  const installed: Record<string, any> = {
    sonarr: { appId: 'sonarr', subdomain: 'sonarr', domain: 'home.test', containers: [{ containerName: 'app-sonarr', port: 8989 }] },
    prowlarr: { appId: 'prowlarr', subdomain: 'prowlarr', domain: 'home.test', containers: [{ containerName: 'app-prowlarr', port: 9696 }] },
  };
  const passthrough = async (_key: string, work: () => Promise<unknown>) => work();
  const mocks: Record<string, unknown> = {
    './store': {
      loadBridges: async () => structuredClone(bridges),
      getBridgesForApp: async (appId: string) => structuredClone(bridges.filter((b) => b.from === appId || b.to === appId)),
      getBridge: async (id: string) => structuredClone(bridges.find((b) => b.id === id) ?? null),
      addBridge: async (bridge: any) => { bridges.push(structuredClone(bridge)); },
      updateBridge: async (id: string, updates: any) => {
        bridges = bridges.map((b) => b.id === id ? { ...b, ...updates } : b);
        return structuredClone(bridges.find((b) => b.id === id) ?? null);
      },
    },
    './internet-store': { listInternetGrants: async () => [] },
    '../market/metadata': { readInstallMetadata: async (appId: string) => installed[appId] ?? null, listInstalledApps: async () => Object.values(installed) },
    '../market/frozen-manifest': { readInstalledAppManifest: async () => { throw new Error('no manifest in this fixture'); } },
    '../market/connection-port': { connectionPort },
    '../incus/container-ip': { getContainerIP: async () => '10.10.0.2' },
    '../incus/server': { incusRequest: f.incusRequest, incusDownloadFile: async () => Buffer.from(''), incusUploadFile: async () => undefined },
    '../incus/app-network': { ...f.exports, withAppNetworkOperationLock: async (_lock: string, _op: string, work: () => Promise<unknown>) => work() },
    '../market/update-admission': { isAppHeld: () => false, withAppLifecycle: passthrough },
    '../../../../shared/managed-proxy': { managedProxyTransport: () => ({}) },
    '../market/install-tracker': { describeErrorChainForLog: (error: any) => String(error?.message ?? error) },
    '../market/wire-runner': {
      runConnectionWiring: async (from: string, to: string) => {
        wired.push(`wire ${from} -> ${to}`);
        return f.stopped.has('app-sonarr') ? { ran: false, error: 'Could not wire sonarr → prowlarr' } : { ran: true };
      },
    },
    'fs/promises': { readFile: async () => 'fixture-token' },
    './connection-projection': { sameConnectionProjection: () => false },
    './dns-repair': { scheduleAppDnsRepair: () => undefined },
  };
  const exports: Record<string, any> = {};
  const source = ts.transpileModule(readFileSync('src/lib/bridges/manager.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
  vm.runInNewContext(source, {
    exports, process: { env: {} }, setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, Buffer, structuredClone,
    require: (name: string) => mocks[name] ?? (['crypto', 'path', 'node:crypto'].includes(name) ? require(name) : {}),
    fetch: async () => ({ ok: true }), console: { log() {}, warn() {}, error() {} },
  });
  return { api: exports, wired, bridges: () => bridges };
}

test('connecting while the consumer is stopped approves the connection, waits for its start, and the start wires it', async () => {
  const f = fixture({ sourceExists: true, stopped: ['app-sonarr'] });
  const m = managerOver(f);
  const result = await m.api.connectApps('sonarr', 'prowlarr', 'restore');
  assert.equal(result.activated, false);
  assert.equal(result.waitingFor, 'sonarr', 'the restore says it is set up when sonarr starts');
  const [stored] = m.bridges();
  assert.equal(stored.active, true);
  assert.equal(stored.accessMode, 'network');
  assert.equal(stored.rewirePending, true);
  assert.equal(stored.wiringDeferred, true);
  assert.ok(f.instances['app-sonarr'].devices['net-prowlarr'], 'the NIC is in its config');
  assert.ok(f.acls['ye-grant-app-sonarr-to-prowlarr'], 'and its ACL');
  assert.deepEqual(f.execs, []);
  // A pass while it is stopped runs nothing.
  await m.api.rewirePendingConnections('sonarr');
  assert.deepEqual(m.wired, ['wire sonarr -> prowlarr']);
  // sonarr starts: its marked connection is wired, whole, and the marks go.
  f.stopped.delete('app-sonarr');
  await m.api.rewirePendingConnections('sonarr');
  for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(m.wired, ['wire sonarr -> prowlarr', 'wire sonarr -> prowlarr']);
  const [after] = m.bridges();
  assert.equal(after.active, true);
  assert.equal(after.rewirePending, undefined);
  assert.equal(after.wiringDeferred, undefined);
  assert.ok(f.instances['app-sonarr'].devices['net-prowlarr'], 'the NIC stays');
});

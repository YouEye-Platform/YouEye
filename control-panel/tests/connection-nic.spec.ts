import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { connectionPort } from '../src/lib/market/connection-port';
import * as caddy from '../src/lib/incus/app-network-caddy-nic';
import * as connectionNic from '../src/lib/incus/connection-nic';
import * as nicIpv6 from '../src/lib/incus/nic-ipv6';
import * as keptReads from '../src/lib/incus/kept-reads';
import * as configEquality from '../src/lib/incus/config-equality';
import { connectionInterface } from '../src/lib/incus/connection-nic';
import * as ipam from '../src/lib/incus/app-network-ipam';
import * as targetStopped from '../src/lib/bridges/target-stopped';
import { loadSource, withRealOperations } from './fixtures/update-provider-harness';
const require = createRequire(import.meta.url);

// Load app-network.ts with a fake Incus: instances, ACLs and leases in memory.
function fixture(options: {
  sourceExists: boolean; targetAddress?: string; targetNetwork?: string; consumers?: string[]; stopped?: string[];
  /** The exit of every exec (or of each exec in turn, the last one repeating). */
  execExit?: number | number[];
  /** Consumers that are native (systemd) apps; every other consumer is an OCI container. */
  native?: string[];
  ipv6Gate?: nicIpv6.NicIpv6Gate;
  /** Called after each exec with its exit (what the script did inside, e.g. `nicUp`). */
  onExec?: (container: string, script: string, exitCode: number) => void;
  /** What the guard's `checkRoute` answers (default `unchanged`). */
  routeCheck?: string;
}) {
  const acls: Record<string, any> = {};
  // Instances Incus reports stopped (all others run); an exec in one fails as Incus's does.
  const stopped = new Set(options.stopped ?? []);
  const consumerConfig = (name: string) => (options.native ?? []).includes(name) ? {} : { 'volatile.container.oci': 'true' };
  const instances: Record<string, any> = {
    'app-prowlarr': { devices: { eth0: { type: 'nic', network: 'yeapp1', name: 'eth0' } } },
    'youeye-caddy': { config: { 'volatile.container.oci': 'true' }, devices: { eth0: { type: 'nic', network: 'incusbr0', name: 'eth0' } } },
    'youeye-control': { devices: { 'youeye-host-ipv4-routes': { type: 'disk', source: '/proc/net/route', path: '/host/proc/net/route', readonly: 'true' } } },
    ...(options.sourceExists ? { 'app-sonarr': { config: consumerConfig('app-sonarr'), devices: { eth0: { type: 'nic', network: 'yeapp3', name: 'eth0' } } } } : {}),
    ...Object.fromEntries((options.consumers ?? []).map((name, i) => [name, { config: consumerConfig(name), devices: { eth0: { type: 'nic', network: `yeapp${4 + i}`, name: 'eth0' } } }])),
  };
  // The interfaces that hold an IPv4 address now, per instance (`GET …/state`): `nicUp` sets one.
  const addressed: Record<string, Set<string>> = {};
  const nicUp = (name: string, ifName: string) => { (addressed[name] ??= new Set()).add(ifName); };
  const exits = Array.isArray(options.execExit) ? [...options.execExit] : [options.execExit ?? 0];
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
        if (url.endsWith('/state')) {
          if (!instances[name]) return { type: 'error', error_code: 404, error: 'Instance not found' };
          const network = Object.fromEntries([...(addressed[name] ?? [])].map((ifName) =>
            [ifName, { state: 'up', addresses: [{ family: 'inet', address: '10.76.0.20' }] }]));
          return ok({ status: stopped.has(name) ? 'Stopped' : 'Running', network });
        }
        if (instances[name]) {
          if (method === 'PATCH' || method === 'PUT') {
            if (body.devices) instances[name].devices = structuredClone(body.devices);
            for (const [key, value] of Object.entries(body.config ?? {})) {
              instances[name].config ??= {};
              if (value === '') delete instances[name].config[key];
              else instances[name].config[key] = value;
            }
          }
          return ok({ ...instances[name], status: stopped.has(name) ? 'Stopped' : 'Running', expanded_devices: instances[name].devices });
        }
        return { type: 'error', error_code: 404, error: 'Instance not found' };
      },
      execShell: async (container: string, script: string) => {
        if (stopped.has(container)) throw new Error(`Incus exec request failed for ${container}: Instance is not running`);
        execs.push(`${container}: ${script}`);
        // A consumer that stops while its NIC is brought up (`stopDuringExec`).
        if (stopDuringExec.has(container)) { stopped.add(container); throw new Error(`Incus exec request failed for ${container}: Instance is not running`); }
        const exitCode = exits.length > 1 ? exits.shift()! : exits[0];
        options.onExec?.(container, script, exitCode);
        return { exitCode, stdout: /^F='\/etc\/systemd/.test(script) ? 'written\n' : '', stderr: '' };
      },
    },
    './app-network-caddy-nic': caddy,
    // No DHCPv6 on OCI NICs: closed unless a test opens it (`ipv6Gate`).
    './nic-ipv6': { ...nicIpv6, nicIpv6Gate: async () => options.ipv6Gate ?? { allowed: false, noIpv6Networks: new Set() } },
    './connection-nic': connectionNic,
    './config-equality': configEquality,
    './kept-reads': keptReads, './instance-round': { listInstancesByName: async () => null },
    './static-ips': {
      getSubnetBase: async () => '10.0.3',
      getSystemStaticIP: async (name: string) => ({ 'youeye-postgres': '10.0.3.10', 'youeye-caddy': '10.0.3.13', 'youeye-pihole': '10.0.3.14', 'youeye-ui': '10.0.3.15', 'youeye-control': '10.0.3.16', 'youeye-pointer': '10.0.3.17' } as Record<string, string>)[name] ?? null,
    },
    '@/lib/identity/location': { CONTROL_CONTAINER: 'youeye-control', IDENTITY_CONTAINER: 'youeye-id', IDENTITY_PORT: 3001, identityContainer: async () => 'youeye-control' },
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
  // `checkRoute` (with no side NIC left too) is logged among the writes, so its order after the NIC's removal shows.
  const routeRestarts: string[][] = [];
  mocks['./default-route-watch'] = {
    defaultRouteGuard: async () => ({
      repairNow: async (name: string, reason: string) => { repairs.push([name, reason]); return 'unchanged'; },
      checkRoute: async (name: string, reason: string) => {
        writes.push(`route check ${name} (${reason})`);
        return options.routeCheck ?? 'unchanged';
      },
    }),
  };
  mocks['../bridges/dns-repair'] = {
    scheduleAppRouteRestart: (appId: string, container: string, peer: string) => { routeRestarts.push([appId, container, peer]); },
  };
  // Two loads of the module in one process (Next.js bundles it more than once) share one global object, as here.
  // A virtual clock: every timer fires at once and moves the module's time on by its delay (the grant's 1.5 s pause,
  // the address waits), so a wait that times out takes no real time. `clock.slept` lists the delays.
  const clock = { now: Date.parse('2026-12-08T00:00:00Z'), slept: [] as number[] };
  const VirtualDate = class extends Date { static now() { return clock.now; } };
  const virtualTimeout = (fn: () => void, ms = 0) => { clock.now += ms; clock.slept.push(ms); return setTimeout(fn, 0); };
  const context = vm.createContext({
    structuredClone, process: { env: {} }, console: { log() {}, warn() {}, error() {} }, setTimeout: virtualTimeout, clearTimeout, Date: VirtualDate,
  });
  const source = ts.transpileModule(readFileSync('src/lib/incus/app-network.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
  const load = () => {
    const loaded: Record<string, any> = {};
    vm.runInContext(`(function (exports, require) {\n${source}\n})`, context)(loaded, withRealOperations((name: string) => {
      if (name in mocks) return mocks[name]; if (['crypto', 'path', 'node:async_hooks'].includes(name)) return require(name); return {};
    }));
    return loaded;
  };
  const exports = load();
  return { exports, load, acls, instances, writes, execs, target, addressLookups, repairs, routeRestarts, network, stopped, stopDuringExec, nicUp, addressed, clock,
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
  assert.equal(await f.exports.revokeBridgeAccess('app-sonarr', 'prowlarr'), 'revoked');
  assert.equal(f.instances['app-sonarr'].devices['net-prowlarr'], undefined);
  assert.equal(f.instances['app-sonarr'].devices.eth0.network, 'yeapp3');
  assert.equal(f.acls['ye-grant-app-sonarr-to-prowlarr'], undefined);
});

test('a disconnect on a running consumer repairs its default route after the NIC is gone', async () => {
  const f = fixture({ sourceExists: true });
  f.instances['app-sonarr'].devices['net-prowlarr'] = { type: 'nic', network: 'yeapp1', name: 'eth-prowlarr' };
  f.acls['ye-grant-app-sonarr-to-prowlarr'] = { name: 'ye-grant-app-sonarr-to-prowlarr', egress: [] };
  assert.equal(await f.exports.revokeBridgeAccess('app-sonarr', 'prowlarr'), 'revoked');
  // The NIC (and the default route a lease from before 0.6.24 may have put on it) goes first; then the repair, which
  // acts with no side NIC left.
  const removed = f.writes.indexOf('PUT /1.0/instances/app-sonarr');
  const checked = f.writes.indexOf('route check app-sonarr (connection removed)');
  assert.ok(removed >= 0 && checked > removed, f.writes.join('\n'));
  // A stopped consumer has no routes to repair: its next start brings up only what is left.
  const stopped = fixture({ sourceExists: true, stopped: ['app-sonarr'] });
  stopped.instances['app-sonarr'].devices['net-prowlarr'] = { type: 'nic', network: 'yeapp1', name: 'eth-prowlarr' };
  assert.equal(await stopped.exports.revokeBridgeAccess('app-sonarr', 'prowlarr'), 'revoked');
  assert.ok(!stopped.writes.some((write) => write.startsWith('route check')));
  // No NIC to remove (a connection the other way keeps it, or it was never granted): nothing to repair.
  const none = fixture({ sourceExists: true });
  await none.exports.revokeBridgeAccess('app-sonarr', 'prowlarr');
  assert.ok(!none.writes.some((write) => write.startsWith('route check')));
});

test('a disconnect on a consumer without ip whose replies stop coming back asks for one restart', async () => {
  const f = fixture({ sourceExists: true, routeCheck: 'needs-restart' });
  f.instances['app-sonarr'].devices['net-prowlarr'] = { type: 'nic', network: 'yeapp1', name: 'eth-prowlarr' };
  assert.equal(await f.exports.revokeBridgeAccess('app-sonarr', 'prowlarr'), 'needs-restart');
  // Without ip but answering (its default was on eth0): nothing to do.
  const fine = fixture({ sourceExists: true, routeCheck: 'no-ip' });
  fine.instances['app-sonarr'].devices['net-prowlarr'] = { type: 'nic', network: 'yeapp1', name: 'eth-prowlarr' };
  assert.equal(await fine.exports.revokeBridgeAccess('app-sonarr', 'prowlarr'), 'revoked');
});

test('a network that gains the route line checks its running consumers once, and leaves the others alone', async () => {
  const f = fixture({ sourceExists: true, consumers: ['app-radarr', 'app-lidarr'], stopped: ['app-lidarr'], routeCheck: 'needs-restart' });
  f.instances['app-sonarr'].config['user.youeye.app_id'] = 'sonarr';
  f.instances['app-radarr'].config['user.youeye.app_id'] = 'radarr';
  f.instances['app-lidarr'].config['user.youeye.app_id'] = 'lidarr';
  f.instances['youeye-caddy'].config['user.youeye.app_id'] = undefined;
  f.network.used_by = ['/1.0/instances/app-prowlarr', '/1.0/instances/app-sonarr', '/1.0/instances/app-lidarr', '/1.0/instances/youeye-caddy'];
  const checked = await f.exports.checkConnectionRoutes({ appId: 'prowlarr', bridgeName: 'yeapp1' }, ['app-prowlarr']);
  // Its own container is no consumer; the stopped one takes a lease with the line at its start; radarr is not on it.
  assert.deepEqual([...checked], ['app-sonarr', 'youeye-caddy']);
  assert.deepEqual(f.writes.filter((write) => write.startsWith('route check')), [
    "route check app-sonarr (prowlarr's network gives connections no default route now)",
    "route check youeye-caddy (prowlarr's network gives connections no default route now)",
  ]);
  // The app whose image can't be repaired in place restarts once; Caddy never.
  assert.deepEqual(JSON.parse(JSON.stringify(f.routeRestarts)), [['sonarr', 'app-sonarr', 'prowlarr']]);
  // Only the pass that writes the line starts it, in the background.
  const source = readFileSync('src/lib/incus/app-network.ts', 'utf8');
  const reconcile = source.slice(source.indexOf('async function reconcileAppBridgeDns('), source.indexOf('export async function checkConnectionRoutes('));
  assert.match(reconcile, /const hadRouteOption = hasConnectionRouteOption\(network\.config\?\.\['raw\.dnsmasq'\]\);/);
  assert.match(reconcile, /if \(wrote && !hadRouteOption\) \{[\s\S]*void checkConnectionRoutes\(lease, own\)/);
  assert.equal(connectionNic.hasConnectionRouteOption('server=192.0.2.14\ndhcp-option=tag:ye-connection,6'), false);
  assert.equal(connectionNic.hasConnectionRouteOption(`server=192.0.2.14\n${connectionNic.connectionRouteOption('10.76.0.1')}`), true);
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
  assert.ok(activation.includes(`elif command -v ip >/dev/null 2>&1 && command -v dhclient >/dev/null 2>&1; then\nip link set ${ifName} up && dhclient ${ifName}\nelse exit 10; fi`));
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
// …and no default route (option 121: a host route to the network's own gateway).
const ROUTE = 'dhcp-option=tag:ye-connection,121,10.76.0.1/32,0.0.0.0';

test('an app network withholds its DNS server from named clients and keeps every other line', () => {
  const { connectionDnsConfig } = connectionNic;
  const withSonarr = connectionDnsConfig(BASE_DNS, { add: ['app-sonarr'] }, '10.76.0.1');
  assert.equal(withSonarr, `${BASE_DNS}\n${SONARR_RULE}\n${NO_DNS}\n${ROUTE}`);
  assert.equal(connectionDnsConfig(withSonarr!, { add: ['app-sonarr'] }, '10.76.0.1'), null, 'idempotent');
  assert.equal(connectionDnsConfig(`${withSonarr}\n`, { add: ['app-sonarr'] }, '10.76.0.1'), null, 'a trailing newline is no change');
  const both = connectionDnsConfig(withSonarr!, { add: ['youeye-caddy'] }, '10.76.0.1');
  assert.equal(both, `${BASE_DNS}\n${SONARR_RULE}\n${NO_DNS}\n${ROUTE}\ndhcp-name-match=set:ye-connection,youeye-caddy`);
  // Removing a client keeps the option line (a tag nobody has changes nothing) and the others' rules.
  assert.equal(connectionDnsConfig(both!, { remove: ['app-sonarr'] }, '10.76.0.1'), `${BASE_DNS}\n${NO_DNS}\n${ROUTE}\ndhcp-name-match=set:ye-connection,youeye-caddy`);
  assert.equal(connectionDnsConfig(BASE_DNS, { remove: ['app-sonarr'] }, '10.76.0.1'), null);
  // Never a second dnsmasq line through a name, never a bridge without its forwarding policy.
  assert.throws(() => connectionDnsConfig(BASE_DNS, { add: ['app-x\nserver=8.8.8.8'] }, '10.76.0.1'), /Invalid container name/);
  assert.throws(() => connectionDnsConfig(BASE_DNS, { add: ['App-X'] }, '10.76.0.1'), /Invalid container name/);
  assert.throws(() => connectionDnsConfig('address=/id.youeye/10.76.0.1', { add: ['app-sonarr'] }, '10.76.0.1'), /no DNS forwarding/);
  assert.throws(() => connectionDnsConfig(undefined, { add: ['app-sonarr'] }, '10.76.0.1'), /no DNS forwarding/);
});

test('an app network gives its connection clients a host route to its gateway (option 121), so no default route', () => {
  const { connectionDnsConfig, connectionRouteOption } = connectionNic;
  assert.equal(connectionRouteOption('10.76.0.33'), 'dhcp-option=tag:ye-connection,121,10.76.0.33/32,0.0.0.0');
  for (const bad of ['10.76.0.33/27', '10.76.0.256', 'x\nserver=8.8.8.8', '']) {
    assert.throws(() => connectionRouteOption(bad), /Invalid app network gateway/, bad);
  }
  // A network that has the DNS option line from before gets the route line, with or without a new client.
  const older = `${BASE_DNS}\n${SONARR_RULE}\n${NO_DNS}`;
  assert.equal(connectionDnsConfig(older, {}, '10.76.0.1'), `${older}\n${ROUTE}`);
  assert.equal(connectionDnsConfig(`${older}\n${ROUTE}`, {}, '10.76.0.1'), null, 'idempotent');
  // The network moved to another subnet: the line follows its gateway, every other line stays in its place.
  assert.equal(connectionDnsConfig(`${older}\n${ROUTE}\ncname=db,app-x-db`, {}, '10.76.0.65'),
    `${older}\ncname=db,app-x-db\ndhcp-option=tag:ye-connection,121,10.76.0.65/32,0.0.0.0`);
  // No client yet, no option lines: nothing to add.
  assert.equal(connectionDnsConfig(BASE_DNS, {}, '10.76.0.1'), null);
  assert.throws(() => connectionDnsConfig(older, { add: ['app-sonarr'] }, '10.76.0.1/27'), /Invalid app network gateway/);
});

test('a grant withholds the target network\'s DNS server from the consumer before its NIC exists; a revoke hands it back', async () => {
  const f = fixture({ sourceExists: true });
  await f.exports.grantBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr');
  assert.equal(f.network.config['raw.dnsmasq'], `${BASE_DNS}\n${SONARR_RULE}\n${NO_DNS}\n${ROUTE}`);
  const dnsWrite = f.writes.indexOf('PATCH /1.0/networks/yeapp1');
  const nicWrite = f.writes.indexOf('PATCH /1.0/instances/app-sonarr');
  assert.ok(dnsWrite >= 0 && dnsWrite < nicWrite, `DNS rule before the NIC: ${f.writes.join(', ')}`);
  // Granting again (a re-activation) writes the bridge no more.
  const writes = f.writes.filter((write) => write.startsWith('PATCH /1.0/networks/')).length;
  await f.exports.grantBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr');
  assert.equal(f.writes.filter((write) => write.startsWith('PATCH /1.0/networks/')).length, writes);
  await f.exports.revokeBridgeAccess('app-sonarr', 'prowlarr');
  assert.equal(f.network.config['raw.dnsmasq'], `${BASE_DNS}\n${NO_DNS}\n${ROUTE}`);
});

test('a refresh gives a connection made before 0.6.21 its DNS rule, and a revoke whose bridge write fails still succeeds', async () => {
  const f = fixture({ sourceExists: true });
  await f.exports.grantBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr');
  f.network.config['raw.dnsmasq'] = BASE_DNS; // as an older Control Panel left it
  // The consumer started without the rule: it gets its one restart.
  assert.deepEqual({ ...await f.exports.refreshBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr') },
    { aclChanged: false, dnsRuleAdded: true }, 'the ACL is unchanged');
  assert.equal(f.network.config['raw.dnsmasq'], `${BASE_DNS}\n${SONARR_RULE}\n${NO_DNS}\n${ROUTE}`);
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
  assert.equal(f.network.config['raw.dnsmasq'], `${BASE_DNS}\n${SONARR_RULE}\n${NO_DNS}\n${ROUTE}`);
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

// ─── A running consumer without a DHCP client; native consumers (systemd-networkd) ───

test('a running OCI consumer whose image has no DHCP client (exit 10) or no shell (127) keeps its NIC, ACL and DNS rule and needs a restart', async () => {
  for (const exit of [10, 127]) {
    const f = fixture({ sourceExists: true, execExit: exit });
    assert.equal(await f.exports.grantBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr'), 'needs-restart', `exit ${exit}`);
    assert.ok(f.instances['app-sonarr'].devices['net-prowlarr'], 'the NIC stays for the restart');
    assert.ok(f.acls['ye-grant-app-sonarr-to-prowlarr'], 'and its ACL');
    assert.equal(f.network.config['raw.dnsmasq'], `${BASE_DNS}\n${SONARR_RULE}\n${NO_DNS}\n${ROUTE}`, 'and its DNS rule');
    assert.equal(f.execs.length, 1);
    assert.deepEqual(f.repairs, [], 'no repair from here: the restart leases with option 121, so no default route through the NIC');
  }
  // Any other failure of the client still revokes and fails, as before.
  for (const exit of [6, 7, 3]) {
    const f = fixture({ sourceExists: true, execExit: exit });
    await assert.rejects(f.exports.grantBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr'), /Failed to activate scoped integration NIC/);
    assert.equal(f.instances['app-sonarr'].devices['net-prowlarr'], undefined, `exit ${exit}`);
    assert.equal(f.acls['ye-grant-app-sonarr-to-prowlarr'], undefined);
  }
  const ok = fixture({ sourceExists: true });
  assert.equal(await ok.exports.grantBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr'), 'active');
  const stopped = fixture({ sourceExists: true, stopped: ['app-sonarr'] });
  assert.equal(await stopped.exports.grantBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr'), 'stopped');
});

test('a running OCI consumer whose connection NIC already has its address runs no DHCP client and needs no restart', async () => {
  // The NIC is shared with an active connection the other way (both ways on one peer network); the image has no client.
  const f = fixture({ sourceExists: true, execExit: 10 });
  f.nicUp('app-sonarr', connectionInterface('prowlarr'));
  assert.equal(await f.exports.grantBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr'), 'active');
  assert.deepEqual(f.execs, [], 'no activation script');
  assert.ok(f.instances['app-sonarr'].devices['net-prowlarr']);
  assert.deepEqual(f.repairs, [['app-sonarr', 'connection activated']]);
});

test('a native consumer\'s grant writes the networkd connection file and waits for the address, with no DHCP client of its own', async () => {
  const ifName = connectionInterface('prowlarr');
  const f = fixture({ sourceExists: true, native: ['app-sonarr'] });
  f.nicUp('app-sonarr', ifName);
  assert.equal(await f.exports.grantBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr'), 'active');
  assert.equal(f.execs.length, 1);
  assert.ok(f.execs[0].startsWith(`app-sonarr: F='${connectionNic.CONNECTION_NETWORKD_PATH}'; IF='${ifName}'`), f.execs[0]);
  assert.match(f.execs[0], /networkctl reconfigure "\$IF"/);
  assert.doesNotMatch(f.execs[0], /dhclient|udhcpc/);
  assert.deepEqual(f.repairs, [['app-sonarr', 'connection activated']]);
  // No address within 30 s: revoked, and the grant fails.
  const g = fixture({ sourceExists: true, native: ['app-sonarr'] });
  await assert.rejects(g.exports.grantBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr'), /Failed to activate scoped integration NIC/);
  assert.equal(g.instances['app-sonarr'].devices['net-prowlarr'], undefined);
  assert.ok(g.clock.slept.filter((ms) => ms === 1000).length >= 29, 'waited out the 30 s');
  // A container where networkd does not run (exit 9) gets the DHCP client, as before.
  const h = fixture({ sourceExists: true, native: ['app-sonarr'], execExit: [connectionNic.NO_NETWORKD_EXIT, 0] });
  assert.equal(await h.exports.grantBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr'), 'active');
  assert.equal(h.execs.length, 2);
  assert.match(h.execs[1], /dhclient/);
});

test('the networkd connection file gives eth-* interfaces their address only, and never matches eth0', () => {
  const file = connectionNic.CONNECTION_NETWORKD_FILE;
  for (const line of ['[Match]', 'Name=eth-*', 'DHCP=ipv4', 'LinkLocalAddressing=no', 'IPv6AcceptRA=no', '[DHCPv4]',
    'ClientIdentifier=mac', 'UseDNS=false', 'UseRoutes=false', 'UseGateway=false', 'UseDomains=false', 'UseHostname=false']) {
    assert.ok(file.split('\n').includes(line), line);
  }
  assert.equal(connectionNic.CONNECTION_NETWORKD_PATH, '/etc/systemd/network/50-youeye-connections.network');
  assert.throws(() => connectionNic.nativeConnectionNetworkScript('eth0'), /Invalid connection interface name/);
  assert.throws(() => connectionNic.nativeConnectionNetworkScript("eth-'; reboot"), /Invalid connection interface name/);
});

test('the networkd script writes the file once, has networkd read it, and reconfigures only the interface it names', async () => {
  const { mkdtempSync, writeFileSync: write, readFileSync: read, chmodSync, mkdirSync } = await import('node:fs');
  const { execFileSync } = await import('node:child_process');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const dir = mkdtempSync(path.join(tmpdir(), 'ye-networkd-'));
  const bin = path.join(dir, 'bin');
  mkdirSync(bin);
  // Fake networkctl and systemctl that log their calls.
  for (const tool of ['networkctl', 'systemctl']) {
    write(path.join(bin, tool), `#!/bin/sh\necho "${tool} $*" >> "${dir}/log"\nexit 0\n`);
    chmodSync(path.join(bin, tool), 0o755);
  }
  const target = path.join(dir, 'etc/systemd/network/50-youeye-connections.network');
  const run = (ifName?: string) => execFileSync('sh', ['-c', connectionNic.nativeConnectionNetworkScript(ifName).replace(connectionNic.CONNECTION_NETWORKD_PATH, target)],
    { env: { PATH: `${bin}:/usr/bin:/bin` }, encoding: 'utf8' });
  const log = () => { try { return read(path.join(dir, 'log'), 'utf8'); } catch { return ''; } };
  assert.equal(run(), 'written\n');
  assert.equal(read(target, 'utf8'), `${connectionNic.CONNECTION_NETWORKD_FILE}\n`);
  assert.match(log(), /networkctl reload/);
  write(path.join(dir, 'log'), '');
  assert.equal(run(), '', 'unchanged: not written again');
  assert.doesNotMatch(log(), /networkctl/, 'nor read again');
  const ifName = connectionInterface('jellyfin');
  run(ifName);
  assert.match(log(), new RegExp(`networkctl reconfigure ${ifName}`));
  write(target, 'stale\n');
  write(path.join(dir, 'log'), '');
  assert.equal(run(), 'written\n', 'a different file is replaced');
  assert.match(log(), /networkctl reload/);
});

test('the refresh pass checks a running native consumer\'s connection file once, and reconfigures a connection NIC without an address', async () => {
  const ifName = connectionInterface('prowlarr');
  const f = fixture({ sourceExists: true, native: ['app-sonarr'] });
  f.nicUp('app-sonarr', ifName);
  await f.exports.grantBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr');
  const granted = f.execs.length;
  // The grant's own exec is not counted as the pass's check: the first pass checks the file (no interface named).
  await f.exports.refreshBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr');
  assert.equal(f.execs.length, granted + 1);
  assert.ok(f.execs.at(-1)!.includes(`IF=''`), 'the address is there: only the file');
  await f.exports.refreshBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr');
  await f.exports.refreshBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr');
  assert.equal(f.execs.length, granted + 1, 'checked once: no exec on later passes');
  // After a restart the NIC has no address: the next pass has networkd configure it again.
  f.addressed['app-sonarr'].delete(ifName);
  await f.exports.refreshBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr');
  assert.equal(f.execs.length, granted + 2);
  assert.ok(f.execs.at(-1)!.includes(`IF='${ifName}'`));
  // An OCI consumer and a stopped native one: no exec.
  const oci = fixture({ sourceExists: true });
  await oci.exports.grantBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr');
  const ociExecs = oci.execs.length;
  await oci.exports.refreshBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr');
  assert.equal(oci.execs.length, ociExecs);
  const stopped = fixture({ sourceExists: true, native: ['app-sonarr'], stopped: ['app-sonarr'] });
  await stopped.exports.grantBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr');
  await stopped.exports.refreshBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr');
  assert.deepEqual(stopped.execs, []);
});

/**
 * The real `manager.ts` over the real `app-network.ts` (the fixture's fake Incus): `connectApps` sonarr → prowlarr as a
 * restore or `youeye app connect` runs it. The wire runner fails while sonarr is stopped, as the real one does (the
 * connect file needs both apps' addresses).
 */
function managerOver(f: ReturnType<typeof fixture>, options: { restartBringsNicUp?: boolean; manifests?: Record<string, any>; consumers?: string[];
  oci?: boolean; failScopedGrant?: boolean; failScopedRemoval?: boolean; failRestartAt?: number;
} = {}) {
  let bridges: any[] = [];
  const wired: string[] = [];
  // Restarts (`restartContainer`): Incus's own DHCP client brings every NIC up at an OCI container's start.
  const restarts: string[] = [];
  const files: Record<string, string> = {};
  const reads: string[] = [];
  const logs: string[] = [];
  const certificateInjections: string[] = [];
  let scopedRoute: unknown;
  const installed: Record<string, any> = {
    sonarr: { appId: 'sonarr', subdomain: 'sonarr', domain: 'home.test', containers: [{ containerName: 'app-sonarr', type: options.oci ? 'oci' : 'lxd', port: 8989 }] },
    prowlarr: { appId: 'prowlarr', subdomain: 'prowlarr', domain: 'home.test', containers: [{ containerName: 'app-prowlarr', port: 9696 }] },
    ...Object.fromEntries((options.consumers ?? []).map((appId) => [appId,
      { appId, subdomain: appId, domain: 'home.test', containers: [{ containerName: `app-${appId}`, port: 8000 }] }])),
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
      updateBridgeIf: async (id: string, decide: (current: any) => any) => {
        const current = bridges.find((b) => b.id === id);
        const updates = current && decide(structuredClone(current));
        if (!updates) return null;
        bridges = bridges.map((b) => b.id === id ? { ...b, ...updates } : b);
        return structuredClone(bridges.find((b) => b.id === id) ?? null);
      },
    },
    './internet-store': { listInternetGrants: async () => [] },
    '../market/metadata': { readInstallMetadata: async (appId: string) => installed[appId] ?? null, listInstalledApps: async () => Object.values(installed) },
    '../market/frozen-manifest': { readInstalledAppManifest: async (appId: string) => {
      if (options.manifests?.[appId]) return options.manifests[appId];
      throw new Error('no manifest in this fixture');
    } },
    './target-stopped': targetStopped,
    '../market/connection-port': { connectionPort },
    '../incus/container-ip': { getContainerIP: async () => '10.10.0.2' },
    '../incus/server': {
      incusRequest: f.incusRequest,
      incusDownloadFile: async (container: string, file: string) => {
        const path = `${container}:${file}`;
        reads.push(path);
        if (!(path in files)) throw new Error('Incus file download failed');
        return Buffer.from(files[path]);
      },
      incusUploadFile: async (container: string, file: string, content: Buffer) => { files[`${container}:${file}`] = content.toString('utf8'); },
    },
    '../caddy/client': {
      addScopedAppGrantRoute: async (route: { appToken: string }) => {
        scopedRoute = structuredClone(route);
        if (options.failScopedGrant) throw new Error(`Provider echoed ${route.appToken}`);
      },
      removeScopedAppGrantRoute: async () => {
        if (options.failScopedRemoval) throw new Error('Provider echoed private-fixture-token');
        scopedRoute = undefined;
      },
    },
    '../market/caddy-ca': { injectCaddyRootCA: async (name: string) => { certificateInjections.push(name); } },
    '../incus/snapshot': {
      restartContainer: async (name: string) => {
        restarts.push(name);
        if (restarts.length === options.failRestartAt) throw new Error('Could not restart');
        if (options.restartBringsNicUp !== false) {
          for (const device of Object.values(f.instances[name]?.devices ?? {}) as any[]) {
            if (device.type === 'nic' && device.name !== 'eth0') f.nicUp(name, device.name);
          }
        }
      },
    },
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
    '../apps/intended-restarts': { isIntendedRestart: () => false },
  };
  const exports: Record<string, any> = {};
  mocks['./environment'] = loadSource('lib/bridges/environment.ts', name => mocks[name] ?? {});
  const source = ts.transpileModule(readFileSync('src/lib/bridges/manager.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
  vm.runInNewContext(source, {
    exports, process: { env: {} }, setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, Buffer, structuredClone, AbortController,
    require: withRealOperations((name: string) => mocks[name] ?? (['crypto', 'path', 'node:crypto'].includes(name) ? require(name) : {})),
    AbortSignal, fetch: async () => ({ ok: true }), console: { log() {}, warn() {}, error: (...args: string[]) => { logs.push(args.join(' ')); } },
  });
  return { api: exports, wired, restarts, files, reads, logs, certificateInjections, route: () => scopedRoute, bridges: () => bridges };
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

test('a Disconnect restarts a consumer without ip once when its default route went with the NIC; never twice', async () => {
  const f = fixture({ sourceExists: true, routeCheck: 'needs-restart' });
  const m = managerOver(f);
  await m.api.connectApps('sonarr', 'prowlarr', 'settings');
  const [made] = m.bridges();
  assert.equal(made.active, true);
  assert.ok(f.instances['app-sonarr'].devices['net-prowlarr']);
  const before = m.restarts.length;
  // Disconnect (deleting the connection) deactivates it the same way first.
  await m.api.deactivateBridge(made.id);
  assert.equal(f.instances['app-sonarr'].devices['net-prowlarr'], undefined);
  assert.deepEqual(m.restarts.slice(before), ['app-sonarr'], 'one clean restart, after the NIC is gone');
  assert.equal(m.bridges()[0].active, false);
  // One whose route is right after the removal is not restarted.
  const g = fixture({ sourceExists: true, routeCheck: 'unchanged' });
  const n = managerOver(g);
  await n.api.connectApps('sonarr', 'prowlarr', 'settings');
  const restarted = n.restarts.length;
  await n.api.deactivateBridge(n.bridges()[0].id);
  assert.equal(n.restarts.length, restarted);
});

test('a connection is its approver\'s (`person`): approved again by another it stays theirs; one with none becomes the approver\'s', async () => {
  const f = fixture({ sourceExists: true });
  const m = managerOver(f);
  await m.api.connectApps('sonarr', 'prowlarr', 'settings', { person: 'anna-id' });
  assert.equal(m.bridges()[0].person, 'anna-id');
  await m.api.connectApps('sonarr', 'prowlarr', 'settings', { person: 'ben-id' });
  assert.equal(m.bridges()[0].person, 'anna-id', 'whose key it carries changes only by disconnecting it');
  const g = fixture({ sourceExists: true });
  const n = managerOver(g);
  await n.api.connectApps('sonarr', 'prowlarr', 'restore');
  assert.equal('person' in n.bridges()[0], false);
  await n.api.connectApps('sonarr', 'prowlarr', 'settings', { person: 'ben-id' });
  assert.equal(n.bridges()[0].person, 'ben-id');
});

// ─── No DHCPv6 on an OCI container's NICs (nic-ipv6.ts) ───────────────────

const ipv6Open: nicIpv6.NicIpv6Gate = { allowed: true, noIpv6Networks: new Set(['yeapp1', 'yeapp3', 'incusbr0']) };
const ipv6Closed: nicIpv6.NicIpv6Gate = { allowed: false, noIpv6Networks: new Set() };

test('the app policy pass gives an OCI container\'s eth0 and connection NICs ipv6.address=none when the gate allows it', async () => {
  const f = fixture({ sourceExists: true, ipv6Gate: ipv6Open });
  f.instances['app-prowlarr'].config = { 'volatile.container.oci': 'true' };
  f.instances['app-prowlarr'].devices['net-sonarr'] = { type: 'nic', network: 'yeapp3', name: 'eth-0123456789a' };
  f.instances['app-prowlarr'].devices.lan0 = { type: 'nic', network: 'yelan', name: 'lan0', hwaddr: '10:66:6a:00:00:01' };
  await f.exports.applyAppEgressAcl('prowlarr', ['app-prowlarr'], {});
  const devices = f.instances['app-prowlarr'].devices;
  assert.equal(devices.eth0['ipv6.address'], 'none');
  assert.equal(devices['net-sonarr']['ipv6.address'], 'none');
  // The home network's NIC (macvlan) may get IPv6 from the household network: left alone.
  assert.equal(devices.lan0['ipv6.address'], undefined);
  // A second pass finds nothing to write: the comparison holds the key.
  const writes = f.writes.filter(write => write.startsWith('PATCH /1.0/instances/app-prowlarr')).length;
  await f.exports.applyAppEgressAcl('prowlarr', ['app-prowlarr'], {});
  assert.equal(f.writes.filter(write => write.startsWith('PATCH /1.0/instances/app-prowlarr')).length, writes);
});

test('the app policy pass adds nothing to a system container, and nothing while the gate is closed (Incus 7.0.1, an unfinished update)', async () => {
  const native = fixture({ sourceExists: true, ipv6Gate: ipv6Open });
  native.instances['app-prowlarr'].config = {};
  await native.exports.applyAppEgressAcl('prowlarr', ['app-prowlarr'], {});
  assert.equal(native.instances['app-prowlarr'].devices.eth0['ipv6.address'], undefined);

  const closed = fixture({ sourceExists: true, ipv6Gate: ipv6Closed });
  closed.instances['app-prowlarr'].config = { 'volatile.container.oci': 'true' };
  closed.instances['app-prowlarr'].devices['net-sonarr'] = { type: 'nic', network: 'yeapp3', name: 'eth-0123456789a' };
  await closed.exports.applyAppEgressAcl('prowlarr', ['app-prowlarr'], {});
  assert.equal(closed.instances['app-prowlarr'].devices.eth0['ipv6.address'], undefined);
  assert.equal(closed.instances['app-prowlarr'].devices['net-sonarr']['ipv6.address'], undefined);
});

test('a closed gate leaves a key already written as it is: neither removed nor rewritten', async () => {
  const f = fixture({ sourceExists: true, ipv6Gate: ipv6Closed });
  f.instances['app-prowlarr'].config = { 'volatile.container.oci': 'true' };
  await f.exports.applyAppEgressAcl('prowlarr', ['app-prowlarr'], {});
  f.instances['app-prowlarr'].devices.eth0['ipv6.address'] = 'none';
  f.instances['app-prowlarr'].devices['net-sonarr'] = { type: 'nic', network: 'yeapp3', name: 'eth-0123456789a', 'ipv6.address': 'none' };
  const before = f.writes.length;
  await f.exports.applyAppEgressAcl('prowlarr', ['app-prowlarr'], {});
  assert.equal(f.writes.filter(write => write.startsWith('PATCH /1.0/instances/')).length,
    f.writes.slice(0, before).filter(write => write.startsWith('PATCH /1.0/instances/')).length, 'nothing written');
  assert.equal(f.instances['app-prowlarr'].devices.eth0['ipv6.address'], 'none');
});

test('a new connection NIC of an OCI consumer carries ipv6.address=none when allowed; a revoke keeps the others\' key', async () => {
  const f = fixture({ sourceExists: true, ipv6Gate: ipv6Open });
  f.instances['app-sonarr'].config = { 'volatile.container.oci': 'true' };
  f.instances['app-sonarr'].devices.eth0['ipv6.address'] = 'none';
  await f.exports.grantBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr');
  assert.equal(f.instances['app-sonarr'].devices['net-prowlarr']['ipv6.address'], 'none');
  await f.exports.revokeBridgeAccess('app-sonarr', 'prowlarr');
  assert.equal(f.instances['app-sonarr'].devices['net-prowlarr'], undefined);
  assert.equal(f.instances['app-sonarr'].devices.eth0['ipv6.address'], 'none', 'the revoke PUT keeps eth0 as it was');

  const closed = fixture({ sourceExists: true, ipv6Gate: ipv6Closed });
  closed.instances['app-sonarr'].config = { 'volatile.container.oci': 'true' };
  await closed.exports.grantBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr');
  assert.equal(closed.instances['app-sonarr'].devices['net-prowlarr']['ipv6.address'], undefined);
});

// ─── Connecting a running consumer without a DHCP client: one restart ───────────

test('a running consumer without a DHCP client is restarted once, and the connection is active only once its NIC has an address', async () => {
  const f = fixture({ sourceExists: true, execExit: 10 });
  const m = managerOver(f);
  const result = await m.api.connectApps('sonarr', 'prowlarr', 'settings');
  assert.equal(result.activated, true);
  assert.deepEqual([...result.restarted], ['sonarr'], 'the answer names the app restarted');
  assert.deepEqual(m.restarts, ['app-sonarr'], 'one restart');
  assert.ok(f.addressed['app-sonarr'].has(connectionInterface('prowlarr')));
  assert.deepEqual(m.wired, ['wire sonarr -> prowlarr'], 'the connect file runs after the restart');
  assert.equal(m.bridges()[0].active, true);
  // Approved again (Try again): an active connection is only refreshed: no restart.
  const again = await m.api.connectApps('sonarr', 'prowlarr', 'settings');
  assert.equal(again.restarted, undefined);
  assert.deepEqual(m.restarts, ['app-sonarr']);
  // An image with a client connects without a restart, as before.
  const g = fixture({ sourceExists: true });
  const n = managerOver(g);
  const plain = await n.api.connectApps('sonarr', 'prowlarr', 'settings');
  assert.equal(plain.activated, true);
  assert.equal(plain.restarted, undefined);
  assert.deepEqual(n.restarts, []);
});

test('one restart covers both: the env mappings of an old connection and a NIC that needs the restart', async () => {
  const f = fixture({ sourceExists: true, execExit: 10 });
  const m = managerOver(f);
  m.files['app-sonarr:/etc/app-sonarr.env'] = 'A=1\n';
  await m.api.createBridge({ from: 'sonarr', to: 'prowlarr', approvedBy: 'admin',
    envMappings: [{ container: 'app-sonarr', key: 'PROWLARR_URL', template: 'x', resolved: 'http://10.76.0.5:9696' }] });
  const { bridge, restarted } = await m.api.activateBridge('sonarr-to-prowlarr');
  assert.equal(bridge.active, true);
  assert.deepEqual([...restarted], ['sonarr']);
  assert.deepEqual(m.restarts, ['app-sonarr'], 'one restart, not two');
  assert.equal(m.files['app-sonarr:/etc/app-sonarr.env'], 'A=1\nPROWLARR_URL=http://10.76.0.5:9696\n');
});

for (const oci of [false, true]) {
  test(`a scoped grant reads its ${oci ? 'OCI' : 'LXD'} consumer's app token and removes the route and mappings`, async () => {
    const f = fixture({ sourceExists: true });
    const manifests = { sonarr: { wants: [{ appId: 'prowlarr', proxy: { paths: ['/search*', '/autocompleter*'], methods: ['GET'] } }] } };
    const m = managerOver(f, { oci, manifests });
    const token = 'test-grant-token';
    const path = 'app-sonarr:/etc/app-sonarr.env';
    const config = f.instances['app-sonarr'].config;
    if (oci) {
      config['environment.YOUEYE_APP_TOKEN'] = token;
      config['environment.PROWLARR_URL'] = 'http://original.example.test';
    } else m.files[path] = `KEEP=1\nYOUEYE_APP_TOKEN=old\nYOUEYE_APP_TOKEN=${token}\n`;
    await m.api.createBridge({ from: 'sonarr', to: 'prowlarr', approvedBy: 'admin',
      envMappings: [{ container: 'app-sonarr', key: 'PROWLARR_URL', template: 'x', resolved: 'http://example.test' }] });
    const { bridge } = await m.api.activateBridge('sonarr-to-prowlarr');
    assert.equal(bridge.active, true);
    assert.deepEqual(m.route(), {
      id: 'app-grant-sonarr-to-prowlarr', hostname: 'prowlarr.home.test', upstreamDial: '10.76.0.5:9696',
      paths: ['/search*', '/autocompleter*'], methods: ['GET'], appToken: token,
    });
    assert.deepEqual(m.restarts, ['app-sonarr'], 'one restart covers the grant and its mapping');
    if (oci) assert.equal(config['environment.PROWLARR_URL'], 'http://example.test');
    else assert.match(m.files[path], /PROWLARR_URL=http:\/\/example\.test/);

    await m.api.deactivateBridge('sonarr-to-prowlarr');
    assert.equal(m.route(), undefined);
    assert.equal(m.bridges()[0].active, false);
    if (oci) {
      assert.equal(config['environment.PROWLARR_URL'], 'http://original.example.test');
      assert.equal(config['user.youeye.bridge-env-base.PROWLARR_URL'], undefined);
      assert.equal(config['environment.YOUEYE_APP_TOKEN'], token);
      assert.deepEqual(m.reads, []);
    } else {
      assert.doesNotMatch(m.files[path], /PROWLARR_URL/);
      assert.match(m.files[path], /^KEEP=1/);
    }
    assert.doesNotMatch(m.logs.join(' '), new RegExp(token));
  });
}

test('overlapping OCI mappings restore the remaining connection and then the app value', async () => {
  const f = fixture({ sourceExists: true });
  const config = f.instances['app-sonarr'].config;
  const key = 'environment.PEER_URL';
  config[key] = 'https://default.example.test';
  const environment = loadSource('lib/bridges/environment.ts', name =>
    name === '../incus/server' ? { incusRequest: f.incusRequest } : {});
  const A = { container: 'app-sonarr', key: 'PEER_URL', template: 'a', resolved: 'https://first.example.test' };
  const B = { ...A, resolved: 'https://second.example.test' };
  await (await environment.prepareConnectionEnvironment('app-sonarr', true, [A])).apply();
  await (await environment.prepareConnectionEnvironment('app-sonarr', true, [B])).apply();
  assert.equal(config[key], B.resolved);
  await (await environment.prepareConnectionEnvironment('app-sonarr', true, [B], new Map([[A.key, A.resolved]]))).apply();
  assert.equal(config[key], A.resolved);
  const removeA = () => environment.prepareConnectionEnvironment('app-sonarr', true, [A], new Map());
  await (await removeA()).apply();
  await (await removeA()).apply();
  assert.equal(config[key], 'https://default.example.test');
  assert.equal(config['user.youeye.bridge-env-base.PEER_URL'], undefined);
});

test('an OCI route failure rolls its route back and keeps the app token out of the error and the log', async () => {
  const f = fixture({ sourceExists: true });
  const m = managerOver(f, { oci: true, failScopedGrant: true, manifests: {
    sonarr: { wants: [{ appId: 'prowlarr', proxy: { paths: ['/search*'] } }] },
  } });
  f.instances['app-sonarr'].config['environment.YOUEYE_APP_TOKEN'] = 'private-fixture-token';
  await assert.rejects(m.api.connectApps('sonarr', 'prowlarr', 'admin'), /Bridge activation sonarr-to-prowlarr failed/);
  assert.equal(m.route(), undefined);
  assert.equal(m.bridges()[0].active, false);
  assert.match(m.logs.join(' '), /route rollback verified/);
  assert.doesNotMatch(m.logs.join(' '), /private-fixture-token/);
});

test('a failed OCI disconnect restart restores the environment and leaves the scoped grant active', async () => {
  const f = fixture({ sourceExists: true });
  const m = managerOver(f, { oci: true, failRestartAt: 2, manifests: {
    sonarr: { wants: [{ appId: 'prowlarr', proxy: { paths: ['/search*'] } }] },
  } });
  const config = f.instances['app-sonarr'].config;
  config['environment.YOUEYE_APP_TOKEN'] = 'test-app-token';
  await m.api.createBridge({ from: 'sonarr', to: 'prowlarr', approvedBy: 'admin',
    envMappings: [{ container: 'app-sonarr', key: 'PROWLARR_URL', template: 'x', resolved: 'http://example.test' }] });
  await m.api.activateBridge('sonarr-to-prowlarr');
  const route = m.route();
  await assert.rejects(m.api.deactivateBridge('sonarr-to-prowlarr'), /Could not restart/);
  assert.deepEqual(m.route(), route);
  assert.equal(m.bridges()[0].active, true);
  assert.equal(config['environment.PROWLARR_URL'], 'http://example.test');
  await m.api.deactivateBridge('sonarr-to-prowlarr');
  assert.equal(m.route(), undefined);
  assert.equal(m.bridges()[0].active, false);
  assert.equal(config['environment.PROWLARR_URL'], undefined);
});

test('a scoped disconnect reports a Caddy failure without its configuration', async () => {
  const f = fixture({ sourceExists: true });
  const m = managerOver(f, { oci: true, failScopedRemoval: true, manifests: {
    sonarr: { wants: [{ appId: 'prowlarr', proxy: { paths: ['/search*'] } }] },
  } });
  f.instances['app-sonarr'].config['environment.YOUEYE_APP_TOKEN'] = 'private-fixture-token';
  await m.api.connectApps('sonarr', 'prowlarr', 'admin');
  await assert.rejects(m.api.deactivateBridge('sonarr-to-prowlarr'), (error: Error) =>
    error.message.includes('Could not verify removal of the scoped route') && !error.message.includes('private-fixture-token'));
  assert.equal(m.bridges()[0].active, true);
});

test('an OCI mapping stays through a refresh and periodic re-wiring, and can be disconnected while stopped', async () => {
  const f = fixture({ sourceExists: true });
  const m = managerOver(f, { oci: true });
  const config = f.instances['app-sonarr'].config;
  config['environment.OTHER'] = 'kept';
  await m.api.createBridge({ from: 'sonarr', to: 'prowlarr', approvedBy: 'admin',
    envMappings: [{ container: 'app-sonarr', key: 'PROWLARR_URL', template: 'x', resolved: 'http://example.test' }] });
  await m.api.activateBridge('sonarr-to-prowlarr');
  m.bridges()[0].rewirePending = true;
  await m.api.refreshConnectionGrants();
  await m.api.rewirePendingConnections();
  assert.equal(m.bridges()[0].rewirePending, undefined);
  assert.equal(config['environment.PROWLARR_URL'], 'http://example.test');
  f.stopped.add('app-sonarr');
  await m.api.deactivateBridge('sonarr-to-prowlarr');
  assert.equal(config['environment.PROWLARR_URL'], undefined);
  assert.equal(config['environment.OTHER'], 'kept');
  assert.deepEqual(m.restarts, ['app-sonarr'], 'disconnect leaves the app stopped');
});

test('a consumer whose NIC has no address 60 s after its restart loses the connection, and the approval fails', async () => {
  const f = fixture({ sourceExists: true, execExit: 10 });
  const m = managerOver(f, { restartBringsNicUp: false });
  await assert.rejects(m.api.connectApps('sonarr', 'prowlarr', 'settings'), /Bridge activation sonarr-to-prowlarr failed/);
  assert.deepEqual(m.restarts, ['app-sonarr']);
  assert.equal(f.instances['app-sonarr'].devices['net-prowlarr'], undefined, 'revoked');
  assert.equal(f.acls['ye-grant-app-sonarr-to-prowlarr'], undefined);
  assert.notEqual(m.bridges()[0]?.active, true);
  assert.deepEqual(m.wired, [], 'no connect file');
  assert.ok(f.clock.slept.filter((ms) => ms === 1000).length >= 59, 'waited out the 60 s');
});

// ─── Caddy's NIC on an app network: one retry ──────────────────────────────────

test('Caddy\'s app NIC that gets no lease (exit 6 or 7) is tried once more 3 s later before the install fails', async () => {
  const ifName = caddy.planCaddyAppNIC('prowlarr', 'yeapp1', {}).device.name;
  for (const first of [6, 7]) {
    const f = fixture({ sourceExists: false, execExit: [first, 0],
      onExec: (container, _script, exit) => { if (container === 'youeye-caddy' && exit === 0) f.nicUp('youeye-caddy', ifName); } });
    await f.exports.addCaddyToAppNetwork('prowlarr');
    assert.equal(f.execs.filter((exec) => exec.startsWith('youeye-caddy:')).length, 2, `exit ${first}: a second, fresh udhcpc`);
    assert.ok(f.clock.slept.includes(3000), 'after 3 s');
  }
  // Twice without a lease: the install fails, after exactly one retry.
  const g = fixture({ sourceExists: false, execExit: 6 });
  await assert.rejects(g.exports.addCaddyToAppNetwork('prowlarr'), /did not come up with an address \(exit 6\)/);
  assert.equal(g.execs.filter((exec) => exec.startsWith('youeye-caddy:')).length, 2);
  // Any other failure (no interface: exit 3) is not retried.
  const h = fixture({ sourceExists: false, execExit: 3 });
  await assert.rejects(h.exports.addCaddyToAppNetwork('prowlarr'), /exit 3/);
  assert.equal(h.execs.filter((exec) => exec.startsWith('youeye-caddy:')).length, 1);
  // Up at the first try: one exec, no wait.
  const k = fixture({ sourceExists: false,
    onExec: (container) => { if (container === 'youeye-caddy') k.nicUp('youeye-caddy', ifName); } });
  await k.exports.addCaddyToAppNetwork('prowlarr');
  assert.equal(k.execs.length, 1);
  assert.ok(!k.clock.slept.includes(3000));
});

test('a connection to a stopped target whose lease has run out is made; its ACL lets nothing through until the target starts', async () => {
  const f = fixture({ sourceExists: true, stopped: ['app-prowlarr'] });
  (f.target as { address: string | null }).address = null;
  assert.equal(await f.exports.grantBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr'), 'active');
  const acl = f.acls['ye-grant-app-sonarr-to-prowlarr'];
  assert.ok(acl, 'the ACL is made');
  assert.deepEqual([acl.egress, acl.ingress], [[], []], 'with no rule: the NIC\'s default rejects everything');
  assert.equal(f.instances['app-sonarr'].devices['net-prowlarr']['security.acls'], 'ye-grant-app-sonarr-to-prowlarr');
  // A pass while the target is still stopped changes nothing and does not wait.
  const slept = f.clock.slept.length;
  assert.equal((await f.exports.refreshBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr')).aclChanged, false);
  assert.equal(f.clock.slept.length, slept, 'no wait for a stopped target');
  // The target starts; its lease comes a moment later: the refresh after the start waits for it.
  f.stopped.delete('app-prowlarr');
  let looks = 0;
  Object.defineProperty(f.target, 'address', { enumerable: true, get: () => (++looks <= 3 ? null : '10.76.0.7') });
  assert.equal((await f.exports.refreshBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr')).aclChanged, true);
  const after = f.acls['ye-grant-app-sonarr-to-prowlarr'];
  assert.deepEqual(after.egress.map((rule: any) => [rule.action, rule.state, rule.destination]), [['allow', 'enabled', '10.76.0.7/32']]);
  assert.deepEqual(after.ingress.map((rule: any) => rule.source), ['10.76.0.7/32']);
});

test('a started target that gets no address keeps the connection waiting, within the wait\'s bound', async () => {
  const f = fixture({ sourceExists: true, stopped: ['app-prowlarr'] });
  (f.target as { address: string | null }).address = null;
  await f.exports.grantBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr');
  f.stopped.delete('app-prowlarr');
  const started = f.clock.now;
  assert.equal((await f.exports.refreshBridgeAccess('app-sonarr', 'prowlarr', 'app-prowlarr')).aclChanged, false);
  const waited = f.clock.now - started;
  assert.ok(waited >= f.exports.STARTED_TARGET_ADDRESS_WAIT.limitMs && waited <= f.exports.STARTED_TARGET_ADDRESS_WAIT.limitMs + 2000, `waited ${waited} ms`);
  assert.deepEqual(f.acls['ye-grant-app-sonarr-to-prowlarr'].egress, []);
});

test('several connections waiting for one started target that gets no address wait for it once in a pass', async () => {
  const f = fixture({ sourceExists: true, stopped: ['app-prowlarr'], consumers: ['app-radarr', 'app-lidarr'] });
  (f.target as { address: string | null }).address = null;
  for (const consumer of ['app-sonarr', 'app-radarr', 'app-lidarr']) {
    assert.equal(await f.exports.grantBridgeAccess(consumer, 'prowlarr', 'app-prowlarr'), 'active');
  }
  f.stopped.delete('app-prowlarr');
  const limit = f.exports.STARTED_TARGET_ADDRESS_WAIT.limitMs;
  // One pass (refreshConnectionGrants shares the map): the first connection waits the bound, the others not again.
  const pass = new Map();
  let started = f.clock.now;
  for (const consumer of ['app-sonarr', 'app-radarr', 'app-lidarr']) {
    assert.equal((await f.exports.refreshBridgeAccess(consumer, 'prowlarr', 'app-prowlarr', pass)).aclChanged, false);
  }
  let waited = f.clock.now - started;
  assert.ok(waited >= limit && waited <= limit + 2000, `one pass waited ${waited} ms, not ${limit} ms once`);
  // The next pass waits once more (the lease may have come meanwhile), again only once.
  started = f.clock.now;
  const next = new Map();
  for (const consumer of ['app-sonarr', 'app-radarr', 'app-lidarr']) {
    await f.exports.refreshBridgeAccess(consumer, 'prowlarr', 'app-prowlarr', next);
  }
  waited = f.clock.now - started;
  assert.ok(waited >= limit && waited <= limit + 2000, `the next pass waited ${waited} ms`);
  // Once the lease comes, every waiting connection is pointed at it in one pass, with one wait at most.
  f.target.address = '10.76.0.9';
  const last = new Map();
  for (const consumer of ['app-sonarr', 'app-radarr', 'app-lidarr']) {
    assert.equal((await f.exports.refreshBridgeAccess(consumer, 'prowlarr', 'app-prowlarr', last)).aclChanged, true);
    assert.deepEqual(f.acls[`ye-grant-${consumer}-to-prowlarr`].egress.map((rule: any) => rule.destination), ['10.76.0.9/32']);
  }
});

test('the start of a target that gets no address holds its connection refresh once, not once per waiting connection', async () => {
  const f = fixture({ sourceExists: true, stopped: ['app-prowlarr'], consumers: ['app-radarr', 'app-lidarr'] });
  (f.target as { address: string | null }).address = null;
  const m = managerOver(f, { consumers: ['radarr', 'lidarr'] });
  for (const consumer of ['sonarr', 'radarr', 'lidarr']) await m.api.connectApps(consumer, 'prowlarr', 'settings');
  assert.equal(m.bridges().filter((bridge: any) => bridge.active).length, 3);
  // Prowlarr starts (apps/lifecycle.ts refreshes its connections) and its DHCP never answers.
  f.stopped.delete('app-prowlarr');
  const limit = f.exports.STARTED_TARGET_ADDRESS_WAIT.limitMs;
  const started = f.clock.now;
  assert.equal((await m.api.refreshConnectionGrants('prowlarr')).length, 0);
  const waited = f.clock.now - started;
  assert.ok(waited >= limit && waited <= limit + 2000, `the start waited ${waited} ms, not ${limit} ms once`);
});

test('youeye app connect sonarr prowlarr with prowlarr stopped and no lease: connected, wired once prowlarr starts, no error', async () => {
  const f = fixture({ sourceExists: true, stopped: ['app-prowlarr'] });
  (f.target as { address: string | null }).address = null;
  const m = managerOver(f);
  const result = await m.api.connectApps('sonarr', 'prowlarr', 'settings');
  const [stored] = m.bridges();
  assert.equal(stored.active, true);
  assert.equal(stored.accessMode, 'network');
  assert.ok(f.instances['app-sonarr'].devices['net-prowlarr'], 'the NIC is in place');
  assert.equal(result.setupFailed, undefined);
  // Prowlarr starts (apps/lifecycle.ts refreshes its connections): the ACL now lets Sonarr reach it.
  f.stopped.delete('app-prowlarr');
  f.target.address = '10.76.0.8';
  assert.equal((await m.api.refreshConnectionGrants('prowlarr')).length, 0);
  assert.deepEqual(f.acls['ye-grant-app-sonarr-to-prowlarr'].egress.map((rule: any) => rule.destination), ['10.76.0.8/32']);
});

test('a scoped connection to a stopped app is refused with "Start … first, then connect", a 409, and leaves nothing behind', async () => {
  const f = fixture({ sourceExists: true, stopped: ['app-prowlarr'] });
  const m = managerOver(f, { manifests: {
    sonarr: { metadata: { name: 'Sonarr' }, wants: [{ appId: 'prowlarr', proxy: { paths: ['/api/v1/indexer'] } }] },
    prowlarr: { metadata: { name: 'Prowlarr' } },
  } });
  m.files['app-sonarr:/etc/app-sonarr.env'] = 'YOUEYE_APP_TOKEN=fixture\n';
  await assert.rejects(m.api.connectApps('sonarr', 'prowlarr', 'settings'), (error: any) => {
    assert.equal(targetStopped.isConnectionTargetStopped(error), true, String(error?.stack ?? error));
    assert.equal(error.message, 'Start Prowlarr first, then connect');
    return true;
  });
  assert.equal(m.bridges()[0].active, false);
  assert.equal(f.instances['app-sonarr'].devices['net-prowlarr'], undefined);
  const { lifecycleBusyResponse } = await import('../src/lib/http/lifecycle-busy');
  const response = lifecycleBusyResponse(new targetStopped.ConnectionTargetStoppedError('Prowlarr'));
  assert.equal(response?.status, 409);
  assert.deepEqual(await response?.json(), { error: 'Start Prowlarr first, then connect', code: 'connection-target-stopped' });
});

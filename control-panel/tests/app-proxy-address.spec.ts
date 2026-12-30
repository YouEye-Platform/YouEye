// Run: node --import tsx --test tests/app-proxy-address.spec.ts
// ${app.proxy_address}: the one address Caddy has on an app's own network, fixed and proved before it is rendered.
// The real app-network.ts and Caddy NIC code over a small fake Incus: a bridge with a DHCP server, and Caddy's NIC on it.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as ipam from '../src/lib/incus/app-network-ipam';
import * as equality from '../src/lib/incus/config-equality';
import * as caddy from '../src/lib/incus/app-network-caddy-nic';
import * as nicIpv6 from '../src/lib/incus/nic-ipv6';
import * as connectionNic from '../src/lib/incus/connection-nic';
import * as keptReads from '../src/lib/incus/kept-reads';
import * as deviceMergePatch from '../src/lib/incus/device-merge-patch';
import * as containerOrder from '../src/lib/apps/container-order';
import * as variables from '../src/lib/market/variables';
import * as registry from '../src/lib/market/app-format/variables';
import { sensitivitySafeInstallError } from '../src/lib/market/install-tracker';
import { loadSource, withRealOperations } from './fixtures/update-provider-harness';

const require = createRequire(import.meta.url);
const APP = 'opencodex';
const TAG = 'user.youeye.proxy_address';
const IF = caddy.planCaddyAppNIC(APP, 'yeapp1', {}).device.name;
const APP_MAC = '00:16:3e:00:00:01';

type Lease = { address: string; hwaddr: string; type?: string };

function box(options: { active?: boolean } = {}) {
  const lease = { appId: APP, bridgeId: 1, bridgeName: 'yeapp1', cidr: '10.76.0.32/27', gateway: '10.76.0.33',
    state: options.active === false ? 'reserved' : 'active', operationId: 'operation' };
  const network = { name: 'yeapp1', config: { 'ipv4.address': '10.76.0.33/27', 'raw.dnsmasq': 'server=192.0.2.14',
    'user.youeye.kind': 'app-network', 'user.youeye.app_id': APP, 'user.youeye.cidr': lease.cidr,
    'user.youeye.operation_id': lease.operationId } as Record<string, string> };
  const instances: Record<string, any> = {
    'youeye-control': { devices: { 'youeye-host-ipv4-routes': { type: 'disk', source: '/proc/net/route', path: '/host/proc/net/route', readonly: 'true' } } },
    'youeye-ui': { devices: {} },
    'youeye-caddy': { status: 'Running', config: {}, devices: {} },
    [`app-${APP}`]: { status: 'Running', config: {}, devices: { eth0: { type: 'nic', network: 'yeapp1', name: 'eth0' } } },
  };
  const leases: Lease[] = [{ address: '10.76.0.34', hwaddr: APP_MAC }];
  /** What Caddy's interface holds; its address when `silent`: none, whatever it asks. */
  const world = { held: [] as string[], silent: false, macs: 0, scripts: [] as string[], stopped: [] as string[], issues: [] as any[],
    refuse: undefined as undefined | ((method: string, url: string) => boolean), wrongAnswer: undefined as string | undefined, waits: 0,
    onWait: undefined as undefined | (() => void), afterRead: undefined as undefined | ((name: string) => void) };
  const writes: string[] = [];
  const acls: Record<string, any> = {};
  const ok = (metadata: unknown) => ({ type: 'sync', status_code: 200, metadata: structuredClone(metadata) });
  const mac = () => instances['youeye-caddy'].config[`volatile.net-${APP}.hwaddr`] as string | undefined;
  const setDevices = (name: string, devices: Record<string, any>) => {
    const instance = instances[name];
    const before = instance.devices[`net-${APP}`];
    instance.devices = structuredClone(devices);
    const nic = instance.devices[`net-${APP}`];
    if (name !== 'youeye-caddy') return;
    if (!nic) {
      // Incus drops a removed NIC's lease and MAC address.
      const gone = mac();
      for (let i = leases.length - 1; i >= 0; i -= 1) if (leases[i].hwaddr === gone) leases.splice(i, 1);
      delete instance.config[`volatile.net-${APP}.hwaddr`];
      world.held = [];
    } else if (!before) {
      instance.config[`volatile.net-${APP}.hwaddr`] = `00:16:3e:ca:dd:0${++world.macs}`;
      world.held = [];
    }
  };
  const incusRequest = async (method: string, url: string, body?: any, options?: { etag?: boolean; ifMatch?: string }) => {
    if (method !== 'GET') writes.push(`${method} ${url}`);
    if (world.refuse?.(method, url)) return { type: 'error', status_code: 400, error_code: 400, error: 'refused' };
    if (url === '/1.0/networks') return ok(['/1.0/networks/yeapp1']);
    if (url === '/1.0/networks/yeapp1') {
      if (method === 'PATCH') Object.assign(network.config, body.config);
      return ok(network);
    }
    if (url === '/1.0/networks/yeapp1/leases') {
      const pinned = instances['youeye-caddy'].devices[`net-${APP}`]?.['ipv4.address'];
      return ok([{ address: '10.76.0.33', hwaddr: '', type: 'gateway' }, ...leases,
        ...(pinned ? [{ address: pinned, hwaddr: mac(), type: 'static' }] : [])]);
    }
    if (url === '/1.0/network-acls' && method === 'POST') { acls[body.name] = structuredClone(body); return ok({}); }
    if (url.startsWith('/1.0/network-acls/')) {
      const name = url.split('/').pop()!;
      if (method === 'PUT') acls[name] = structuredClone(body);
      return acls[name] ? ok(acls[name]) : { type: 'error', status_code: 404, error_code: 404 };
    }
    if (url === '/1.0/instances/youeye-caddy/state') {
      const nic = instances['youeye-caddy'].devices[`net-${APP}`];
      return ok({ status: instances['youeye-caddy'].status, network: nic ? { [IF]: { state: 'up',
        addresses: [{ family: 'inet6', address: 'fe80::1' }, ...world.held.map((address) => ({ family: 'inet', address }))] } } : {} });
    }
    const name = url.split('/')[3];
    if (instances[name]) {
      // As Incus: a PATCH merges by device, a PUT replaces them all and is refused when the instance changed since.
      const etag = () => JSON.stringify(instances[name].devices);
      if (method === 'PUT' && options?.ifMatch && options.ifMatch !== etag()) {
        return { type: 'error', status_code: 412, error_code: 412, error: 'ETag does not match' };
      }
      if (method === 'PATCH') setDevices(name, { ...instances[name].devices, ...body.devices });
      if (method === 'PUT') setDevices(name, body.devices);
      const answer = { ...ok(instances[name]), ...(options?.etag ? { etag: etag() } : {}) };
      if (method === 'GET') world.afterRead?.(name);
      return answer;
    }
    return { type: 'error', status_code: 404, error_code: 404, error: 'Instance not found' };
  };
  // Caddy's DHCP client: the NIC's fixed address unless the bridge gave it to another container, else a free one.
  const execShell = async (container: string, script: string) => {
    assert.equal(container, 'youeye-caddy');
    if (!script.includes('udhcpc -i "$IF" -s')) return { exitCode: 0, stdout: '' };
    world.scripts.push(script);
    if (world.silent) return { exitCode: 6, stdout: '' };
    const wanted = instances['youeye-caddy'].devices[`net-${APP}`]['ipv4.address'];
    const taken = (address: string) => leases.some((one) => one.address === address && one.hwaddr !== mac());
    const address = world.wrongAnswer ?? (wanted && !taken(wanted) ? wanted : ['10.76.0.35', '10.76.0.36'].find((one) => !taken(one))!);
    leases.push({ address, hwaddr: mac()! });
    world.held = [address];
    return { exitCode: 0, stdout: '' };
  };
  const mocks: Record<string, any> = {
    './server': { incusRequest, execShell },
    './config-equality': equality, './app-network-caddy-nic': caddy, './connection-nic': connectionNic, './kept-reads': keptReads,
    './device-merge-patch': deviceMergePatch,
    './nic-ipv6': { ...nicIpv6, nicIpv6Gate: async () => ({ allowed: false, noIpv6Networks: new Set<string>() }) },
    './instance-round': { listInstancesByName: async () => new Map(Object.entries(structuredClone(instances)).map(([name, record]) => [name, { name, ...record }])) },
    './snapshot': { stopTimeoutSec: () => 1, stopContainerOrForce: async (name: string) => { world.stopped.push(name); instances[name].status = 'Stopped'; } },
    './static-ips': { getSystemStaticIP: async (name: string) => name === 'youeye-pihole' ? '192.0.2.14' : '192.0.2.11', getSubnetBase: async () => '192.0.2' },
    './container-ip': {},
    'fs/promises': { readFile: async (file: string) => file.endsWith('route') ? 'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n' : '{}' },
    yaml: { parse: JSON.parse },
    './app-network-ipam': { ...ipam, readIpamState: async () => structuredClone({ leases: [lease] }),
      withAppNetworkOperationLock: async (_app: string, _operation: string, work: () => Promise<unknown>) => work() },
    '@/lib/apps/container-order': containerOrder,
    '@/lib/market/update-admission': { AppLifecycleAdmissionError: class extends Error {}, withAppLifecycle: async (_app: string, work: () => Promise<unknown>) => work() },
    '@/lib/health/issues': { resolveIssue: async () => {}, observeIssue: async (issue: any) => { world.issues.push(issue); } },
    '@/lib/identity/location': { CONTROL_CONTAINER: 'youeye-control', IDENTITY_CONTAINER: 'youeye-id', IDENTITY_PORT: 3001, identityContainer: async () => 'youeye-control' },
    '@/lib/market/install-tracker': { describeErrorChainForLog: String },
    '../market/install-tracker': { getAllActiveInstalls: () => [], isInterruptedInstallCleanupPending: () => false },
    '../market/app-prober': { shouldSuppressAppRecovery: () => false },
    '../apps/box-names-dns': { readBoxNameAddresses: async () => [] },
    '../market/metadata': { readInstallMetadata: async () => ({ appId: APP, lifecycleState: 'active', databaseMode: 'none', hasSSO: false,
      containers: [{ name: 'main', containerName: `app-${APP}`, type: 'oci' }] }) },
  };
  let clock = 1_000_000;
  const network_ = loadSource('lib/incus/app-network.ts', withRealOperations((name: string) => {
    if (name in mocks) return mocks[name];
    return ['crypto', 'path', 'node:async_hooks'].includes(name) ? require(name) : {};
  }), {
    console: { log() {}, warn() {}, error() {} },
    // The waits pass at once, on a clock of their own.
    Date: class extends Date { static now() { return clock; } },
    setTimeout: (work: () => void, ms = 0) => { clock += ms; world.waits += 1; world.onWait?.(); queueMicrotask(work); return 0; },
    process: { env: {} },
  });
  return { network, instances, leases, world, writes, lease, mac,
    nic: () => instances['youeye-caddy'].devices[`net-${APP}`] as Record<string, string> | undefined,
    reserve: () => network_.reserveAppProxyAddress(APP) as Promise<string>,
    proved: () => network_.provedAppProxyAddress(APP) as Promise<string | null>,
    add: () => network_.addCaddyToAppNetwork(APP) as Promise<void>,
    remove: () => network_.removeCaddyFromAppNetwork(APP) as Promise<void>,
    pass: () => network_.reconcileAppNetworks() as Promise<{ unresolved: string[] }>,
    /** Caddy joined the network as for every app without the variable: an address the DHCP server chose. */
    async joinedBefore() { await network_.addCaddyToAppNetwork(APP); writes.length = 0; world.scripts.length = 0; },
  };
}

test('an install: Caddy joins the empty network at a fixed address, recorded on the bridge, before anything is rendered', async () => {
  const f = box({ active: false });
  assert.equal(await f.proved(), null, 'nothing to render before it is made');
  assert.equal(await f.reserve(), '10.76.0.62', 'the highest host: the DHCP server starts at the lowest');
  assert.equal(f.nic()!['ipv4.address'], '10.76.0.62');
  assert.equal(f.nic()!.network, 'yeapp1');
  assert.equal(f.nic()!['security.acls'], caddy.CADDY_APP_ACL, 'the ingress rules stay');
  assert.equal(f.network.config[TAG], '10.76.0.62');
  assert.deepEqual(f.world.held, ['10.76.0.62']);
  assert.equal(await f.proved(), '10.76.0.62');
  // Recorded first: a run that is cut off after it is finished by the network pass.
  assert.ok(f.writes.indexOf('PATCH /1.0/networks/yeapp1') < f.writes.indexOf('PATCH /1.0/instances/youeye-caddy'));
  // The install's own later step (Step 6b) finds it in place.
  f.writes.length = 0;
  await f.add();
  assert.deepEqual(f.writes, []);
});

test('an app without the variable: the NIC has no fixed address and the bridge no record', async () => {
  const f = box();
  await f.add();
  assert.equal(f.nic()!['ipv4.address'], undefined);
  assert.equal(f.network.config[TAG], undefined);
  assert.deepEqual(f.world.held, ['10.76.0.35']);
  assert.equal(await f.proved(), null);
});

test('an installed app adopts it: the address Caddy has already becomes the fixed one, with no reconnect', async () => {
  const f = box();
  await f.joinedBefore();
  assert.equal(await f.reserve(), '10.76.0.35');
  assert.deepEqual(f.world.held, ['10.76.0.35']);
  assert.deepEqual(f.world.scripts, [], 'the DHCP client is left alone');
  assert.deepEqual(f.writes.filter((write) => write.includes('youeye-caddy')), ['PATCH /1.0/instances/youeye-caddy']);
  // Again (the next update): nothing to do.
  f.writes.length = 0;
  assert.equal(await f.reserve(), '10.76.0.35');
  assert.deepEqual(f.writes, []);
});

test('the network pass keeps it: no write when all is well, the same address again when the NIC lost it', async () => {
  const f = box();
  await f.reserve();
  await f.pass();
  f.writes.length = 0;
  assert.deepEqual((await f.pass()).unresolved, []);
  assert.deepEqual(f.writes, []);
  // An older Control Panel drops the fixed address and knows nothing of the record; the bridge keeps it.
  delete f.nic()!['ipv4.address'];
  assert.equal(await f.proved(), null, 'not rendered while it is not fixed');
  assert.deepEqual((await f.pass()).unresolved, []);
  assert.equal(await f.proved(), '10.76.0.62');
  assert.deepEqual(f.world.stopped, []);
});

test('Caddy holds another address than the recorded one: its NIC is plugged in anew and gets the recorded one', async () => {
  const f = box();
  await f.reserve();
  const old = f.mac();
  delete f.nic()!['ipv4.address'];
  f.world.held = ['10.76.0.40'];
  f.leases.splice(1, f.leases.length, { address: '10.76.0.40', hwaddr: old! });
  assert.deepEqual((await f.pass()).unresolved, []);
  assert.deepEqual(f.world.held, ['10.76.0.62']);
  assert.ok(!f.leases.some((lease) => lease.address === '10.76.0.40'), 'the former address is given back');
  assert.equal(await f.proved(), '10.76.0.62');
});

test('the recorded address went to another container: it never moves, the app waits until YouEye has it back', async () => {
  const f = box();
  await f.reserve();
  await f.remove();
  const other = { address: '10.76.0.62', hwaddr: '00:16:3e:00:00:09' };
  f.leases.push(other);
  f.writes.length = 0;
  // An update is refused before anything is written: undone, the installed release would trust that container for good.
  await assert.rejects(f.reserve(), /another container on the app's network has its address 10\.76\.0\.62\. YouEye takes it back by itself once/);
  assert.deepEqual(f.writes, []);
  assert.equal(f.network.config[TAG], '10.76.0.62');
  // An app that trusts another container's address does not keep running.
  assert.equal((await f.pass()).unresolved.length, 1);
  assert.deepEqual(f.world.stopped, [`app-${APP}`]);
  assert.equal(f.world.issues.at(-1).severity, 'critical');
  assert.equal(f.nic()!['ipv4.address'], '10.76.0.62', 'fixed for Caddy meanwhile, so the bridge does not renew it for the other one');
  assert.equal(await f.proved(), null, 'fixed, but not rendered while another container holds it');
  // That container gave it up.
  f.leases.splice(f.leases.indexOf(other), 1);
  assert.equal(await f.reserve(), '10.76.0.62');
  assert.equal(await f.proved(), '10.76.0.62');
  assert.deepEqual((await f.pass()).unresolved, []);
});

test('an address that cannot be proved is refused with what to do, and never rendered', async () => {
  const refused = async (prepare: (f: ReturnType<typeof box>) => void | Promise<void>, reason: RegExp, proved: string | null = null,
    advice = /Check that the reverse proxy runs \(Settings → System → Services\), then try again\.$/) => {
    const f = box();
    await prepare(f);
    await assert.rejects(f.reserve(), (error: any) => {
      assert.equal(error.code, 'proxy-address-unavailable');
      assert.match(error.message, reason);
      assert.match(error.message, advice);
      assert.equal(sensitivitySafeInstallError(new Error('install failed', { cause: error })), error.message, 'the install shows it whole');
      return true;
    });
    assert.equal(await f.proved(), proved);
    return f;
  };
  // Not running: waited for, for a bounded time, and nothing is written.
  const stopped = await refused((f) => { f.instances['youeye-caddy'].status = 'Stopped'; }, /the reverse proxy is not running/);
  assert.equal(stopped.world.waits, 15);
  assert.deepEqual(stopped.writes, []);
  // No address at all, after the one retry. (Its fixed address is reserved, so a render may name it: nobody else gets it.)
  const silent = await refused((f) => { f.world.silent = true; }, /did not come up with an address/, '10.76.0.62');
  assert.equal(silent.world.scripts.length, 2);
  // Another address than the reserved one.
  await refused((f) => { f.world.wrongAnswer = '10.76.0.50'; }, /did not come up with an address/, '10.76.0.62');
  // Two addresses on the interface.
  await refused(async (f) => { await f.joinedBefore(); f.world.held = ['10.76.0.35', '10.76.0.50']; f.world.wrongAnswer = '10.76.0.50'; },
    /did not come up with an address/, '10.76.0.35');
  // The NIC of this app sits on another bridge, or under another name: nothing is written.
  for (const change of [{ network: 'yeapp9' }, { name: 'eth-other' }]) {
    const wrong = await refused(async (f) => { await f.joinedBefore(); Object.assign(f.nic()!, change); },
      /YouEye could not read or change the app's network/, null, /Try again in a few minutes\.$/);
    assert.deepEqual(wrong.writes, []);
  }
  // Incus refuses the fixed address.
  await refused((f) => { f.world.refuse = (method, url) => method === 'PATCH' && url.endsWith('/youeye-caddy'); }, /could not be confirmed/);
  // The bridge is not this app's.
  const foreign = box();
  foreign.network.config['user.youeye.operation_id'] = 'other';
  await assert.rejects(foreign.reserve(), /does not match lease/);
  await assert.rejects(foreign.proved(), /does not match lease/);
  assert.deepEqual(foreign.writes, []);
});

test('a Caddy that is just starting is waited for', async () => {
  const f = box();
  f.instances['youeye-caddy'].status = 'Stopped';
  f.world.onWait = () => { if (f.world.waits === 3) f.instances['youeye-caddy'].status = 'Running'; };
  assert.equal(await f.reserve(), '10.76.0.62');
});

test('a tag that is no host of the network, or an unfixed NIC, gives no address', async () => {
  for (const address of ['10.76.0.33', '10.76.0.63', '10.76.0.70', '198.51.100.7', '10.76.0.32/27', '0.0.0.0/0']) {
    const f = box();
    await f.reserve();
    f.network.config[TAG] = address;
    f.nic()!['ipv4.address'] = address;
    assert.equal(await f.proved(), null, address);
    // The next update puts it right.
    if (!address.includes('/')) assert.match(await f.reserve(), /^10\.76\.0\.\d+$/);
  }
});

test('the choice: known addresses first, never one that is taken, outside or the gateway', () => {
  const network = { cidr: '10.76.0.32/27', gateway: '10.76.0.33' };
  const choose = (known: (string | null)[], leases: Lease[] = []) => caddy.chooseCaddyAppAddress(network, 'AA:BB', known, leases);
  assert.equal(choose([null, '10.76.0.40', '10.76.0.41']), '10.76.0.40');
  assert.equal(choose(['10.76.0.40', '10.76.0.41'], [{ address: '10.76.0.40', hwaddr: 'cc' }]), '10.76.0.41');
  assert.equal(choose(['10.76.0.40'], [{ address: '10.76.0.40', hwaddr: 'aa:bb' }]), '10.76.0.40', 'its own lease');
  assert.equal(choose(['10.76.0.33', '10.77.0.1', 'nonsense'], [{ address: '10.76.0.62', hwaddr: 'cc' }]), '10.76.0.61');
  assert.throws(() => choose([], Array.from({ length: 30 }, (_, i) => ({ address: `10.76.0.${33 + i}`, hwaddr: `m${i}` }))), /no free address/);
});

test('the variable renders only in an app that uses it, and says why when it has no value', async () => {
  let asked = 0;
  let address: string | null = '10.76.0.62';
  const env = loadSource('lib/market/platform-env.ts', (name) => {
    if (name === '@/lib/updates/auto-settings') return { readPlatformTimezone: async () => 'UTC', timezoneWriteCount: () => 0 };
    if (name === '@/lib/settings') return { settingsService: { getAll: async () => ({ domain: 'box.example' }) } };
    if (name === '@/lib/releases/installed-release') return { installedRelease: async () => ({ version: '0.14.0' }) };
    if (name === './engine-helpers') return { getContainerName: (appId: string) => `app-${appId}` };
    if (name === '@/lib/identity/provider') return { getIdentityProviderConfig: async () => ({ name: 'ID', externalUrl: 'https://id.box.example', internalUrl: 'http://id' }) };
    if (name === '@/lib/identity/issuer') return { getAppInternalIdentityBase: () => null };
    if (name === './app-format/variables') return registry;
    if (name === './variables') return variables;
    if (name === '@/lib/incus/app-network') return { getAppBridgeGatewayIP: async () => '10.76.0.33',
      recordedAppNetwork: async () => ({ cidr: '10.76.0.32/27' }), provedAppProxyAddress: async () => { asked += 1; return address; } };
    return {};
  });
  const config = { appId: APP, subdomain: 'opencodex', domain: 'box.example' };
  const manifest = (environment: Record<string, string>, more: object = {}) => ({ metadata: { name: 'OpenCodex' },
    containers: [{ name: 'main', primary: true, port: 10100, environment }], configFiles: [], setups: [], ...more });
  const render = async (template: string, m: object, bridge = true) =>
    variables.resolveVariables(template, await env.buildCanonicalContext(m, config, undefined, undefined, undefined, bridge));
  const uses = manifest({ PEER: '${app.proxy_address}', ORIGIN: '${app.url}' });
  assert.equal(await render('${app.proxy_address} ${app.url}', uses), '10.76.0.62 https://opencodex.box.example');
  assert.equal(asked, 1);
  const plain = manifest({ PEER: '${app.network_cidr}' });
  assert.equal(await render('${app.network_cidr}', plain), '10.76.0.32/27');
  assert.equal(asked, 1, 'no extra look for an app without it');
  address = null;
  const reason = /Unresolved variable: \$\{app\.proxy_address\}: the address of YouEye's reverse proxy on the app network is not confirmed/;
  await assert.rejects(render('${app.proxy_address}', uses), reason);
  address = '10.76.0.62';
  await assert.rejects(render('${app.proxy_address}', uses, false), reason, 'no app network');
  // The main container's env at install, and what turning AI on renders, never keep the name as text.
  assert.throws(() => env.resolveEnvMapping({ PEER: '${app.proxy_address}' }, { app: {} }), reason);
  assert.deepEqual({ ...env.resolveEnvMapping({ PEER: '${app.proxy_address}' }, { app: { proxy_address: '10.76.0.62' } }) }, { PEER: '10.76.0.62' });
  // Not in a setup file: a restore gets a new address and does not run the install setup again.
  const scope = { sidecars: new Map(), database: false, sso: false, smtp: false, ai: false, exec: false };
  assert.equal(registry.checkVariable('app.proxy_address', scope), null);
  assert.match(registry.checkVariable('app.proxy_address', { ...scope, setupFor: 'install' })!, /not available in setup files/);
  // In a file, a command or a sidecar too; not in a description.
  assert.equal(registry.usesProxyAddress(manifest({}, { configFiles: [{ template: 'trust=${app.proxy_address}' }] }) as never), true);
  assert.equal(registry.usesProxyAddress(manifest({}, { metadata: { description: '${app.proxy_address}' } }) as never), false);
});

test('an install and an update make it before the first render; kept files that use the network are written again', () => {
  const engine = readFileSync('src/lib/market/engine.ts', 'utf8');
  const installing = engine.slice(engine.indexOf('async function installAppLocked'));
  const reserve = installing.indexOf('await reserveAppProxyAddress(appId)');
  assert.ok(reserve > 0 && reserve < installing.indexOf('const ctx = await buildCanonicalContext('));
  assert.match(installing, /if \(appBridgeName && usesProxyAddress\(manifest\)\) \{/);
  assert.match(installing.slice(reserve, reserve + 700), /await rollbackInstall\(rollbackCtx, onEvent, totalSteps\);\s*throw err;/);
  assert.match(engine, /usesVariable\(item\.template, APP_NETWORK_VARIABLES\)/);
  assert.match(engine, /usesNotify\(item\.template\)/);
  assert.deepEqual(['a=${notify.url}', 'a=${ notify.token }', 'a=${input.notify}', 'notify.url', undefined].map(registry.usesNotify),
    [true, true, false, false, false]);
  assert.ok(registry.usesVariable('trusted=${app.proxy_address}', registry.APP_NETWORK_VARIABLES));
  assert.ok(registry.usesVariable('trusted=${app.network_cidr}', registry.APP_NETWORK_VARIABLES));
  assert.ok(!registry.usesVariable('url=${app.url}', registry.APP_NETWORK_VARIABLES));
  const updater = readFileSync('src/lib/market/updater.ts', 'utf8');
  const updating = updater.indexOf('await reserveAppProxyAddress(appId)');
  assert.ok(updating > 0 && updating < updater.indexOf('let ctx = await buildCanonicalContext('));
  assert.ok(updating < updater.indexOf('await prepareIncusAppUpdate(originalInstallMeta, manifest)'), 'before the update changes anything');
});

test('two apps change Caddy at once: neither undoes the other', async () => {
  const other = (id: string) => ({ type: 'nic', network: `yeapp${id}`, name: `eth-${id}` });
  /** After read number `at` of Caddy, another app's network goes and one more comes. */
  const meanwhile = (f: ReturnType<typeof box>, at: number) => {
    const caddyDevices = f.instances['youeye-caddy'].devices;
    caddyDevices['net-leaving'] = other('7');
    let reads = 0;
    f.world.afterRead = (name) => {
      if (name !== 'youeye-caddy' || ++reads !== at) return;
      const devices = f.instances['youeye-caddy'].devices;
      delete devices['net-leaving'];
      devices['net-coming'] = other('8');
    };
    return () => { assert.ok(reads >= at, 'it happened between a read and the write'); f.world.afterRead = undefined; };
  };
  const rest = (f: ReturnType<typeof box>) => Object.keys(f.instances['youeye-caddy'].devices).filter((name) => name !== `net-${APP}`);

  const joining = box();
  const joined = meanwhile(joining, 1);
  await joining.add();
  joined();
  assert.ok(joining.nic());
  assert.deepEqual(rest(joining), ['net-coming']);

  // Read 1 finds the NIC, read 2 is the one the write is made from.
  for (const at of [1, 2]) {
    const leaving = box();
    await leaving.add();
    const left = meanwhile(leaving, at);
    await leaving.remove();
    left();
    assert.equal(leaving.nic(), undefined);
    assert.deepEqual(rest(leaving), ['net-coming'], `after read ${at}`);
  }
});

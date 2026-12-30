import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getContainerIP, hostSideNICAddress } from '../src/lib/incus/container-ip';
import { waitForIncusReady, safeIncusFailure } from '../src/lib/incus/readiness';
import { isUsableIPv4 } from '../src/lib/incus/ipv4';
import { runStartupReconciliation } from '../src/lib/incus/startup-reconciliation';
import { getConfig, setConfig, verifyManagedProxy, reconcileManagedRoutes, resolveCaddyUpstream, type ManagedRouteDependencies } from '../src/lib/caddy/client';
import type { CaddyConfig } from '../src/lib/caddy/types';
import { recordSetupRouteResult } from '../src/lib/caddy/setup-result';

async function withIncus(
  respond: (path: string) => unknown,
  run: () => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'managed-incus-'));
  const socket = join(dir, 'incus.sock');
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    const response = respond(req.url ?? '');
    res.end(Buffer.isBuffer(response) ? response : JSON.stringify(response));
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  const previousSocket = process.env.INCUS_SOCKET;
  const previousHTTPS = process.env.INCUS_HTTPS_URL;
  process.env.INCUS_SOCKET = socket;
  delete process.env.INCUS_HTTPS_URL;
  try {
    await run();
  } finally {
    if (previousSocket === undefined) delete process.env.INCUS_SOCKET;
    else process.env.INCUS_SOCKET = previousSocket;
    if (previousHTTPS === undefined) delete process.env.INCUS_HTTPS_URL;
    else process.env.INCUS_HTTPS_URL = previousHTTPS;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
}

test('readiness rejects an untrusted API and recovers when configured transport becomes trusted', async () => {
  let probes = 0;
  await withIncus(() => ({ type: 'sync', metadata: { auth: ++probes < 3 ? 'untrusted' : 'trusted' } }), async () => {
    await waitForIncusReady({ timeoutMs: 200, retryMs: 1 });
  });
  assert.equal(probes, 3);
});

test('readiness exhaustion is bounded and redacts credential-bearing errors', async () => {
  const start = Date.now();
  await assert.rejects(waitForIncusReady({ timeoutMs: 25, retryMs: 1 }, async () => {
    throw new Error('ECONNREFUSED https://user:private-password@invalid/');
  }), /readiness exhausted \(ECONNREFUSED\)/);
  assert.ok(Date.now() - start < 500);
  assert.equal(safeIncusFailure(new Error('Bearer private-token')), 'API_UNAVAILABLE_OR_INVALID_RESPONSE');
});

test('a probe that never responds cannot defeat the readiness deadline', async () => {
  await assert.rejects(
    waitForIncusReady({ timeoutMs: 20, retryMs: 1 }, () => new Promise(() => {})),
    /readiness exhausted \(TIMEOUT\)/,
  );
});

test('managed discovery never falls back to DNS when both static and live queries fail', async () => {
  let calls = 0;
  await withIncus(() => {
    calls++;
    return { type: 'error', metadata: {}, error: 'private response body' };
  }, async () => {
    await assert.rejects(resolveCaddyUpstream('youeye-control.youeye'), /IPv4 discovery failed/);
    assert.equal(calls, 2);
    assert.equal(await resolveCaddyUpstream('service.example.com'), 'service.example.com');
    await assert.rejects(resolveCaddyUpstream('YOUEYE-CONTROL.YOUEYE.'), /IPv4 discovery failed/);
    assert.equal(await resolveCaddyUpstream('10.45.18.99'), '10.45.18.99');
  });
});

function hostSideIncus(input: {
  status?: string;
  devices?: Record<string, Record<string, string>>;
  leases?: Array<{ address: string; hwaddr: string; type?: string }>;
  staticSubnet?: string;
}, paths: string[] = []) {
  return (path: string) => {
    paths.push(path);
    if (path === '/1.0/networks/incusbr0') {
      return { type: 'sync', metadata: { config: { 'ipv4.address': input.staticSubnet ?? '999.12.1.1/24' } } };
    }
    if (path.endsWith('/leases')) return { type: 'sync', metadata: input.leases ?? [] };
    if (path.endsWith('/state')) {
      // A container's own report: never consulted.
      return { type: 'sync', metadata: { network: { eth0: { addresses: [{ family: 'inet', scope: 'global', address: '10.45.18.13' }] } } } };
    }
    return { type: 'sync', metadata: {
      status: input.status ?? 'Running',
      config: { 'volatile.eth0.hwaddr': '10:66:6A:00:00:01', 'volatile.net-peer.hwaddr': '10:66:6a:00:00:02' },
      expanded_devices: input.devices ?? { eth0: { type: 'nic', network: 'yeapp1', name: 'eth0' } },
    } };
  };
}

test('an app container address comes from its NIC lease, never from what the container reports', async () => {
  const paths: string[] = [];
  await withIncus(hostSideIncus({ leases: [
    { address: '10.76.0.40', hwaddr: '10:66:6a:00:00:99' },
    { address: '10.76.0.34', hwaddr: '10:66:6a:00:00:01', type: 'dynamic' },
  ] }, paths), async () => {
    assert.equal(await getContainerIP('app-one', { required: true }), '10.76.0.34');
    assert.deepEqual(await hostSideNICAddress('app-one'), { network: 'yeapp1', address: '10.76.0.34' });
    assert.equal(await resolveCaddyUpstream('app-one.youeye'), '10.76.0.34');
  });
  assert.equal(paths.some((path) => path.endsWith('/state')), false);
  assert.ok(paths.includes('/1.0/networks/yeapp1/leases'));
});

test('a fixed NIC address wins; a hot-plugged NIC is found by its interface name', async () => {
  await withIncus(hostSideIncus({ devices: {
    eth0: { type: 'nic', network: 'yeapp1', name: 'eth0', 'ipv4.address': '10.76.0.35' },
    'net-peer': { type: 'nic', network: 'yeapp2', name: 'eth-peer' },
  }, leases: [{ address: '10.76.0.66', hwaddr: '10:66:6a:00:00:02' }] }), async () => {
    assert.equal(await getContainerIP('app-one'), '10.76.0.35');
    assert.deepEqual(await hostSideNICAddress('app-one', 'eth-peer'), { network: 'yeapp2', address: '10.76.0.66' });
    assert.equal(await hostSideNICAddress('app-one', 'eth9'), null);
  });
});

test('a stopped container, a missing lease or an ambiguous lease gives no address', async () => {
  await withIncus(hostSideIncus({ status: 'Stopped', leases: [{ address: '10.76.0.34', hwaddr: '10:66:6a:00:00:01' }] }), async () => {
    assert.equal(await getContainerIP('app-one'), null);
    assert.deepEqual(await hostSideNICAddress('app-one', 'eth0', { allowStopped: true }), { network: 'yeapp1', address: '10.76.0.34' });
  });
  await withIncus(hostSideIncus({ leases: [] }), async () => {
    assert.equal(await getContainerIP('app-one'), null);
    await assert.rejects(getContainerIP('app-one', { required: true }), /IPv4 discovery failed/);
  });
  await withIncus(hostSideIncus({ leases: [
    { address: '10.76.0.34', hwaddr: '10:66:6a:00:00:01' },
    { address: '10.76.0.36', hwaddr: '10:66:6a:00:00:01' },
  ] }), async () => {
    assert.equal(await getContainerIP('app-one'), null);
  });
});

test('valid static discovery computes an installation-specific IPv4 without a live-state lookup', async () => {
  const paths: string[] = [];
  await withIncus((path) => {
    paths.push(path);
    return { type: 'sync', metadata: { config: { 'ipv4.address': '10.45.18.1/24' } } };
  }, async () => {
    assert.equal(await getContainerIP('youeye-control', { required: true }), '10.45.18.16');
  });
  assert.deepEqual(paths, ['/1.0/networks/incusbr0']);
});

test('unusable lease addresses fail strictly while optional discovery remains nullable', async () => {
  await withIncus(hostSideIncus({ leases: [{ address: '169.254.1.2', hwaddr: '10:66:6a:00:00:01' }] }), async () => {
    assert.equal(await getContainerIP('app-invalid'), null);
    await assert.rejects(getContainerIP('app-invalid', { required: true }), /IPv4 discovery failed/);
  });
  for (const value of ['999.1.1.1', '127.0.0.1', '0.0.0.0', '169.254.1.1', '::1', '224.0.0.1']) {
    assert.equal(isUsableIPv4(value), false, value);
  }
});

function fixtureConfig(): CaddyConfig {
  return {
    admin: { listen: '0.0.0.0:2019', enforce_origin: false },
    apps: { http: { servers: { srv0: {
      listen: [':443'], tls_connection_policies: [{}],
      routes: [
        { '@id': 'security-header-strip', handle: [{ handler: 'headers', request: { delete: ['X-Youeye-Username'] } }] },
        { '@id': 'api-ping-route', match: [{ path: ['/api/ping'] }], handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: 'youeye-control.youeye:3000' }] }] },
        { '@id': 'existing-app', match: [{ host: ['app.example.test'] }], handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: '10.88.0.3:3000' }] }] },
        { '@id': 'owner-ordered-app', match: [{ host: ['app.example.test'], path: ['/long/specific/*'] }], handle: [{ handler: 'static_response', body: 'owner precedence' }] },
        { '@id': 'named-pointer', match: [{ host: ['ai.example.test'] }], handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: 'youeye-pointer.incus:4002' }] }] },
      ],
    } } } },
  };
}

function routeFixture() {
  let config = fixtureConfig();
  const writes: CaddyConfig[] = [];
  let verified = 0;
  const offsets: Record<string, number> = { 'youeye-control': 16, 'youeye-id': 18, 'youeye-pointer': 17, 'youeye-ui': 15, 'youeye-pihole': 14 };
  const dependencies: ManagedRouteDependencies = {
    ready: async () => {},
    resolve: async (name, port) => `10.45.18.${offsets[name]}:${port}`,
    read: async () => structuredClone(config),
    write: async (value) => { config = structuredClone(value); writes.push(structuredClone(value)); },
    verify: async () => { verified++; },
    pointerDeployed: async () => true,
    agentApi: async () => null,
    driveDav: async () => null,
    driveWeb: async () => null,
    deployed: async () => true,
  };
  return { dependencies, writes, read: () => config, verified: () => verified };
}

test('DNS-name dial repair is atomic, preserves unrelated routes and security ordering, and verifies no-op repairs', async () => {
  const fixture = routeFixture();
  const existing = structuredClone(fixture.read().apps!.http!.servers!.srv0.routes![2]);
  await reconcileManagedRoutes('example.test', fixture.dependencies);
  assert.equal(fixture.writes.length, 1);
  const routes = fixture.read().apps!.http!.servers!.srv0.routes!;
  assert.equal(routes[0]['@id'], 'security-header-strip');
  assert.equal(routes[1]['@id'], 'api-ping-route');
  // Unchanged but for the stream close delay every write gives a proxy (`applyProxyStreamCloseDelay`).
  assert.deepEqual(routes.find((route) => route['@id'] === 'existing-app'),
    { ...existing, handle: [{ ...existing.handle[0], stream_close_delay: '10m' }] });
  assert.ok(routes.findIndex((route) => route['@id'] === 'existing-app') < routes.findIndex((route) => route['@id'] === 'owner-ordered-app'));
  const settings = routes.find((route) => route['@id'] === 'control-settings-route')!;
  assert.deepEqual(settings.match, [{ host: ['example.test'], path: ['/settings', '/settings/*', '/onboarding'] }]);
  const support = routes.find((route) => route['@id'] === 'control-settings-support-route')!;
  assert.ok(support.match![0].path!.includes('/api/ai-proxy-test'));
  assert.deepEqual((support.match![0] as unknown as { header: unknown }).header, {
    Referer: ['*://example.test/settings*', '*://example.test/market*', '*://example.test/onboarding*'],
  });
  const assets = routes.find((route) => route['@id'] === 'control-pointer-assets-route')!;
  assert.deepEqual(assets.match, [{ host: ['example.test'], path: ['/api/pointer-ui/*'] }]);
  // Every route to the Control Panel's container rides out its restarts; app and Pointer routes do not.
  const retry = { try_duration: '10s', try_interval: '250ms' };
  // And every proxy keeps its streams through a reload, as every other write gives it (no write at the next start).
  const streams = { stream_close_delay: '10m' };
  assert.deepEqual(assets.handle, [{ handler: 'reverse_proxy', upstreams: [{ dial: '10.45.18.16:3000' }], load_balancing: retry, ...streams }]);
  assert.deepEqual(routes[1].handle, [{ handler: 'reverse_proxy', upstreams: [{ dial: '10.45.18.16:3000' }], load_balancing: retry, ...streams }],
    'the named ping route gets the address and the retry');
  assert.equal(JSON.stringify(routes).match(/"handler":"reverse_proxy"/g)?.length,
    JSON.stringify(routes).match(/"stream_close_delay":"10m"/g)?.length, 'on every proxy');
  assert.equal(JSON.stringify(routes.find((route) => route['@id'] === 'named-pointer')).includes('load_balancing'), false);
  const pointer = routes.find((route) => route['@id'] === 'pointer-inference-route')!;
  assert.deepEqual(pointer.match![0].path, ['/v1', '/v1/*', '/v1beta', '/v1beta/*']);
  assert.match(JSON.stringify(routes.find((route) => route['@id'] === 'named-pointer')), /10\.45\.18\.17:4002/);
  assert.doesNotMatch(JSON.stringify(routes), /youeye-(control|pointer)\.(youeye|incus):/);
  await reconcileManagedRoutes('example.test', fixture.dependencies);
  assert.equal(fixture.writes.length, 1, 'repeat repair must suppress no-op write');
  assert.equal(fixture.verified(), 2, 'no-op still requires proxy acceptance');
});

test("AI agents' apex route: youeye-api's address on any domain, with or without a YouEye Name; gone without an address", async () => {
  const fixture = routeFixture();
  await reconcileManagedRoutes('example.test', { ...fixture.dependencies, agentApi: async () => '10.45.18.19:3005' });
  let routes = fixture.read().apps!.http!.servers!.srv0.routes!;
  const agents = routes.find((route) => route['@id'] === 'youeye-api-route')!;
  assert.deepEqual(agents.match, [{ host: ['example.test'], path: ['/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/*', '/mcp', '/mcp/*', '/agents.md'] }]);
  assert.equal(agents.handle[0].upstreams?.[0].dial, '10.45.18.19:3005');
  assert.equal(JSON.stringify(agents).includes('load_balancing'), false, 'not the Control Panel\'s retry');
  const catchAll = routes.findIndex((route) => route['@id'] === 'owner-ordered-app');
  assert.ok(catchAll < 0 || routes.indexOf(agents) < catchAll || !routes[catchAll].match?.[0]?.host?.includes('example.test'));
  // No address to send them to: the next reconciliation takes it away; one that can't be read does too.
  await reconcileManagedRoutes('example.test', fixture.dependencies);
  routes = fixture.read().apps!.http!.servers!.srv0.routes!;
  assert.equal(routes.some((route) => route['@id'] === 'youeye-api-route'), false);
  await reconcileManagedRoutes('example.test', { ...fixture.dependencies, agentApi: async () => { throw new Error('no state'); } });
  assert.equal(fixture.read().apps!.http!.servers!.srv0.routes!.some((route) => route['@id'] === 'youeye-api-route'), false);
});

test("Drive's WebDAV route: /dav at the apex to youeye-drive, outside the Control Panel's retry; gone without an address", async () => {
  const fixture = routeFixture();
  await reconcileManagedRoutes('example.test', { ...fixture.dependencies, driveDav: async () => '10.45.18.20:8090' });
  let routes = fixture.read().apps!.http!.servers!.srv0.routes!;
  const dav = routes.find((route) => route['@id'] === 'youeye-drive-dav-route')!;
  assert.deepEqual(dav.match, [{ host: ['example.test'], path: ['/dav', '/dav/*'] }]);
  assert.equal(dav.handle[0].upstreams?.[0].dial, '10.45.18.20:8090');
  assert.equal(dav.terminal, true);
  assert.equal(JSON.stringify(dav).includes('load_balancing'), false, "not the Control Panel's retry");
  // Before the routes of apps at the apex, after the global guards.
  assert.equal(routes[0]['@id'], 'security-header-strip');
  const catchAll = routes.findIndex((route) => route['@id'] === 'owner-ordered-app');
  assert.ok(catchAll < 0 || routes.indexOf(dav) < catchAll);
  await reconcileManagedRoutes('example.test', { ...fixture.dependencies, driveDav: async () => { throw new Error('no address'); } });
  routes = fixture.read().apps!.http!.servers!.srv0.routes!;
  assert.equal(routes.some((route) => route['@id'] === 'youeye-drive-dav-route'), false);
});

test("Drive's pages: drive.<domain> to youeye-drive's pages port with its certificate; gone without a dial, WebDAV kept", async () => {
  const fixture = routeFixture();
  await reconcileManagedRoutes('example.test', { ...fixture.dependencies, driveDav: async () => '10.45.18.20:8090', driveWeb: async () => '10.45.18.20:8092' });
  const config = fixture.read();
  let routes = config.apps!.http!.servers!.srv0.routes!;
  const web = routes.find((route) => route['@id'] === 'youeye-drive-web-route')!;
  assert.deepEqual(web.match, [{ host: ['drive.example.test'] }]);
  assert.equal(web.handle[0].upstreams?.[0].dial, '10.45.18.20:8092');
  assert.equal(web.terminal, true);
  assert.equal(JSON.stringify(web).includes('forward_auth') || JSON.stringify(web).includes('/forward-auth/'), false, 'Drive signs people in itself');
  assert.ok(JSON.stringify(config.apps?.tls ?? {}).includes('drive.example.test'), 'its certificate subject');
  await reconcileManagedRoutes('example.test', { ...fixture.dependencies, driveDav: async () => '10.45.18.20:8090', driveWeb: async () => null });
  routes = fixture.read().apps!.http!.servers!.srv0.routes!;
  assert.equal(routes.some((route) => route['@id'] === 'youeye-drive-web-route'), false);
  assert.equal(routes.some((route) => route['@id'] === 'youeye-drive-dav-route'), true);
  // A dial that can't be worked out now (the app list unreadable for a moment) keeps the route as it is.
  await reconcileManagedRoutes('example.test', { ...fixture.dependencies, driveDav: async () => '10.45.18.20:8090', driveWeb: async () => '10.45.18.20:8092' });
  await reconcileManagedRoutes('example.test', { ...fixture.dependencies, driveDav: async () => '10.45.18.20:8090', driveWeb: async () => { throw new Error('app list unreadable'); } });
  routes = fixture.read().apps!.http!.servers!.srv0.routes!;
  assert.equal(routes.find((route) => route['@id'] === 'youeye-drive-web-route')?.handle[0].upstreams?.[0].dial, '10.45.18.20:8092');
});

// youeye-api and youeye-drive are made only after an update commits, but their static addresses are known before:
// a start of the new Control Panel inside the update (which may still roll back) must not route to them yet.
const coreDials = {
  agentApi: async () => '10.45.18.19:3005', driveDav: async () => '10.45.18.20:8090', driveWeb: async () => '10.45.18.20:8092',
};
const coreRouteIds = ['youeye-api-route', 'youeye-drive-dav-route', 'youeye-drive-web-route'];
const routeIds = (config: CaddyConfig) => (config.apps!.http!.servers!.srv0.routes ?? []).map((route) => route['@id']);

test("a start before youeye-api and youeye-drive are made writes none of their routes, though their addresses are known", async () => {
  const fixture = routeFixture();
  const asked: string[] = [];
  await reconcileManagedRoutes('example.test', { ...fixture.dependencies, ...coreDials,
    deployed: async (name) => { asked.push(name); return false; } });
  const config = fixture.read();
  for (const id of coreRouteIds) assert.equal(routeIds(config).includes(id), false, `${id} is not written`);
  assert.equal(JSON.stringify(config.apps?.tls ?? {}).includes('drive.example.test'), false, "no certificate subject for Drive's pages");
  assert.ok(asked.includes('youeye-api') && asked.includes('youeye-drive'));
  // The routes an earlier start wrote while the container is gone (a replace under way) go too; they come back below.
  const withRoutes = routeFixture();
  await reconcileManagedRoutes('example.test', { ...withRoutes.dependencies, ...coreDials });
  await reconcileManagedRoutes('example.test', { ...withRoutes.dependencies, ...coreDials, deployed: async () => false });
  for (const id of coreRouteIds) assert.equal(routeIds(withRoutes.read()).includes(id), false, `${id} is taken away`);
});

test('a start on a box where youeye-api and youeye-drive run keeps their routes, with no write', async () => {
  const fixture = routeFixture();
  await reconcileManagedRoutes('example.test', { ...fixture.dependencies, ...coreDials });
  for (const id of coreRouteIds) assert.ok(routeIds(fixture.read()).includes(id), `${id} is written`);
  const writes = fixture.writes.length;
  await reconcileManagedRoutes('example.test', { ...fixture.dependencies, ...coreDials });
  assert.equal(fixture.writes.length, writes, 'the next start writes nothing');
  for (const id of coreRouteIds) assert.ok(routeIds(fixture.read()).includes(id), `${id} is kept`);
});

test("once youeye-api and youeye-drive are made, /mcp and /dav are routed without a restart, and only then", async () => {
  const { ensureCoreContainerRoutes } = await import('../src/lib/caddy/client');
  const fixture = routeFixture();
  const made = new Set<string>();
  const dependencies = { ...fixture.dependencies, ...coreDials, deployed: async (name: string) => made.has(name) };
  await reconcileManagedRoutes('example.test', dependencies);
  const start = fixture.writes.length;
  // Neither is made yet: nothing is written.
  assert.equal(await ensureCoreContainerRoutes('example.test', dependencies), false);
  assert.equal(fixture.writes.length, start);
  // Drive made by its keeper after the commit: its WebDAV (and pages) route; then youeye-api made by Spine: /mcp.
  made.add('youeye-drive');
  assert.equal(await ensureCoreContainerRoutes('example.test', dependencies), true);
  assert.ok(routeIds(fixture.read()).includes('youeye-drive-dav-route'));
  assert.equal(routeIds(fixture.read()).includes('youeye-api-route'), false);
  made.add('youeye-api');
  assert.equal(await ensureCoreContainerRoutes('example.test', dependencies), true);
  const routes = fixture.read().apps!.http!.servers!.srv0.routes!;
  assert.equal(routes.find((route) => route['@id'] === 'youeye-api-route')?.handle[0].upstreams?.[0].dial, '10.45.18.19:3005');
  assert.equal(routes.find((route) => route['@id'] === 'youeye-drive-dav-route')?.handle[0].upstreams?.[0].dial, '10.45.18.20:8090');
  // In place: no write at the next look.
  const settled = fixture.writes.length;
  assert.equal(await ensureCoreContainerRoutes('example.test', dependencies), false);
  assert.equal(fixture.writes.length, settled);
  // A container gone for a moment (being replaced) is not a reason to take its route away here.
  made.delete('youeye-drive');
  assert.equal(await ensureCoreContainerRoutes('example.test', dependencies), false);
  assert.ok(routeIds(fixture.read()).includes('youeye-drive-dav-route'));
  // No address for either: nothing to put back.
  const noAddress = routeFixture();
  const deps = { ...noAddress.dependencies, ...coreDials, agentApi: async () => null, driveDav: async () => null };
  await reconcileManagedRoutes('example.test', deps);
  assert.equal(await ensureCoreContainerRoutes('example.test', deps), false);
});

test("a route an older version wrote gets today's paths: at the start, and at the health monitor's pass", async () => {
  const { AGENT_API_PATHS, ensureCoreContainerRoutes } = await import('../src/lib/caddy/client');
  const older = ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/*', '/mcp', '/mcp/*'];
  const paths = (config: CaddyConfig) => config.apps!.http!.servers!.srv0.routes!
    .find((route) => route['@id'] === 'youeye-api-route')?.match?.[0].path;
  for (const way of ['start', 'pass'] as const) {
    const fixture = routeFixture();
    const dependencies = { ...fixture.dependencies, ...coreDials };
    await reconcileManagedRoutes('example.test', dependencies);
    // The same dial with the older version's path list.
    const old = structuredClone(fixture.read());
    old.apps!.http!.servers!.srv0.routes!.find((route) => route['@id'] === 'youeye-api-route')!.match![0].path = older;
    await fixture.dependencies.write(old, fixture.read());
    assert.deepEqual(paths(fixture.read()), older);
    const run = async () => way === 'start' ? void await reconcileManagedRoutes('example.test', dependencies)
      : ensureCoreContainerRoutes('example.test', dependencies);
    assert.notEqual(await run(), false, way);
    assert.deepEqual(paths(fixture.read()), AGENT_API_PATHS, way);
    assert.ok(AGENT_API_PATHS.includes('/agents.md'));
    const settled = fixture.writes.length;
    await run();
    assert.equal(fixture.writes.length, settled, `${way}: a second time writes nothing`);
  }
});

test("the health monitor's pass puts the core containers' routes back once they are made", () => {
  const monitor = readFileSync(join(process.env.CONTROL_PANEL_ROOT ?? process.cwd(), 'src/lib/health/monitor.ts'), 'utf8');
  const body = monitor.slice(monitor.indexOf('async function runHealthChecks'));
  assert.match(body.slice(0, body.indexOf('// ─── Background Timer')), /checkCoreContainerRoutes\(\)/);
  assert.match(monitor, /async function checkCoreContainerRoutes[\s\S]*?ensureCoreContainerRoutes\(raw\.domain\)/);
});

test('Pointer discovery failure preserves every existing route with zero writes', async () => {
  const fixture = routeFixture();
  const before = structuredClone(fixture.read());
  await assert.rejects(reconcileManagedRoutes('example.test', {
    ...fixture.dependencies,
    resolve: async (name, port) => {
      if (name === 'youeye-pointer') throw new Error('Incus not ready');
      return fixture.dependencies.resolve(name, port);
    },
  }), /Incus not ready/);
  assert.equal(fixture.writes.length, 0);
  assert.deepEqual(fixture.read(), before);
});

test('Control Panel routes reconcile without Pointer: no Pointer discovery, route, or /v1 probe', async () => {
  for (const options of [{ pointer: false }, {}] as const) {
    const fixture = routeFixture();
    const resolved: string[] = [];
    const verifyOptions: Array<{ pointer: boolean }> = [];
    await reconcileManagedRoutes('example.test', {
      ...fixture.dependencies,
      pointerDeployed: async () => false,
      resolve: async (name, port) => {
        resolved.push(name);
        if (name === 'youeye-pointer') throw new Error('Pointer is not deployed');
        return fixture.dependencies.resolve(name, port);
      },
      verify: async (_domain, _config, verify) => { verifyOptions.push(verify); },
    }, options);
    assert.ok(!resolved.includes('youeye-pointer'));
    assert.deepEqual(verifyOptions, [{ pointer: false }]);
    const routes = fixture.read().apps!.http!.servers!.srv0.routes!;
    assert.ok(routes.some((route) => route['@id'] === 'control-settings-route'));
    assert.ok(!routes.some((route) => route['@id'] === 'pointer-inference-route'));
    // An existing Pointer route is left as it is, not rewritten or removed.
    assert.match(JSON.stringify(routes.find((route) => route['@id'] === 'named-pointer')), /youeye-pointer\.incus:4002/);
  }
});

test('Pointer routes are managed when requested even if deployment detection says otherwise', async () => {
  const fixture = routeFixture();
  const verifyOptions: Array<{ pointer: boolean }> = [];
  await reconcileManagedRoutes('example.test', {
    ...fixture.dependencies,
    pointerDeployed: async () => false,
    verify: async (_domain, _config, verify) => { verifyOptions.push(verify); },
  }, { pointer: true });
  assert.deepEqual(verifyOptions, [{ pointer: true }]);
  assert.ok(fixture.read().apps!.http!.servers!.srv0.routes!.some((route) => route['@id'] === 'pointer-inference-route'));
});

test('managed DNS or invalid IP returned by discovery is rejected before writes', async () => {
  for (const host of ['youeye-control.youeye', '999.0.0.1', '127.0.0.1']) {
    const fixture = routeFixture();
    await assert.rejects(reconcileManagedRoutes('example.test', {
      ...fixture.dependencies, resolve: async (_name, port) => `${host}:${port}`,
    }), /invalid IPv4 dial/);
    assert.equal(fixture.writes.length, 0);
  }
});

test('failed proxy verification rolls back exactly and a later repair succeeds', async () => {
  const fixture = routeFixture();
  const before = structuredClone(fixture.read());
  await assert.rejects(reconcileManagedRoutes('example.test', {
    ...fixture.dependencies, verify: async () => { throw new Error('HTTP 502'); },
  }), /HTTP 502/);
  assert.equal(fixture.writes.length, 2);
  assert.deepEqual(fixture.read(), before);
  await reconcileManagedRoutes('example.test', fixture.dependencies);
  assert.equal(fixture.verified(), 1);
});

test('ambiguous successful load is reconciled and rolled back after response loss', async () => {
  const fixture = routeFixture();
  const before = structuredClone(fixture.read());
  let calls = 0;
  await assert.rejects(reconcileManagedRoutes('example.test', {
    ...fixture.dependencies,
    write: async (value) => {
      await fixture.dependencies.write(value, await fixture.dependencies.read());
      if (++calls === 1) throw new Error('lost acknowledgement');
    },
  }), /lost acknowledgement/);
  assert.deepEqual(fixture.read(), before);
});

test('unverified rollback is reported explicitly, never as repair success', async () => {
  const fixture = routeFixture();
  let writes = 0;
  await assert.rejects(reconcileManagedRoutes('example.test', {
    ...fixture.dependencies,
    write: async (value) => {
      if (++writes > 1) throw new Error('restore rejected');
      await fixture.dependencies.write(value, await fixture.dependencies.read());
    },
    verify: async () => { throw new Error('HTTP 502'); },
  }), /rollback could not be verified/);
});

test('startup waits for readiness, retries recovery, and coalesces duplicate callers', async () => {
  const calls: string[] = [];
  let probes = 0;
  const dependencies = {
    ready: async () => { calls.push('ready'); if (++probes === 1) throw new Error('ECONNREFUSED'); },
    autorestart: async () => { calls.push('autorestart'); },
    bootstrap: async () => { calls.push('bootstrap'); },
    apps: async () => { calls.push('apps'); return { unresolved: [] }; },
    autostartOrder: async () => { calls.push('autostart-order'); },
    routes: async () => { calls.push('routes'); },
    watchdog: async () => { calls.push('watchdog'); },
  };
  const first = runStartupReconciliation(dependencies, { attempts: 2, retryMs: 1 });
  const second = runStartupReconciliation(dependencies, { attempts: 2, retryMs: 1 });
  assert.equal(first, second);
  await first;
  // Incus's automatic restarts first, the start priorities after the apps, and the watchdog's first pass right after
  // the whole reconciliation.
  assert.deepEqual(calls, ['ready', 'ready', 'autorestart', 'bootstrap', 'apps', 'autostart-order', 'routes', 'watchdog']);
});

test('startup: automatic restarts, start priorities and the first watchdog pass fail nothing', async () => {
  const calls: string[] = [];
  await runStartupReconciliation({
    ready: async () => {}, bootstrap: async () => {},
    autorestart: async () => { calls.push('autorestart'); throw new Error('Incus refused'); },
    apps: async () => ({ unresolved: [] }),
    autostartOrder: async () => { calls.push('autostart-order'); throw new Error('Incus refused'); },
    routes: async () => { calls.push('routes'); },
    watchdog: async () => { calls.push('watchdog'); throw new Error('Incus busy'); },
  }, { attempts: 2, retryMs: 1 });
  assert.deepEqual(calls, ['autorestart', 'autostart-order', 'routes', 'watchdog']);
});

test('startup: the reconciliation (and a repair from System Health) does not wait for the first watchdog pass', async () => {
  let finish: () => void = () => {};
  let passDone = false;
  await runStartupReconciliation({
    ready: async () => {}, bootstrap: async () => {}, autorestart: async () => {},
    apps: async () => ({ unresolved: [] }), autostartOrder: async () => {}, routes: async () => {},
    // The pass waits for Incus's autostart first: that can take minutes on a box with many apps.
    watchdog: () => new Promise<void>((resolve) => { finish = () => { passDone = true; resolve(); }; }),
  }, { attempts: 1, retryMs: 1 });
  assert.equal(passDone, false);
  finish();
});

test('apps busy at startup get the app pass again until none is busy, and only for a bounded time', async () => {
  const answers = [['paperless-ngx'], ['paperless-ngx'], []];
  let passes = 0;
  await runStartupReconciliation({
    ready: async () => {}, bootstrap: async () => {}, autorestart: async () => {}, routes: async () => {},
    apps: async () => ({ unresolved: [], skipped: answers[Math.min(passes++, answers.length - 1)] }),
  }, { attempts: 1, retryMs: 1, busyRetryMs: 5, busyForMs: 1_000 });
  assert.equal(passes, 1, 'the start-up itself does not wait for busy apps');
  for (let waited = 0; passes < 3 && waited < 100; waited++) await new Promise((resolve) => setTimeout(resolve, 5));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(passes, 3, 'again after each busy answer, then no more');

  let stuck = 0;
  await runStartupReconciliation({
    ready: async () => {}, bootstrap: async () => {}, autorestart: async () => {}, routes: async () => {},
    apps: async () => { stuck++; return { unresolved: [], skipped: ['busy-app'] }; },
  }, { attempts: 1, retryMs: 1, busyRetryMs: 5, busyForMs: 22 });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.ok(stuck >= 2 && stuck <= 5, `bounded by busyForMs (${stuck} passes)`);

  let quiet = 0;
  await runStartupReconciliation({
    ready: async () => {}, bootstrap: async () => {}, autorestart: async () => {}, routes: async () => {},
    apps: async () => { quiet++; return { unresolved: [] }; },
  }, { attempts: 1, retryMs: 1, busyRetryMs: 5, busyForMs: 1_000 });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(quiet, 1, 'no busy app, no second pass');
});

test('startup exhaustion is actionable and app failure does not prevent route repair', async () => {
  let routeRepairs = 0;
  let watchdogPasses = 0;
  await assert.rejects(runStartupReconciliation({
    ready: async () => {}, bootstrap: async () => {}, autorestart: async () => {},
    apps: async () => { throw new Error('app divergence'); },
    autostartOrder: async () => {},
    routes: async () => { routeRepairs++; },
    watchdog: async () => { watchdogPasses++; },
  }, { attempts: 2, retryMs: 1 }), /System Health repair/);
  assert.equal(routeRepairs, 2);
  // The watchdog still looks at the app containers at once (it starts what should run), after the last attempt.
  assert.equal(watchdogPasses, 1);
});

test('returned app divergences remain failures even when routes are repaired', async () => {
  let attempts = 0;
  await assert.rejects(runStartupReconciliation({
    ready: async () => {}, bootstrap: async () => {}, autorestart: async () => {},
    apps: async () => ({ unresolved: ['retained-owner-app-divergence'] }),
    autostartOrder: async () => {},
    routes: async () => { attempts++; },
    watchdog: async () => {},
  }, { attempts: 2, retryMs: 1 }), /System Health repair/);
  assert.equal(attempts, 2);
});

async function withAdmin(
  initial: CaddyConfig,
  run: (fixture: { config: () => CaddyConfig; raceNextWrite: () => void }) => Promise<void>,
): Promise<void> {
  let config = structuredClone(initial);
  let race = false;
  const etag = () => `"${createHash('sha256').update(JSON.stringify(config)).digest('hex')}"`;
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/config/') {
      res.setHeader('etag', etag());
      res.end(JSON.stringify(config));
      return;
    }
    if (req.method === 'POST' && req.url === '/config/') {
      if (race) {
        race = false;
        config.apps!.http!.servers!.srv0.routes!.push({ '@id': 'concurrent-owner-route', handle: [{ handler: 'static_response', body: 'retained' }] });
      }
      if (req.headers['if-match'] !== etag()) {
        res.statusCode = 412; res.end('revision mismatch'); return;
      }
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => { config = JSON.parse(body); res.end(); });
      return;
    }
    res.statusCode = 404; res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const previous = process.env.CADDY_ADMIN_URL;
  process.env.CADDY_ADMIN_URL = `http://127.0.0.1:${address.port}`;
  try {
    await run({ config: () => structuredClone(config), raceNextWrite: () => { race = true; } });
  } finally {
    if (previous === undefined) delete process.env.CADDY_ADMIN_URL;
    else process.env.CADDY_ADMIN_URL = previous;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('real conditional Caddy writes reject a change arriving between snapshot check and write', async () => {
  await withAdmin(fixtureConfig(), async (admin) => {
    admin.raceNextWrite();
    const fixture = routeFixture();
    await assert.rejects(reconcileManagedRoutes('example.test', {
      ready: fixture.dependencies.ready, resolve: fixture.dependencies.resolve, verify: fixture.dependencies.verify,
    }), /changed concurrently/);
    assert.ok(admin.config().apps!.http!.servers!.srv0.routes!.some((route) => route['@id'] === 'concurrent-owner-route'));
    assert.ok(!admin.config().apps!.http!.servers!.srv0.routes!.some((route) => route['@id'] === 'control-settings-route'));
  });
});

test('ordinary application configuration writers cannot overwrite a newer owner change', async () => {
  await withAdmin(fixtureConfig(), async (admin) => {
    const first = await getConfig();
    const stale = await getConfig();
    first.apps!.http!.servers!.srv0.routes!.push({ '@id': 'first-app-route', handle: [{ handler: 'static_response' }] });
    await setConfig(first);
    await assert.rejects(setConfig(stale), /Caddy API error: 412/);
    assert.ok(admin.config().apps!.http!.servers!.srv0.routes!.some((route) => route['@id'] === 'first-app-route'));
  });
});

test('real rollback preserves the immutable original admin security settings exactly', async () => {
  const original = fixtureConfig();
  original.admin!.enforce_origin = true;
  original.admin!.origins = ['https://admin.example.test'];
  await withAdmin(original, async (admin) => {
    const fixture = routeFixture();
    await assert.rejects(reconcileManagedRoutes('example.test', {
      ready: fixture.dependencies.ready, resolve: fixture.dependencies.resolve,
      verify: async () => { throw new Error('proxy verification failed'); },
    }), /proxy verification failed/);
    assert.deepEqual(admin.config(), original);
    assert.equal(original.admin!.enforce_origin, true);
  });
});

test('real TLS proxy verification trusts the installed Caddy CA, validates hostname, and rejects 502', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'managed-proxy-tls-'));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath,
    '-out', certPath, '-subj', '/CN=example.test', '-addext', 'subjectAltName=DNS:example.test', '-days', '1'], { stdio: 'ignore' });
  const certificate = await readFile(certPath);
  let broken = false;
  let pointerDown = false;
  const probed: string[] = [];
  const server = https.createServer({ key: await readFile(keyPath), cert: certificate }, (req, res) => {
    probed.push(req.url ?? '');
    res.statusCode = broken ? 502 : req.url === '/v1/models' ? (pointerDown ? 502 : 401) : req.url === '/settings/api/auth/mode' ? 200 : 307;
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    await withIncus((path) => path === '/1.0/instances/youeye-caddy/files?path=%2Fdata%2Fcaddy%2Fpki%2Fauthorities%2Flocal%2Froot.crt'
      ? certificate : { type: 'error', error: 'not found' }, async () => {
      await withAdmin(fixtureConfig(), async () => {
        await verifyManagedProxy('example.test', fixtureConfig(), address.port);
        assert.ok(probed.includes('/v1/models'));
        pointerDown = true;
        await assert.rejects(verifyManagedProxy('example.test', fixtureConfig(), address.port), /\/v1\/models \(HTTP 502\)/);
        probed.length = 0;
        await verifyManagedProxy('example.test', fixtureConfig(), address.port, { pointer: false });
        assert.deepEqual(probed, ['/settings/api/auth/mode', '/settings', '/market']);
        pointerDown = false;
        await assert.rejects(verifyManagedProxy('wrong.example.test', fixtureConfig(), address.port), /proxy probe failed/);
        broken = true;
        await assert.rejects(verifyManagedProxy('example.test', fixtureConfig(), address.port), /HTTP 502/);
      });
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('required setup route failures persist error, prevent completion, and permit a successful retry', async () => {
  const events: string[] = [];
  let persisted = 'pending';
  const persist = async (state: 'done' | 'error') => { persisted = state; };
  const report = (state: 'done' | 'error') => { events.push(state); };
  assert.equal(await recordSetupRouteResult(['Pointer route unavailable'], 'Routes verified', report, persist), true);
  assert.equal(persisted, 'error');
  assert.deepEqual(events, ['error']);
  assert.equal(await recordSetupRouteResult([], 'Routes verified', report, persist), false);
  assert.equal(persisted, 'done');
  assert.deepEqual(events, ['error', 'done']);
});

test('setup never reports success before persistent step status is saved', async () => {
  const events: string[] = [];
  await assert.rejects(recordSetupRouteResult([], 'Routes verified', (state) => events.push(state), async () => {
    throw new Error('state write failed');
  }), /state write failed/);
  assert.deepEqual(events, []);
});

test("an Incus error asking whether youeye-api or youeye-drive is there neither takes a working box's routes away nor adds them", async () => {
  const { ensureCoreContainerRoutes } = await import('../src/lib/caddy/client');
  const incusDown = async () => { throw new Error('Incus did not say whether the container exists: connection reset'); };
  // A box where both run: a start that meets an Incus error keeps /mcp, /dav and Drive's pages, with no write.
  const running = routeFixture();
  await reconcileManagedRoutes('example.test', { ...running.dependencies, ...coreDials });
  const writes = running.writes.length;
  await reconcileManagedRoutes('example.test', { ...running.dependencies, ...coreDials, deployed: incusDown });
  for (const id of coreRouteIds) assert.ok(routeIds(running.read()).includes(id), `${id} is kept`);
  assert.equal(running.writes.length, writes, 'nothing is written');
  assert.equal(await ensureCoreContainerRoutes('example.test', { ...running.dependencies, ...coreDials, deployed: incusDown }), false);
  // A box where neither is made yet: an Incus error adds no route to them.
  const fresh = routeFixture();
  await reconcileManagedRoutes('example.test', { ...fresh.dependencies, ...coreDials, deployed: incusDown });
  for (const id of coreRouteIds) assert.equal(routeIds(fresh.read()).includes(id), false, `${id} is not written`);
  assert.equal(await ensureCoreContainerRoutes('example.test', { ...fresh.dependencies, ...coreDials, deployed: incusDown }), false);
});

test('containerPresent says true or false only when Incus says so, and throws otherwise', async () => {
  const { containerPresent } = await import('../src/lib/infrastructure/oci-deployer');
  const answers: Record<string, unknown> = {
    '/1.0/instances/there': { type: 'sync', status_code: 200, metadata: { name: 'there', status: 'Running' } },
    '/1.0/instances/gone': { type: 'error', error: 'Instance not found', error_code: 404 },
    '/1.0/instances/pool': { type: 'error', error: 'Storage pool not found', error_code: 500 },
    '/1.0/instances/denied': { type: 'error', error: 'not authorized', error_code: 403 },
    '/1.0/instances/garbled': Buffer.from('<html>bad gateway</html>'),
  };
  await withIncus((path) => answers[path] ?? { type: 'error', error: 'unexpected', error_code: 500 }, async () => {
    assert.equal(await containerPresent('there'), true);
    assert.equal(await containerPresent('gone'), false, "Incus's 404 is not there");
    await assert.rejects(containerPresent('pool'), /did not say whether pool exists/, "another error saying 'not found' is no answer");
    await assert.rejects(containerPresent('denied'), /did not say/);
    await assert.rejects(containerPresent('garbled'));
  });
});

test("the health pass that meets an Incus error for one container keeps that one's routes while it adds the other's", async () => {
  const { ensureCoreContainerRoutes } = await import('../src/lib/caddy/client');
  const fixture = routeFixture();
  // Drive's routes are in; youeye-api is made now (Spine, after the commit) while Incus fails the question for Drive.
  await reconcileManagedRoutes('example.test', { ...fixture.dependencies, ...coreDials,
    deployed: async (name) => name === 'youeye-drive' });
  assert.equal(routeIds(fixture.read()).includes('youeye-api-route'), false);
  const dependencies = { ...fixture.dependencies, ...coreDials,
    deployed: async (name: string) => { if (name === 'youeye-drive') throw new Error('Incus did not say'); return true; } };
  assert.equal(await ensureCoreContainerRoutes('example.test', dependencies), true);
  for (const id of coreRouteIds) assert.ok(routeIds(fixture.read()).includes(id), `${id} is there`);
  // Only the pages' route in place (the keeper wrote it before /dav): an Incus error keeps it too.
  const pagesOnly = routeFixture();
  await reconcileManagedRoutes('example.test', { ...pagesOnly.dependencies, ...coreDials, deployed: async () => true });
  const config = pagesOnly.read();
  const server = config.apps!.http!.servers!.srv0;
  server.routes = server.routes!.filter((route) => route['@id'] !== 'youeye-drive-dav-route');
  await pagesOnly.dependencies.write(config, pagesOnly.read());
  await reconcileManagedRoutes('example.test', { ...pagesOnly.dependencies, ...coreDials,
    deployed: async () => { throw new Error('Incus did not say'); } });
  assert.ok(routeIds(pagesOnly.read()).includes('youeye-drive-web-route'), "Drive's pages keep their route");
});

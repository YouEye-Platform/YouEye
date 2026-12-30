/**
 * A scoped connection (through Caddy) follows its two apps: the target's address and host name, and the consumer's
 * service token. The real connection manager (control-panel/src/lib/bridges/manager.ts), the real key operation
 * around it (lib/apps/service-credential-operations.ts) and the real Caddy client, over a Caddy that keeps its
 * configuration in memory. cases.md beside this file names what each test holds.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import * as caddyClient from '../../../control-panel/src/lib/caddy/client';
import * as connectionPort from '../../../control-panel/src/lib/market/connection-port';
import * as targetStopped from '../../../control-panel/src/lib/bridges/target-stopped';
import { loadSource } from '../../../control-panel/tests/fixtures/update-provider-harness';

const ROUTE = 'app-grant-search-to-searxng';
const CONNECTION = 'search-to-searxng';

/** Caddy's admin API: the whole configuration with its revision, and one route by its id. */
async function fakeCaddy(t: test.TestContext) {
  let config: any = { apps: { http: { servers: { srv0: { listen: [':443'], routes: [] } } } } };
  const state = { writes: 0, refuseWrites: false };
  const server = http.createServer((req, res) => {
    const body = JSON.stringify(config);
    const etag = `"${createHash('sha256').update(body).digest('hex')}"`;
    if (req.method === 'GET' && req.url === '/config/') { res.setHeader('etag', etag); res.end(body); return; }
    if (req.method === 'GET' && req.url?.startsWith('/id/')) {
      const id = decodeURIComponent(req.url.slice('/id/'.length));
      const route = config.apps.http.servers.srv0.routes.find((candidate: any) => candidate['@id'] === id);
      if (!route) { res.statusCode = 404; res.end(JSON.stringify({ error: `unknown object ID '${id}'` })); return; }
      res.end(JSON.stringify(route));
      return;
    }
    let sent = '';
    req.on('data', (chunk) => { sent += chunk; });
    req.on('end', () => {
      // As Caddy does, the refusal repeats what was sent.
      if (state.refuseWrites) { res.statusCode = 500; res.end(sent); return; }
      if (req.headers['if-match'] !== etag) { res.statusCode = 412; res.end(); return; }
      config = JSON.parse(sent);
      state.writes++;
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const previous = process.env.CADDY_ADMIN_URL;
  process.env.CADDY_ADMIN_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  t.after(async () => {
    if (previous === undefined) delete process.env.CADDY_ADMIN_URL; else process.env.CADDY_ADMIN_URL = previous;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const route = () => config.apps.http.servers.srv0.routes.find((candidate: any) => candidate['@id'] === ROUTE);
  return {
    state, route,
    host: () => route()?.match[0].host[0],
    token: () => route()?.match[0].header['X-Youeye-App-Token'][0],
    dial: () => route()?.handle.find((handler: any) => handler.handler === 'reverse_proxy').upstreams[0].dial,
  };
}

let pids = 1000;

/** Search connected to SearXNG through Caddy, both running. */
async function box(t: test.TestContext, options: { native?: boolean } = {}) {
  const caddy = await fakeCaddy(t);
  const logs: string[] = [];
  const pushed: any[] = [];
  const held = new Set<string>();
  const addresses: Record<string, string> = { 'app-search': '10.20.1.2', 'app-searxng': '10.20.2.2' };
  const running = new Set(['app-search', 'app-searxng']);
  const environment: Record<string, string> = { 'environment.YOUEYE_APP_TOKEN': 'token-1' };
  const installed: Record<string, any> = {
    search: { appId: 'search', installedVersion: '1.0.0', subdomain: 'search', domain: 'old.example', lifecycleState: 'active', serviceCredentialState: 'ready',
      containers: [{ name: 'main', containerName: 'app-search', type: options.native ? 'lxd' : 'oci', port: 3000 }] },
    searxng: { appId: 'searxng', subdomain: 'searxng', domain: 'old.example', lifecycleState: 'active',
      containers: [{ name: 'main', containerName: 'app-searxng', type: 'oci', port: 8080 }] },
  };
  let bridges: any[] = [{
    id: CONNECTION, from: 'search', to: 'searxng', direction: 'one-way', active: false, accessMode: 'network', envMappings: [], createdBy: 'settings',
  }];
  const locks = {
    /** As the app lifecycle locks: a held app makes one that may not wait stop at once. */
    async withAppLifecycle(appId: string, work: () => Promise<unknown>, options: { noWait?: boolean } = {}) {
      if (held.has(appId)) throw Object.assign(new Error(`${appId} is busy (${options.noWait ? 'at once' : 'waited'})`), { name: 'AppLifecycleBusyError' });
      held.add(appId);
      try { return await work(); } finally { held.delete(appId); }
    },
  };
  /** Containers that are gone. */
  const gone = new Set<string>();
  /** Search's running container: another number is another start of it. */
  const start = { pid: ++pids };
  const incusRequest = async (method: string, url: string, body?: any) => {
    const name = url.split('/')[3]?.split('?')[0];
    if (gone.has(name)) return { type: 'error', error_code: 404, status_code: 404, error: 'Instance not found' };
    if (url.endsWith('/state')) return { type: 'sync', metadata: { status: running.has(name) ? 'Running' : 'Stopped', ...(running.has(name) ? { pid: start.pid } : {}) } };
    if (method === 'GET' && url.startsWith('/1.0/instances?')) {
      return { type: 'sync', metadata: Object.keys(addresses).map((entry) => ({ name: entry, status: running.has(entry) ? 'Running' : 'Stopped' })) };
    }
    if (method === 'PATCH') Object.assign(environment, body.config);
    return { type: 'sync', metadata: { config: name === 'app-search' ? { ...environment } : {}, status: running.has(name) ? 'Running' : 'Stopped' } };
  };
  const update = (id: string, updates: any) => {
    bridges = bridges.map((bridge) => bridge.id === id ? { ...bridge, ...updates } : bridge);
    return structuredClone(bridges.find((bridge) => bridge.id === id) ?? null);
  };
  /** A native app's token is in a file inside its container: each read of it, and what runs during one. */
  const file = { reads: 0, during: undefined as (() => void) | undefined };
  const incusDownloadFile = async () => {
    file.reads++;
    const content = `YOUEYE_APP_TOKEN=${environment['environment.YOUEYE_APP_TOKEN']}\n`;
    const during = file.during;
    file.during = undefined;
    during?.();
    return Buffer.from(content);
  };
  /** The change of the box's address that is under way. */
  const journal: { now: unknown } = { now: null };
  /** Runs once, before the next connection lock is granted. */
  const race: { before?: () => void } = {};
  /** What the credential store holds for Search's key. */
  const key = { status: 'active' };
  const mocks: Record<string, unknown> = {
    path, crypto: { createHash },
    './store': {
      loadBridges: async () => structuredClone(bridges),
      getBridgesForApp: async (appId: string) => structuredClone(bridges.filter((bridge) => bridge.from === appId || bridge.to === appId)),
      getBridge: async (id: string) => structuredClone(bridges.find((bridge) => bridge.id === id) ?? null),
      updateBridge: async (id: string, updates: any) => update(id, updates),
      updateBridgeIf: async (id: string, decide: (current: any) => any) => {
        const updates = decide(structuredClone(bridges.find((bridge) => bridge.id === id)));
        return updates ? update(id, updates) : null;
      },
    },
    './internet-store': { listInternetGrants: async () => [] },
    '../market/metadata': {
      readInstallMetadata: async (appId: string) => structuredClone(installed[appId] ?? null), listInstalledApps: async () => Object.values(installed),
      saveInstallMetadata: async (metadata: any) => { installed[metadata.appId] = structuredClone(metadata); },
    },
    '../market/frozen-manifest': { readInstalledAppManifest: async (appId: string) => ({
      metadata: { id: appId, name: appId === 'search' ? 'Search' : 'SearXNG' },
      wants: appId === 'search' ? [{ type: 'search', appId: 'searxng', proxy: { paths: ['/search'], methods: ['GET', 'POST'] } }] : [],
    }) },
    './target-stopped': targetStopped,
    '../market/connection-port': connectionPort,
    '../market/constants': { CONTAINER_DOMAIN: 'incus' },
    '../incus/container-ip': { getContainerIP: async () => '10.10.0.2', runningInstanceAddress: async () => '10.10.0.2' },
    '../incus/instance-round': { instanceInRound: async () => undefined, INSTANCE_ROUND_FRESH_MS: 0 },
    '../incus/server': { incusRequest, incusDownloadFile },
    '../reconfigure/journal': { readReconfigureJournal: async () => journal.now },
    '../incus/snapshot': { restartContainer: async () => {}, startContainer: async () => {} },
    '../caddy/client': caddyClient,
    '../caddy/root-ca': { readCaddyRootCertificate: async () => 'root-certificate' },
    '../market/caddy-ca': { injectCaddyRootCA: async () => {} },
    '../incus/app-network': {
      SYSTEM_APP_IDS: new Set(),
      appContainerAddress: async (name: string) => {
        if (!addresses[name]) throw new Error(`no IP address for ${name}`);
        return addresses[name];
      },
      appContainerAddressIfLeased: async (name: string) => addresses[name] || null,
      withAppNetworkOperationLock: async (_lock: string, _operation: string, work: () => Promise<unknown>) => {
        race.before?.();
        race.before = undefined;
        return work();
      },
    },
    '../market/update-admission': { ...locks, isAppHeld: () => false, outsideOperation: (work: () => Promise<unknown>) => work() },
    '../../../../shared/managed-proxy': { managedProxyTransport: (transport: { hostname: string }) => ({ hostname: transport.hostname }) },
    '../market/install-tracker': { describeErrorChainForLog: (error: any) => String(error?.message ?? error) },
    '../market/wire-runner': { runConnectionWiring: async () => ({ ran: false }) },
    '../market/connect-peer': { networkConnectEntry: () => undefined, usesPublicUrl: () => false },
    'fs/promises': { readFile: async () => 'fixture-token' },
    './connection-projection': { sameConnectionProjection: () => false },
    './dns-repair': { scheduleAppDnsRepair: () => undefined },
    '../apps/intended-restarts': { isIntendedRestart: () => false },
    '../market/ui-registrations-cache': { forgetUIRegistrations: () => {} },
    '../apps/service-credential-store': { appServiceCredentials: { projection: async () => ({ ...key }) } },
  };
  const give = (name: string) => mocks[name] ?? {};
  mocks['./environment'] = loadSource('lib/bridges/environment.ts', give);
  const say = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
  const manager = loadSource('lib/bridges/manager.ts', give, {
    console: { log: say, warn: say, error: say },
    AbortSignal, fetch: async (_url: string, init: { body: string }) => { pushed.push(JSON.parse(init.body)); return { ok: true, status: 200 }; },
  });

  /** The key change itself (service-credential-lifecycle.ts, its own spec): a new token, or none and the app off. */
  const lifecycle = { failsAfterItsChange: false };
  const operations = loadSource('lib/apps/service-credential-operations.ts', (name) => ({
    '../bridges/manager': manager,
    '../market/update-admission': locks,
    '../market/metadata': mocks['../market/metadata'],
    '../market/frozen-manifest': { readFrozenUpdateManifest: async () => ({ metadata: { id: 'search' }, configFiles: [], secrets: [], containers: [{ name: 'main', type: 'oci' }] }) },
    '../market/engine-helpers': { getContainerName: () => 'app-search' },
    '../incus/app-network': { withAppNetworkOperationLock: async (_lock: string, _operation: string, work: () => Promise<unknown>) => work() },
    '../maintenance/container-maintenance': { beginContainerMaintenance: () => ({ containers: ['app-search'], isHeld: () => true, markFailed() {}, release() {} }) },
    './service-credential-runtime': { assertPrivateCredentialConfig: () => {} },
    './service-credential-store': { appServiceCredentials: { recoverAbandonedOperation: async () => {}, status: async () => ({ revision: 2, status: 'active' }) } },
    './service-credential-lifecycle': { runAppCredentialLifecycle: async (_appId: string, operation: { action: string }) => {
      if (operation.action === 'revoke') {
        installed.search.serviceCredentialState = 'revoked';
        running.delete('app-search');
        return { status: 'revoked' };
      }
      environment['environment.YOUEYE_APP_TOKEN'] = `token-${Number(environment['environment.YOUEYE_APP_TOKEN'].slice('token-'.length)) + 1}`;
      installed.search.serviceCredentialState = 'ready';
      running.add('app-search');
      if (lifecycle.failsAfterItsChange) throw new Error('App service integration requires reconciliation');
      return { status: 'active' };
    } },
  } as Record<string, unknown>)[name] ?? {}, { console: { log: say, warn: say, error: say } });

  await manager.activateBridge(CONNECTION);
  assert.equal(caddy.host(), 'searxng.old.example');
  assert.equal(caddy.token(), 'token-1');
  assert.equal(caddy.dial(), '10.20.2.2:8080');
  caddy.state.writes = 0;
  return {
    caddy, manager, operations, lifecycle, logs, pushed, held, gone, running, addresses, installed, environment, race, key, file, journal, start,
    connection: () => bridges[0],
    set: (updates: any) => update(CONNECTION, updates),
    rename: () => { for (const app of Object.values(installed)) app.domain = 'new.example'; },
    change: (action: string, options?: unknown) => operations.operateAppCredential('search', { action, expectedRevision: 2 }, options),
  };
}

test('an address change: the route and the record hold the new host, and the dashboard takes the connection list', async (t) => {
  const b = await box(t);
  b.rename();
  await assert.rejects(b.manager.pushConnectionsToUI('search', { required: true }), (error: Error) => /Scoped proxy hostname .* differs/.test(String((error.cause as Error)?.message)));
  await b.manager.refreshScopedConnections();
  assert.equal(b.caddy.host(), 'searxng.new.example');
  assert.equal(b.connection().url, 'https://searxng.new.example');
  await b.manager.pushConnectionsToUI('search', { required: true });
  assert.equal(b.pushed.at(-1).bridges[0].url, 'https://searxng.new.example');
  assert.equal(b.pushed.at(-1).bridges[0].transport.hostname, 'searxng.new.example');
});

test('a box already left with the old host, a changed target address or an old token heals in one pass; the next writes nothing', async (t) => {
  const b = await box(t);
  b.rename();
  b.addresses['app-searxng'] = '10.20.2.9';
  b.environment['environment.YOUEYE_APP_TOKEN'] = 'token-7';
  assert.deepEqual(await b.manager.refreshConnectionGrants(), []);
  assert.equal(b.caddy.host(), 'searxng.new.example');
  assert.equal(b.caddy.dial(), '10.20.2.9:8080');
  assert.equal(b.caddy.token(), 'token-7');
  assert.equal(b.connection().url, 'https://searxng.new.example');
  assert.equal(b.connection().active, true);
  assert.equal(b.caddy.state.writes, 1);
  assert.deepEqual(await b.manager.refreshConnectionGrants(), []);
  await b.manager.refreshConnectionGrants('searxng');
  assert.equal(b.caddy.state.writes, 1, 'nothing differs: Caddy is not written');
  assert.doesNotMatch(b.logs.join('\n'), /token-\d/);
});

test('only the target address changed: the dial follows it, and nothing else', async (t) => {
  const b = await box(t);
  b.addresses['app-searxng'] = '10.20.2.77';
  await b.manager.refreshConnectionGrants('searxng');
  assert.equal(b.caddy.dial(), '10.20.2.77:8080');
  assert.equal(b.caddy.host(), 'searxng.old.example');
  assert.equal(b.caddy.token(), 'token-1');
});

test('a stopped target: its record follows the new address, its route its start', async (t) => {
  const b = await box(t);
  b.rename();
  b.running.delete('app-searxng');
  assert.deepEqual(await b.manager.refreshConnectionGrants(), [], 'nothing to report: it is only off');
  assert.equal(b.caddy.state.writes, 0);
  assert.equal(b.connection().url, 'https://searxng.new.example', 'the dashboard accepts the list while it is off');
  await b.manager.pushConnectionsToUI('search', { required: true });
  b.running.add('app-searxng');
  b.addresses['app-searxng'] = '';
  assert.deepEqual(await b.manager.refreshConnectionGrants('searxng'), [], 'started, no address yet');
  b.addresses['app-searxng'] = '10.20.2.3';
  await b.manager.refreshConnectionGrants('searxng');
  assert.equal(b.caddy.host(), 'searxng.new.example');
  assert.equal(b.caddy.dial(), '10.20.2.3:8080');
});

test('a disconnect during the refresh leaves no route', async (t) => {
  const b = await box(t);
  b.rename();
  b.race.before = () => { b.set({ active: false }); };
  await b.manager.refreshConnectionGrants();
  assert.equal(b.connection().active, false);
  assert.equal(b.caddy.state.writes, 0, 'read again under the lock: nothing is made for it');
  const c = await box(t);
  c.rename();
  await Promise.all([c.manager.refreshConnectionGrants(), c.manager.deactivateBridge(CONNECTION).catch(() => {})]);
  if (c.connection().active) await c.manager.deactivateBridge(CONNECTION);
  await c.manager.refreshConnectionGrants();
  assert.equal(c.caddy.route(), undefined);
});

test('a busy app is left to the next pass, quietly', async (t) => {
  const b = await box(t);
  b.rename();
  b.held.add('searxng');
  assert.deepEqual(await b.manager.refreshConnectionGrants(), []);
  assert.equal(b.caddy.host(), 'searxng.old.example');
  b.held.delete('searxng');
  await b.manager.refreshConnectionGrants();
  assert.equal(b.caddy.host(), 'searxng.new.example');
});

test('an app that lost its container: no problem of its connection, and the route heals once the container is back', async (t) => {
  const b = await box(t);
  b.rename();
  b.gone.add('app-search');
  assert.deepEqual(await b.manager.refreshConnectionGrants(), []);
  b.gone.delete('app-search');
  assert.deepEqual(await b.manager.refreshConnectionGrants(), []);
  assert.equal(b.caddy.host(), 'searxng.new.example');
});

test('a new key: the route takes the new token at once, not the old one', async (t) => {
  const b = await box(t);
  assert.deepEqual(await b.change('rotate'), { status: 'active' });
  assert.equal(b.caddy.token(), 'token-2');
  assert.equal(b.connection().active, true);
  assert.doesNotMatch(b.logs.join('\n'), /token-\d/);
});

test('a key change that fails after it wrote the new token still leaves the route with it', async (t) => {
  const b = await box(t);
  b.lifecycle.failsAfterItsChange = true;
  await assert.rejects(b.change('rotate'), /requires reconciliation/);
  assert.equal(b.caddy.token(), 'token-2');
});

test('a revoked key: the route goes, the connection stays, no pass makes it again; a new key brings it back', async (t) => {
  const b = await box(t);
  await b.change('revoke');
  assert.equal(b.caddy.route(), undefined);
  assert.equal(b.connection().active, true);
  await b.manager.refreshConnectionGrants();
  await b.manager.refreshConnectionGrants('search');
  await b.manager.refreshScopedConnections('search');
  assert.equal(b.caddy.route(), undefined);
  await b.change('reinstall');
  assert.equal(b.caddy.token(), 'token-2');
  assert.equal(b.connection().active, true);
});

test('a revocation cut off before its record says so still takes the route', async (t) => {
  const b = await box(t);
  b.installed.search.serviceCredentialState = 'pending';
  await b.manager.refreshConnectionGrants();
  assert.equal(b.caddy.token(), 'token-1', 'a key that is only being changed keeps its route');
  b.key.status = 'revoked';
  b.running.delete('app-search');
  await b.manager.refreshConnectionGrants();
  assert.equal(b.caddy.route(), undefined);
});

test('Caddy refuses the write during a key change: the key change still succeeds, the token is in no log, the next pass repairs it', async (t) => {
  const b = await box(t);
  b.caddy.state.refuseWrites = true;
  assert.deepEqual(await b.change('rotate'), { status: 'active' });
  assert.equal(b.caddy.token(), 'token-1');
  assert.match(b.logs.join('\n'), /Refreshing connection search-to-searxng failed/);
  assert.doesNotMatch(b.logs.join('\n'), /token-\d/);
  b.caddy.state.refuseWrites = false;
  await b.manager.refreshConnectionGrants();
  assert.equal(b.caddy.token(), 'token-2');
});

test('a restore that holds the maintenance lease reconciles the key, and the route follows', async (t) => {
  const b = await box(t);
  const maintenance = { containers: ['app-search'], isHeld: () => true, markFailed: () => assert.fail('the lease is the caller\'s'), release: () => assert.fail('the lease is the caller\'s') };
  await b.change('reconcile', { maintenance });
  assert.equal(b.caddy.token(), 'token-2');
});

test('an address change that starts between the read and the write: the pass writes nothing, the change itself does', async (t) => {
  const b = await box(t);
  // The pass sees a difference (the target moved), then the change of the address takes the box.
  b.addresses['app-searxng'] = '10.20.2.9';
  b.race.before = () => { b.journal.now = { phase: 'applying' }; };
  assert.deepEqual(await b.manager.refreshConnectionGrants(), []);
  assert.equal(b.caddy.state.writes, 0, 'left to the next pass');
  assert.equal(b.connection().url, 'https://searxng.old.example');
  b.rename();
  await b.manager.refreshScopedConnections('search');
  assert.equal(b.caddy.state.writes, 0, 'nobody else writes while it runs');
  await b.manager.refreshScopedConnections(undefined, { addressChange: true });
  assert.equal(b.caddy.host(), 'searxng.new.example');
  assert.equal(b.caddy.dial(), '10.20.2.9:8080');
  assert.equal(b.connection().url, 'https://searxng.new.example');
  // The change is over: the passes write again.
  b.journal.now = null;
  b.addresses['app-searxng'] = '10.20.2.10';
  await b.manager.refreshConnectionGrants();
  assert.equal(b.caddy.dial(), '10.20.2.10:8080');
});

test('a key revoked while the address changes loses its route at once', async (t) => {
  const b = await box(t);
  b.journal.now = { phase: 'applying' };
  await b.change('revoke');
  assert.equal(b.caddy.route(), undefined);
});

test('ten passes without a change read a native app\'s token once; its next start reads it again', async (t) => {
  const b = await box(t, { native: true });
  b.file.reads = 0;
  for (let pass = 0; pass < 10; pass++) assert.deepEqual(await b.manager.refreshConnectionGrants(), []);
  assert.equal(b.file.reads, 1);
  assert.equal(b.caddy.state.writes, 0);
  b.start.pid = ++pids;
  for (let pass = 0; pass < 10; pass++) await b.manager.refreshConnectionGrants();
  assert.equal(b.file.reads, 2);
});

test('a native app\'s new key, or the one an update or a restore brings, is not hidden by the kept one', async (t) => {
  const b = await box(t, { native: true });
  await b.manager.refreshConnectionGrants();
  await b.change('rotate');
  assert.equal(b.caddy.token(), 'token-2');
  // The app was started, updated or restored (all refresh its own connections), in the same start of its container.
  b.environment['environment.YOUEYE_APP_TOKEN'] = 'token-5';
  await b.manager.refreshConnectionGrants('search');
  assert.equal(b.caddy.token(), 'token-5');
  // A route that does not match is written with what the file holds now, never with the kept token.
  b.environment['environment.YOUEYE_APP_TOKEN'] = 'token-6';
  b.addresses['app-searxng'] = '10.20.2.9';
  await b.manager.refreshConnectionGrants();
  assert.equal(b.caddy.token(), 'token-6');
  assert.equal(b.caddy.dial(), '10.20.2.9:8080');
  assert.doesNotMatch(b.logs.join('\n'), /token-\d/);
});

test('a token read just before the key was renewed is not kept', async (t) => {
  const b = await box(t, { native: true });
  b.start.pid = ++pids;
  let renewed: Promise<unknown> | undefined;
  b.file.during = () => { renewed = b.change('rotate'); };
  await b.manager.refreshConnectionGrants();
  await renewed;
  await b.manager.refreshConnectionGrants();
  assert.equal(b.caddy.token(), 'token-2');
  const reads = b.file.reads;
  await b.manager.refreshConnectionGrants();
  assert.equal(b.file.reads, reads, 'and the new one is');
});

test('a token that could not be read is asked for again at the next pass', async (t) => {
  const b = await box(t, { native: true });
  b.start.pid = ++pids;
  b.file.during = () => { throw new Error('the file is being written'); };
  assert.deepEqual(await b.manager.refreshConnectionGrants(), [CONNECTION]);
  assert.deepEqual(await b.manager.refreshConnectionGrants(), []);
});

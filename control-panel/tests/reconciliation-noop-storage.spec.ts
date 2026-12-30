import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { connectionPort } from '../src/lib/market/connection-port';
import { sameConnectionProjection } from '../src/lib/bridges/connection-projection';
import * as bridgeEnvironment from '../src/lib/bridges/environment';

function load(file: string, mocks: Record<string, unknown>, globals: Record<string, unknown> = {}) {
  const exports: Record<string, any> = {};
  vm.runInNewContext(ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText, {
    exports, console, process: { env: {} }, ...globals, require: (name: string) => mocks[name] ?? (name === './environment' ? bridgeEnvironment : {}),
  });
  return exports;
}

test('health storage persists actual transitions and debounce removal, but not unchanged resolutions', async () => {
  let stored: any = { issues: {}, debounce: {} }; let writes = 0;
  const api = load('src/lib/health/issues.ts', {
    '@/lib/health/issue-store': {
      readHealthRegistry: async () => structuredClone(stored),
      writeHealthRegistry: async (data: unknown) => { writes++; stored = structuredClone(data); },
    },
  });
  await api.resolveIssue('missing'); assert.equal(writes, 0);
  await api.observeIssue({ id: 'fixture', severity: 'error', source: 'test', title: 'Drift', body: 'Observed', debounce: 1 });
  assert.equal(writes, 1);
  await api.resolveIssue('fixture'); assert.equal(writes, 2); assert.equal(stored.issues.fixture.state, 'resolved');
  await api.resolveIssue('fixture'); assert.equal(writes, 2);
  stored.debounce.waiting = { count: 1, lastSeen: '2026-01-01' };
  await api.resolveIssue('waiting'); assert.equal(writes, 3); assert.equal(stored.debounce.waiting, undefined);
});

test('real connection projection skips unchanged posts and repairs observed drift', async () => {
  const requests: any[] = [];
  const api = load('src/lib/bridges/manager.ts', {
    './store': { getBridgesForApp: async () => [] },
    './internet-store': { listInternetGrants: async () => [] },
    '../market/catalog': { fetchManifest: async () => ({}) },
    '../market/metadata': { listInstalledApps: async () => [] },
    '../incus/container-ip': { getContainerIP: async () => '192.0.2.10' },
    'fs/promises': { readFile: async () => 'fixture-token' },
    './connection-projection': { sameConnectionProjection },
  }, {
    AbortSignal, fetch: async (_url: string, request: any) => {
      assert.equal(request.headers['X-UI-Bridge-Token'], 'fixture-token');
      requests.push(JSON.parse(request.body)); return { ok: true };
    },
  });
  await api.pushConnectionsToUI('example', { required: true }); assert.equal(requests.length, 1);
  const { appId: _id, ...projection } = requests[0];
  await api.pushConnectionsToUI('example', { required: true, observed: { updatedAt: 'old', ...projection } });
  assert.equal(requests.length, 1);
  await assert.rejects(api.pushConnectionsToUI('example', { auditOnly: true, observed: { ...projection, internet: { granted: true } } }));
  assert.equal(requests.length, 1, 'a drifted read-only projection cannot POST before admission');
  await api.pushConnectionsToUI('example', { required: true, observed: { ...projection, internet: { granted: true } } });
  assert.equal(requests.length, 2);
  // A missing next-pass row never inherits a previous process-local success.
  await api.pushConnectionsToUI('example', { required: true, observed: null }); assert.equal(requests.length, 3);
});

test('projection comparison preserves transport authority and ignores only timestamp and key ordering', () => {
  const desired = { bridges: [{ transport: { address: '192.0.2.1', hostname: 'example.test', ca: 'public-ca-a' } }], available: [], internet: { granted: false, proxy: undefined } };
  assert.equal(sameConnectionProjection(JSON.parse(JSON.stringify({ updatedAt: 'old', ...desired })), desired), true);
  const changed = structuredClone(desired); changed.bridges[0].transport.ca = 'public-ca-b';
  assert.equal(sameConnectionProjection(changed, desired), false);
  assert.equal(sameConnectionProjection({ ...desired, unexpected: true }, desired), false);
});

// ─── A connection is projected onto its consumer, and onto the provider only both-ways by network ───

type FixtureBridge = {
  id: string; from: string; to: string; direction: 'one-way' | 'both-ways'; active: boolean;
  accessMode?: 'network' | 'proxy' | 'caddy'; url?: string; envMappings: unknown[];
  approved: boolean; approvedBy: string; approvedAt: string; allowedPaths?: string[]; allowedMethods?: string[];
};

function bridge(from: string, to: string, fields: Partial<FixtureBridge> = {}): FixtureBridge {
  return {
    id: `${from}-to-${to}`, from, to, direction: 'one-way', active: true, envMappings: [],
    approved: true, approvedBy: 'admin', approvedAt: '2026-11-22T11:31:00Z', ...fields,
  };
}

/** The real `manager.ts`: every dependency replaced; one store of connections, one UI row map, one ACL log. */
function connections(initial: FixtureBridge[], options: {
  download?: () => Promise<Buffer>; failRevoke?: boolean;
  /** The wire runner's answer for one connection (default: nothing to run). */
  wire?: (from: string, to: string, wireOptions?: { remove?: boolean; deadlineMs?: number; signal?: AbortSignal }) => Promise<{ ran: boolean; error?: string; aborted?: boolean }>;
  /** Apps whose lifecycle lock is held by another operation (it fails at once, as the real one does). */
  busy?: string[];
  /** Apps this process holds right now (`isAppHeld`), e.g. a start inside its own hold; the test may change it. */
  held?: string[];
  /** Running instances for the periodic pass (absent: the listing fails, nothing is filtered). */
  running?: string[];
  /** Called as a network operation lock is taken (e.g. to stop an app while a pass waits for its locks). */
  onLock?: (lock: string) => void;
  /** Awaited by every install-metadata read (container names), e.g. to hold a pass while it resolves them. */
  metadataGate?: () => Promise<void> | void;
  /** Apps with a `restart:` step of their own running (`isIntendedRestart`); the test may change it. */
  intended?: string[];
} = {}) {
  let bridges = structuredClone(initial);
  let runningNow = options.running ? [...options.running] : undefined;
  // Each running instance's init pid (a start gives it a new one: `restart`), and the deferred wiring's watch timers,
  // which the test fires (`tick`).
  const pids: Record<string, number> = {};
  let nextPid = 100;
  const pidOf = (name: string) => (pids[name] ??= nextPid++);
  let timers: Array<() => void> = [];
  const deadlines: Array<number | undefined> = [];
  const posts: any[] = []; const acl: string[] = []; const warnings: string[] = []; const wired: string[] = [];
  const locks: string[] = []; const errors: string[] = [];
  const installed: Record<string, any> = {
    search: { appId: 'search', subdomain: 'search', domain: 'home.test', containers: [{ containerName: 'app-search', port: 3000 }] },
    searxng: { appId: 'searxng', subdomain: 'searxng', domain: 'home.test', containers: [{ containerName: 'app-searxng', port: 8080 }] },
    // Apps with no web page (only ports:): a broker that provides mqtt, and a game server that provides nothing, UDP only.
    broker: { appId: 'broker', noWebAddress: true, containers: [{ name: 'main', containerName: 'app-broker' }],
      provides: [{ type: 'stats', port: 18083, scope: 'user' }, { type: 'mqtt', port: 1883, scope: 'user' }],
      ports: [{ name: 'mqtt', container: 'main', protocol: 'tcp', containerPort: 1883, host: 1883, source: 'manifest' }] },
    game: { appId: 'game', noWebAddress: true, containers: [{ name: 'main', containerName: 'app-game' }],
      ports: [{ name: 'game', container: 'main', protocol: 'udp', containerPort: 27015, host: 27015, source: 'manifest' }] },
    relay: { appId: 'relay', noWebAddress: true, containers: [{ name: 'main', containerName: 'app-relay' }] },
    panel: { appId: 'panel', subdomain: 'panel', domain: 'home.test', containers: [{ name: 'main', containerName: 'app-panel', port: 3000 }],
      wants: [{ type: 'mqtt', name: 'Broker', scope: 'user' }] },
  };
  // Their installed manifests (the others have none in this fixture): what each main container serves.
  const main = (ports: Array<{ containerPort: number; protocol: string }>) => [{ name: 'main', primary: true, ports }];
  const frozen: Record<string, any> = {
    broker: { containers: main([{ containerPort: 1883, protocol: 'tcp' }]), provides: installed.broker.provides },
    game: { containers: main([{ containerPort: 27015, protocol: 'udp' }]), provides: [] },
    relay: { containers: main([{ containerPort: 27015, protocol: 'udp' }, { containerPort: 27016, protocol: 'tcp' }]), provides: [] },
  };
  const ips: Record<string, string> = {
    'youeye-ui': '10.10.0.2', 'youeye-caddy': '10.10.0.3', 'app-search': '10.20.0.5', 'app-searxng': '10.21.0.5',
    'app-broker': '10.22.0.5', 'app-game': '10.23.0.5', 'app-panel': '10.24.0.5', 'app-relay': '10.25.0.5',
  };
  const chain = (error: any): string => error ? `${error.message}${error.cause ? ` <cause> ${chain(error.cause)}` : ''}` : '';
  const api = load('src/lib/bridges/manager.ts', {
    './store': {
      loadBridges: async () => structuredClone(bridges),
      getBridgesForApp: async (appId: string) => structuredClone(bridges.filter(b => b.from === appId || b.to === appId)),
      getBridge: async (id: string) => structuredClone(bridges.find(b => b.id === id) ?? null),
      updateBridge: async (id: string, updates: Partial<FixtureBridge>) => {
        bridges = bridges.map(b => b.id === id ? { ...b, ...updates } : b);
        return structuredClone(bridges.find(b => b.id === id) ?? null);
      },
      updateBridgeIf: async (id: string, decide: (current: FixtureBridge) => Partial<FixtureBridge> | null) => {
        const current = bridges.find(b => b.id === id);
        const updates = current ? decide(structuredClone(current)) : null;
        if (!updates) return null;
        bridges = bridges.map(b => b.id === id ? { ...b, ...updates } : b);
        return structuredClone(bridges.find(b => b.id === id) ?? null);
      },
      removeBridge: async (id: string) => {
        const before = bridges.length;
        bridges = bridges.filter(b => b.id !== id);
        return bridges.length < before;
      },
    },
    './internet-store': { listInternetGrants: async () => [] },
    '../market/metadata': {
      readInstallMetadata: async (appId: string) => { await options.metadataGate?.(); return installed[appId] ?? null; },
      listInstalledApps: async () => Object.values(installed),
    },
    '../market/frozen-manifest': {
      readInstalledAppManifest: async (appId: string) => {
        if (!frozen[appId]) throw new Error('no manifest in this fixture');
        return frozen[appId];
      },
    },
    '../market/connection-port': { connectionPort },
    '../incus/container-ip': { getContainerIP: async (name: string) => ips[name] },
    // Caddy's root, as root-ca.ts gives it: null when it can't be read.
    '../caddy/root-ca': {
      readCaddyRootCertificate: async () => {
        try { return (await (options.download ?? (async () => Buffer.from('fixture-ca')))()).toString('utf8'); } catch { return null; }
      },
    },
    '../incus/server': {
      incusDownloadFile: options.download ?? (async () => Buffer.from('fixture-ca')),
      incusRequest: async (_method: string, route: string) => {
        if (!runningNow || !route.startsWith('/1.0/instances')) throw new Error('no instance listing in this fixture');
        const state = /^\/1\.0\/instances\/([^/]+)\/state$/.exec(route);
        if (state) {
          const name = decodeURIComponent(state[1]);
          return { type: 'sync', metadata: runningNow.includes(name) ? { status: 'Running', pid: pidOf(name) } : { status: 'Stopped' } };
        }
        return { type: 'sync', metadata: runningNow.map((name) => ({ name, status: 'Running' })) };
      },
    },
    '../incus/app-network': {
      withAppNetworkOperationLock: async (lock: string, _operation: string, work: () => Promise<unknown>) => {
        options.onLock?.(lock);
        locks.push(`+${lock}`);
        try { return await work(); } finally { locks.push(`-${lock}`); }
      },
      grantBridgeAccess: async (container: string, target: string) => { acl.push(`grant ${container} -> ${target}`); },
      refreshBridgeAccess: async (container: string, target: string) => { acl.push(`refresh ${container} -> ${target}`); return { dnsRuleAdded: false }; },
      revokeBridgeAccess: async (container: string, target: string) => {
        acl.push(`revoke ${container} -> ${target}`);
        if (options.failRevoke) throw new Error('integration ACL delete failed');
      },
    },
    '../market/update-admission': {
      isAppHeld: (appId: string) => (options.held ?? []).includes(appId),
      withAppLifecycle: async (appId: string, work: () => Promise<unknown>) => {
        if (options.busy?.includes(appId)) {
          const error = new Error(`app-${appId} executor lock is busy`);
          error.name = 'AppLifecycleBusyError';
          throw error;
        }
        locks.push(`+${appId}`);
        try { return await work(); } finally { locks.push(`-${appId}`); }
      },
    },
    '../../../../shared/managed-proxy': {
      managedProxyTransport: (value: any, url: string) => ({ schema: value.schema, address: value.address, hostname: value.hostname, ca: value.ca, url }),
    },
    '../market/install-tracker': { describeErrorChainForLog: chain },
    '../market/wire-runner': {
      runConnectionWiring: async (from: string, to: string, _deps: unknown, wireOptions?: { remove?: boolean; leaving?: string; deadlineMs?: number; signal?: AbortSignal }) => {
        if (!wireOptions?.remove) deadlines.push(wireOptions?.deadlineMs);
        wired.push(`${wireOptions?.remove ? 'unwire' : 'wire'} ${from} -> ${to}${wireOptions?.leaving ? ` (leaving ${wireOptions.leaving})` : ''}`);
        locks.push(`wire ${from} -> ${to}`);
        return options.wire ? options.wire(from, to, wireOptions) : { ran: false };
      },
    },
    'fs/promises': { readFile: async () => 'fixture-token' },
    './connection-projection': { sameConnectionProjection },
    '../apps/intended-restarts': { isIntendedRestart: (appId: string) => (options.intended ?? []).includes(appId) },
  }, {
    AbortController,
    setTimeout: (fn: () => void) => { timers.push(fn); return timers.length; },
    clearTimeout: () => undefined,
    AbortSignal, fetch: async (_url: string, request: any) => { posts.push(JSON.parse(request.body)); return { ok: true }; },
    console: { ...console, warn: (line: string) => warnings.push(line), error: (line: string) => errors.push(line) },
  });
  /** The stored row a UI would hold if it equals what was just posted for `appId`. */
  const observed = (bridgesProjected: unknown[]) => ({
    updatedAt: '2026-11-22T22:50:00Z', bridges: bridgesProjected,
    internet: { granted: false, hosts: [], proxy: [] }, available: [],
  });
  return { api, posts, acl, warnings, errors, wired, locks, observed, deadlines, bridges: () => bridges,
    setBridges: (next: FixtureBridge[]) => { bridges = structuredClone(next); },
    setRunning: (next: string[]) => {
      for (const name of Object.keys(pids)) if (!next.includes(name)) delete pids[name];
      runningNow = [...next];
    },
    /** `name` started again: a new init pid. */
    restart: (name: string) => { pids[name] = nextPid++; },
    /** Fire the timers set so far (the deferred wiring's watch), once each. */
    tick: async () => {
      const due = timers;
      timers = [];
      for (const fire of due) fire();
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    } };
}

const searchToSearxng = bridge('search', 'searxng', { accessMode: 'proxy', url: 'https://searxng.home.test', allowedPaths: ['/search'], allowedMethods: ['GET'] });

test('(1) one-way proxy: the provider audit with an empty row passes and posts nothing', async () => {
  const f = connections([searchToSearxng]);
  await f.api.pushConnectionsToUI('searxng', { required: true, auditOnly: true, observed: f.observed([]) });
  assert.equal(f.posts.length, 0);
});

test('(2) one-way proxy: the consumer gets one entry with its managed-proxy transport', async () => {
  const f = connections([searchToSearxng]);
  await f.api.pushConnectionsToUI('search', { required: true });
  assert.equal(f.posts.length, 1);
  const [entry, ...rest] = f.posts[0].bridges;
  assert.equal(rest.length, 0);
  assert.equal(entry.appId, 'searxng');
  assert.equal(entry.url, 'https://searxng.home.test');
  assert.deepEqual(entry.transport, {
    schema: 'youeye.managed-proxy.v1', address: '10.10.0.3', hostname: 'searxng.home.test', ca: 'fixture-ca', url: 'https://searxng.home.test',
  });
});

test('(3) both-ways network: the provider side lists the consumer by host and port, without url or transport', async () => {
  const f = connections([bridge('search', 'searxng', { accessMode: 'network', direction: 'both-ways' })]);
  await f.api.pushConnectionsToUI('searxng', { required: true });
  assert.deepEqual(f.posts[0].bridges, [{
    appId: 'search', name: 'search', host: '10.20.0.5', port: 3000, accessMode: 'network', direction: 'both-ways', active: true,
  }]);
  // The row this writes reads back as unchanged on the next pass (no rewrite every 30 s).
  await f.api.pushConnectionsToUI('searxng', { required: true, auditOnly: true, observed: f.observed(f.posts[0].bridges) });
  assert.equal(f.posts.length, 1);
});

test('(3b) a connection to an app with no web page lists the port of what it provides, never 8080', async () => {
  const f = connections([
    bridge('panel', 'broker', { accessMode: 'network', direction: 'both-ways' }),
    bridge('panel', 'game', { accessMode: 'network' }),
    bridge('panel', 'relay', { accessMode: 'network' }),
  ]);
  await f.api.pushConnectionsToUI('panel', { required: true });
  const entries = f.posts[0].bridges;
  // panel wants mqtt: the broker's mqtt entry, not its first one.
  assert.deepEqual(entries.find((entry: any) => entry.appId === 'broker'), {
    appId: 'broker', name: 'broker', host: '10.22.0.5', port: 1883, accessMode: 'network', direction: 'both-ways', active: true,
  });
  // An app that provides nothing and serves no TCP port: no port at all, not a guessed one.
  const game = entries.find((entry: any) => entry.appId === 'game');
  assert.equal(game.host, '10.23.0.5');
  assert.equal(Object.hasOwn(game, 'port'), false);
  // One that provides nothing but serves a TCP port: that port, as its connect file's `target: peer` steps call it.
  assert.equal(entries.find((entry: any) => entry.appId === 'relay').port, 27016);
  // The other side of a both-ways connection: a consumer without a web page is listed without a port too.
  const g = connections([bridge('game', 'broker', { accessMode: 'network', direction: 'both-ways' })]);
  await g.api.pushConnectionsToUI('broker', { required: true });
  assert.deepEqual(g.posts[0].bridges, [{ appId: 'game', name: 'game', host: '10.23.0.5', accessMode: 'network', direction: 'both-ways', active: true }]);
  // Seen from game, the broker is reached on its first provided port (game wants nothing by type).
  await g.api.pushConnectionsToUI('game', { required: true });
  assert.equal(g.posts[1].bridges[0].port, 18083);
});

test('(4) one-way network: the provider side has no entry and a stale reverse row is repaired to none', async () => {
  const f = connections([bridge('search', 'searxng', { accessMode: 'network' })]);
  const stale = [{ appId: 'search', name: 'search', host: '10.20.0.5', port: 3000, accessMode: 'network', direction: 'one-way', active: true }];
  await assert.rejects(
    f.api.pushConnectionsToUI('searxng', { required: true, auditOnly: true, observed: f.observed(stale) }),
    f.api.UIProjectionDriftError,
  );
  assert.equal(f.posts.length, 0, 'the audit never writes');
  await f.api.pushConnectionsToUI('searxng', { required: true, observed: f.observed(stale) });
  assert.equal(f.posts.length, 1);
  assert.deepEqual(f.posts[0].bridges, []);
});

test('(5) both-ways proxy: the provider side is empty and nothing throws', async () => {
  const f = connections([{ ...searchToSearxng, direction: 'both-ways' }]);
  await f.api.pushConnectionsToUI('searxng', { required: true, auditOnly: true, observed: f.observed([]) });
  await f.api.pushConnectionsToUI('searxng', { required: true });
  assert.deepEqual(f.posts.map(post => post.bridges), [[]]);
});

test('(6) an inner failure keeps the public message and carries the real cause', async () => {
  const f = connections([searchToSearxng], { download: async () => { throw new Error('caddy root.crt unreadable'); } });
  const error: any = await f.api.pushConnectionsToUI('search', { required: true }).catch((e: unknown) => e);
  assert.equal(error.message, 'Current UI connection projection could not be verified');
  assert.equal(error.cause.message, 'Caddy\'s root certificate could not be read');
  // A hostname mismatch names the connection and its target.
  const g = connections([{ ...searchToSearxng, url: 'https://elsewhere.home.test' }]);
  const mismatch: any = await g.api.pushConnectionsToUI('search', { required: true }).catch((e: unknown) => e);
  assert.match(mismatch.cause.message, /search-to-searxng .*searxng/);
  // The non-fatal path logs the cause instead of dropping it.
  await f.api.pushConnectionsToUI('search');
  assert.match(f.warnings.join('\n'), /Failed to push connections to UI for search: Caddy's root certificate could not be read/);
});

test('deactivation keeps a grant another connection uses', async () => {
  // searxng-to-search uses the same NIC and ACL (app-searxng may reach search) as the reverse of search-to-searxng.
  const f = connections([
    bridge('search', 'searxng', { accessMode: 'network', direction: 'both-ways' }),
    bridge('searxng', 'search', { accessMode: 'network' }),
  ]);
  await f.api.deactivateBridge('search-to-searxng');
  assert.deepEqual(f.acl, ['revoke app-search -> searxng'], 'only the forward grant nothing else needs is revoked');
});

test('an uninstall that did not complete marks the app\'s active network connections for re-wiring', async () => {
  const f = connections([
    bridge('sonarr', 'sabnzbd', { accessMode: 'network' }),
    bridge('sabnzbd', 'search', { accessMode: 'network', direction: 'both-ways' }),
    bridge('notes', 'sabnzbd', { accessMode: 'network', active: false }),
    bridge('lidarr', 'sabnzbd', { accessMode: 'proxy', url: 'https://sabnzbd.home.test' }),
    bridge('search', 'searxng', { accessMode: 'network' }),
  ]);
  const marked = await f.api.markConnectionsForRewire('sabnzbd');
  // Both ways; a waiting connection was never wired, a scoped-proxy one has no connect file, another app's is not touched.
  assert.deepEqual([...marked], ['sonarr-to-sabnzbd', 'sabnzbd-to-search']);
  assert.deepEqual(f.bridges().filter((b: any) => b.rewirePending).map((b: any) => b.id), ['sonarr-to-sabnzbd', 'sabnzbd-to-search']);
  assert.ok(f.bridges().every((b: any) => b.active || b.id === 'notes-to-sabnzbd'), 'the records stay active');
  assert.deepEqual(f.wired, [], 'marking runs nothing');
});

test('a pass wires a marked connection again and clears the mark; a failed wiring keeps it and backs off', async () => {
  let peerUp = false;
  let clock = 1_000_000;
  const now = () => clock;
  const f = connections([
    bridge('sonarr', 'sabnzbd', { accessMode: 'network', rewirePending: true } as Partial<FixtureBridge>),
    bridge('sabnzbd', 'search', { accessMode: 'network', rewirePending: true } as Partial<FixtureBridge>),
    bridge('notes', 'sabnzbd', { accessMode: 'network', active: false, rewirePending: true } as Partial<FixtureBridge>),
    bridge('radarr', 'sabnzbd', { accessMode: 'network' }),
  ], { wire: async (from, to) => from === 'sabnzbd' && !peerUp ? { ran: false, error: `Could not wire ${from} → ${to}` } : { ran: true } });
  // search does not answer: its connection stays marked; the inactive one only loses its mark; an unmarked one is not run.
  assert.deepEqual([...await f.api.rewirePendingConnections('sabnzbd', now)], ['sabnzbd-to-search']);
  assert.deepEqual(f.wired, ['wire sonarr -> sabnzbd', 'wire sabnzbd -> search']);
  assert.deepEqual(f.bridges().filter((b: any) => b.rewirePending).map((b: any) => b.id), ['sabnzbd-to-search']);
  // The next pass, 10 s later, does not try it again (back-off), even with search up.
  peerUp = true;
  clock += 10_000;
  assert.deepEqual([...await f.api.rewirePendingConnections(undefined, now)], ['sabnzbd-to-search']);
  assert.equal(f.wired.length, 2);
  // search's start brings it forward: the next pass wires it and clears the mark.
  f.api.requestRewire('search');
  assert.deepEqual([...await f.api.rewirePendingConnections(undefined, now)], []);
  assert.deepEqual(f.wired.slice(2), ['wire sabnzbd -> search']);
  assert.deepEqual(f.bridges().filter((b: any) => b.rewirePending), []);
  assert.deepEqual([...await f.api.rewirePendingConnections(undefined, now)], []);
  assert.equal(f.wired.length, 3, 'nothing marked, nothing run');
});

test('re-wiring holds both apps\' lifecycle locks and the bridge lock, and clears the mark inside them', async () => {
  const f = connections([bridge('sonarr', 'sabnzbd', { accessMode: 'network', rewirePending: true } as Partial<FixtureBridge>)],
    { wire: async () => ({ ran: true }) });
  assert.deepEqual([...await f.api.rewirePendingConnections('sabnzbd')], []);
  // Sorted app locks (the same order as activation and unwiring), then the bridge lock, the wiring inside all three.
  assert.deepEqual(f.locks, ['+sabnzbd', '+sonarr', '+bridge-lifecycle', 'wire sonarr -> sabnzbd', '-bridge-lifecycle', '-sonarr', '-sabnzbd']);
  assert.deepEqual(f.bridges().filter((b: any) => b.rewirePending), []);
});

test('a busy peer (its retried uninstall or update rollback runs) is not re-wired now; the mark stays, quietly', async () => {
  const f = connections([bridge('sonarr', 'sabnzbd', { accessMode: 'network', rewirePending: true } as Partial<FixtureBridge>)],
    { wire: async () => ({ ran: true }), busy: ['sonarr'] });
  assert.deepEqual([...await f.api.rewirePendingConnections('sabnzbd')], ['sonarr-to-sabnzbd']);
  assert.deepEqual(f.wired, [], 'nothing runs against an app another operation holds');
  assert.deepEqual(f.bridges().filter((b: any) => b.rewirePending).map((b: any) => b.id), ['sonarr-to-sabnzbd']);
  assert.deepEqual(f.errors, [], 'busy is not an error: the next start or pass retries');
});

test('the mark is read again inside the locks and cleared only while it is still the same connection', async () => {
  const marked = bridge('sonarr', 'sabnzbd', { accessMode: 'network', rewirePending: true } as Partial<FixtureBridge>);
  // (a) Gone by the time the locks are held (a peer's uninstall deleted it): nothing runs, nothing is written.
  let f = connections([marked], { wire: async () => ({ ran: true }) });
  const read = f.api.rewirePendingConnections('sabnzbd');
  f.setBridges([]);
  assert.deepEqual([...await read], []);
  assert.deepEqual(f.wired, []);
  // (b) Replaced while the connect file ran (another connection now holds the id): its mark is not cleared.
  let swap = () => {};
  f = connections([marked], { wire: async () => { swap(); return { ran: true }; } });
  swap = () => f.setBridges([{ ...marked, from: 'radarr' }]);
  await f.api.rewirePendingConnections('sabnzbd');
  assert.equal(f.bridges()[0].rewirePending, true, 'compare and clear: the new connection keeps its mark');
});

test('the periodic pass wires marked connections whose two apps run (Incus autostart, an app left running)', async () => {
  const f = connections([
    bridge('sonarr', 'sabnzbd', { accessMode: 'network', rewirePending: true } as Partial<FixtureBridge>),
    bridge('sabnzbd', 'search', { accessMode: 'network', rewirePending: true } as Partial<FixtureBridge>),
    bridge('radarr', 'sabnzbd', { accessMode: 'network' }),
  ], { wire: async () => ({ ran: true }), running: ['app-sonarr', 'app-sabnzbd'] });
  // No app started: the pass (no app id) wires the one whose apps both run; search is stopped, so its stays marked.
  assert.deepEqual([...await f.api.rewirePendingConnections()], ['sabnzbd-to-search']);
  assert.deepEqual(f.wired, ['wire sonarr -> sabnzbd']);
  assert.deepEqual(f.bridges().filter((b: any) => b.rewirePending).map((b: any) => b.id), ['sabnzbd-to-search']);
  // The reconcile pass starts it after refreshing the grants, and does not wait for it.
  const reconciler = readFileSync('src/lib/market/reconciler.ts', 'utf8');
  assert.match(reconciler, /refreshConnectionGrants\(\)\) unresolved\.push[^\n]*\n[\s\S]{0,400}void startRewirePass\(\);/);
  assert.doesNotMatch(reconciler, /await (startRewirePass|rewirePendingConnections)\(/);
});

test('a start and a restart bring marked connections forward without waiting; the bridge store accepts the mark', () => {
  const lifecycle = readFileSync('src/lib/apps/lifecycle.ts', 'utf8');
  const start = lifecycle.slice(lifecycle.indexOf("if (action === 'start')"), lifecycle.indexOf("if (action === 'restart')"));
  assert.match(start, /refreshConnectionGrants\(meta\.appId\);\s*requestRewire\(meta\.appId\);/);
  const restart = lifecycle.slice(lifecycle.indexOf("if (action === 'restart')"));
  assert.match(restart, /requestRewire\(meta\.appId, Date\.now, \{ owner: !options\.automatic \}\)/);
  // No wiring, and no wait for a peer's lock, inside a user's start or restart.
  assert.doesNotMatch(lifecycle, /rewirePendingConnections|startRewirePass/);
  const store = readFileSync('src/lib/bridges/store.ts', 'utf8');
  assert.match(store, /bridge\.rewirePending !== undefined && typeof bridge\.rewirePending !== 'boolean'/);
});

test('the re-wiring is bounded: the connect file gets REWIRE_LIMIT_MS (20 s) for all its steps', async () => {
  const f = connections([bridge('sonarr', 'sabnzbd', { accessMode: 'network', rewirePending: true } as Partial<FixtureBridge>)],
    { wire: async () => ({ ran: true }) });
  assert.equal(f.api.REWIRE_LIMIT_MS, 20_000);
  await f.api.rewirePendingConnections();
  assert.deepEqual(f.deadlines, [20_000]);
});

test('an app that stopped while the pass waited for its locks is checked again inside them: nothing runs', async () => {
  let stopOnLock = true;
  const f: ReturnType<typeof connections> = connections(
    [bridge('sonarr', 'sabnzbd', { accessMode: 'network', rewirePending: true } as Partial<FixtureBridge>)],
    { wire: async () => ({ ran: true }), running: ['app-sonarr', 'app-sabnzbd'],
      // Both run at the listing; sabnzbd stops while the pass waits for the bridge lock.
      onLock: (lock) => { if (lock === 'bridge-lifecycle' && stopOnLock) f.setRunning(['app-sonarr']); } });
  assert.deepEqual([...await f.api.rewirePendingConnections()], ['sonarr-to-sabnzbd']);
  assert.ok(f.locks.includes('+bridge-lifecycle'), 'the check ran inside the locks');
  assert.deepEqual(f.wired, [], 'no connect file ran against a stopped app');
  assert.equal(f.bridges()[0].rewirePending, true);
  assert.deepEqual(f.warnings.filter((line: string) => /still not wired/.test(line)), [], 'a stopped app is not a failure');
  // It is not backed off: once sabnzbd runs again, the next pass wires it.
  stopOnLock = false;
  f.setRunning(['app-sonarr', 'app-sabnzbd']);
  assert.deepEqual([...await f.api.rewirePendingConnections()], []);
  assert.deepEqual(f.wired, ['wire sonarr -> sabnzbd']);
});

test('a wiring that keeps failing is tried after 30 s, 1, 2, 4… up to 30 min, one log line per try', async () => {
  let clock = 0;
  const now = () => clock;
  const f = connections([bridge('sonarr', 'sabnzbd', { accessMode: 'network', rewirePending: true } as Partial<FixtureBridge>)],
    { wire: async () => ({ ran: false, error: 'Could not wire sonarr → sabnzbd' }) });
  const tries: number[] = [];
  // A pass every 30 s for 3 hours (the reconcile interval).
  for (clock = 0; clock <= 3 * 3600_000; clock += 30_000) {
    const before = f.wired.length;
    await f.api.rewirePendingConnections(undefined, now);
    if (f.wired.length > before) tries.push(clock / 1000);
  }
  assert.deepEqual(tries.slice(0, 7), [0, 30, 90, 210, 450, 930, 1890]);
  // Then every 30 min.
  assert.deepEqual(tries.slice(7).map((t, i) => t - tries[6 + i]), tries.slice(7).map(() => 1800));
  assert.equal(f.warnings.filter((line: string) => /still not wired again/.test(line)).length, tries.length);
  assert.equal(f.bridges()[0].rewirePending, true, 'the mark stays');
});

test('a start that asks from inside its own hold is served once the hold ends, never lost (alpha.7 review)', async () => {
  const held = ['sabnzbd'];
  const f = connections([bridge('sonarr', 'sabnzbd', { accessMode: 'network', rewirePending: true } as Partial<FixtureBridge>)],
    { wire: async () => ({ ran: true }), held });
  // lifecycle.ts asks while it still holds sabnzbd: a pass now would skip it as busy and the request would be gone.
  f.api.requestRewire('sabnzbd');
  f.api.rewireWatchTick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.wired.length, 0, 'no pass while the only requesting app is held');
  // The hold ends: the next look serves the kept request.
  held.length = 0;
  f.api.rewireWatchTick();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.wired.length, 1, 'served after the hold');
  assert.deepEqual(f.bridges().filter((b: any) => b.rewirePending), []);
});

test('a start is served by the re-wire watch, not the reconcile round; a request during a pass waits for the next look', async () => {
  let release: () => void = () => {};
  let fail = true;
  const f = connections([bridge('sonarr', 'sabnzbd', { accessMode: 'network', rewirePending: true } as Partial<FixtureBridge>)],
    { wire: () => fail ? Promise.resolve({ ran: false, error: 'Could not wire sonarr → sabnzbd' })
      : new Promise((resolve) => { release = () => resolve({ ran: true }); }) });
  // A failed try backs off for 30 s; no request, so the watch does nothing.
  await f.api.rewirePendingConnections();
  f.api.rewireWatchTick();
  assert.equal(f.wired.length, 1);
  // sabnzbd starts: the next look of the watch starts a pass at once, back-off or not, whatever the reconcile round does.
  fail = false;
  f.api.requestRewire('sabnzbd');
  f.api.rewireWatchTick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.wired.length, 2, 'the watch started a pass');
  // sonarr starts while that pass runs: kept for the next look, not swallowed by the running pass.
  f.api.requestRewire('sonarr');
  f.api.rewireWatchTick();
  release();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.bridges().filter((b: any) => b.rewirePending), []);
  f.api.rewireWatchTick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.wired.length, 2, 'nothing left marked: the next pass runs nothing');
  // The watch is started by instrumentation, apart from the reconcile round (which can return early).
  const instrumentation = readFileSync('src/instrumentation.ts', 'utf8');
  assert.match(instrumentation, /const \{ startRewireWatch \} = await import\("@\/lib\/bridges\/manager"\);\s*startRewireWatch\(\);/);
  assert.equal(f.api.REWIRE_WATCH_MS, 5_000);
  // None of the round's early returns (reconfigure journal, install-operation state, unlistable app networks, a
  // probe that throws) can hold it up: the watch never goes through the reconciler or the health checker.
  const manager = readFileSync('src/lib/bridges/manager.ts', 'utf8');
  assert.doesNotMatch(manager, /from ['"][^'"]*(reconciler|health-checker|health\/issues)['"]/);
  const watch = manager.slice(manager.indexOf('export function rewireWatchTick('), manager.indexOf('export function startRewireWatch('));
  assert.match(watch, /void startRewirePass\(\);/);
});

test('a start during a failing try is not overwritten by that try\'s back-off', async () => {
  let clock = 0;
  const now = () => clock;
  let startDuringTry = false;
  const f: ReturnType<typeof connections> = connections([bridge('sonarr', 'sabnzbd', { accessMode: 'network', rewirePending: true } as Partial<FixtureBridge>)],
    { wire: async () => {
      if (startDuringTry) { clock += 1_000; f.api.requestRewire('sonarr', now); }
      return { ran: false, error: 'Could not wire sonarr → sabnzbd' };
    } });
  // Three failures: the back-off is at 2 min.
  for (const at of [0, 30_000, 90_000]) { clock = at; await f.api.rewirePendingConnections(undefined, now); }
  assert.equal(f.wired.length, 3);
  // The fourth try fails while sonarr starts: no back-off from that stale count, the next pass tries again.
  clock = 210_000;
  startDuringTry = true;
  await f.api.rewirePendingConnections(undefined, now);
  startDuringTry = false;
  clock += 5_000;
  await f.api.rewirePendingConnections(undefined, now);
  assert.equal(f.wired.length, 5, 'tried again 5 s later, not after 4 min');
  assert.match(f.warnings.join('\n'), /an app of it started meanwhile/);
  // A failure after that starts counting afresh: 30 s.
  clock += 10_000;
  await f.api.rewirePendingConnections(undefined, now);
  assert.equal(f.wired.length, 5);
  clock += 25_000;
  await f.api.rewirePendingConnections(undefined, now);
  assert.equal(f.wired.length, 6);
});

test('only one re-wiring pass runs at a time; the reconcile round does not wait for it', async () => {
  let release: () => void = () => {};
  const f = connections([bridge('sonarr', 'sabnzbd', { accessMode: 'network', rewirePending: true } as Partial<FixtureBridge>)],
    { wire: () => new Promise((resolve) => { release = () => resolve({ ran: true }); }) });
  const first = f.api.startRewirePass();
  const second = f.api.startRewirePass();
  assert.equal(first, second, 'a pass still running is joined, not started twice');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.wired, ['wire sonarr -> sabnzbd']);
  release();
  assert.deepEqual([...await first], []);
  // Once it ended, the next round starts a new one.
  assert.notEqual(f.api.startRewirePass(), first);
});

test('an uninstall undoes every active connection of the app, both ways, and reports the ones that failed', async () => {
  const f = connections([
    bridge('search', 'searxng', { accessMode: 'network' }),
    bridge('searxng', 'search', { accessMode: 'network' }),
    bridge('notes', 'searxng', { accessMode: 'network', active: false }),
  ], { wire: async (from, to) => from === 'searxng' ? { ran: false, error: `Could not unwire ${from} → ${to}` } : { ran: true } });
  const failed = await f.api.unwireAppConnections('searxng');
  // The app as the connected app (search's file) and as the consumer (its own); a waiting connection was never wired.
  assert.deepEqual(f.wired, ['unwire search -> searxng (leaving searxng)', 'unwire searxng -> search (leaving searxng)']);
  // The other app's name comes from its installed manifest; without one (this fixture), its id.
  assert.deepEqual(JSON.parse(JSON.stringify(failed)), [{ appId: 'search', name: 'search',
    message: 'Could not unwire searxng → search: the remove steps of this connection did not all run; search may still list searxng' }]);
  assert.equal(f.bridges().length, 3, 'the connections themselves stay until they are deleted');
  // Deleting them afterwards does not run the steps again; a plain delete (disconnect) still does.
  assert.equal(await f.api.deleteBridge('search-to-searxng', { unwired: true }), true);
  assert.deepEqual(f.wired.length, 2);
  assert.equal(await f.api.deleteBridge('searxng-to-search'), true);
  assert.deepEqual(f.wired.slice(2), ['unwire searxng -> search']);
});

test('an error while undoing one connection is reported, and the others are still undone', async () => {
  const f = connections([bridge('search', 'searxng', { accessMode: 'network' }), bridge('notes', 'searxng', { accessMode: 'network' })],
    { wire: async (from) => { if (from === 'search') throw new Error('lifecycle busy'); return { ran: true }; } });
  const failed = await f.api.unwireAppConnections('searxng');
  assert.deepEqual(f.wired, ['unwire search -> searxng (leaving searxng)', 'unwire notes -> searxng (leaving searxng)']);
  assert.deepEqual([...failed.map((left: { message: string }) => left.message)],
    ['Could not unwire search → searxng: the remove steps of this connection did not all run; search may still list searxng']);
});

// Nothing makes a both-ways connection any more; the direction change had no caller left.
test('PATCH /api/bridges/:id no longer changes a direction, and a new connection is one-way', async () => {
  const route = load('src/app/api/bridges/[bridgeId]/route.ts', {
    'next/server': { NextResponse: { json: (body: unknown, init?: { status?: number }) => ({ body, status: init?.status ?? 200 }) } },
    '@/lib/http/lifecycle-busy': { userOperationResponse: (_label: string, work: () => Promise<unknown>) => work() },
    '@/lib/auth/rbac': { requireAdminCsrf: async () => ({}), requireAdmin: async () => ({}) },
    '@/lib/bridges/store': { getBridge: async () => null },
    '@/lib/bridges/suggestions': { suggestAgainAfterDisconnect: async () => false }, '@/lib/bridges/disconnect': {},
    '@/lib/bridges/manager': { activateBridge: async () => null, deactivateBridge: async () => null, deleteBridge: async () => false },
  });
  const res = await route.PATCH({ json: async () => ({ direction: 'both-ways' }) }, { params: Promise.resolve({ bridgeId: 'search-to-searxng' }) });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'invalid action');
  const manager = readFileSync('src/lib/bridges/manager.ts', 'utf8');
  assert.doesNotMatch(manager, /setBridgeDirection/);
  assert.match(manager, /direction: 'one-way',/);
  assert.doesNotMatch(readFileSync('src/app/api/bridges/route.ts', 'utf8'), /direction/);
});

// ─── a connection approved while an app of it is stopped is wired when that app starts ───

/** Let the deferred wiring a pass started (not awaited) run to its end. */
async function settle(): Promise<void> {
  for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** search → searxng recorded and waiting for activation; `running` decides both Incus and whether the file can run. */
function stoppedTarget(
  fields: Partial<FixtureBridge> = {},
  wire?: (running: string[], options?: { remove?: boolean; signal?: AbortSignal }) => Promise<{ ran: boolean; error?: string; aborted?: boolean }>,
  extra: { intended?: string[] } = {},
) {
  const running = ['app-search'];
  const f = connections([bridge('search', 'searxng', { accessMode: 'network', active: false, ...fields })], {
    running, ...extra,
    // As the real wire runner: a stopped app has no address, so the file fails before any step runs.
    wire: async (_from, _to, options) => wire ? wire(running, options)
      : running.includes('app-searxng') ? { ran: true } : { ran: false, error: 'Could not wire search → searxng' },
  });
  const start = (container: string) => { if (!running.includes(container)) running.push(container); f.setRunning(running); };
  const stop = (container: string) => { running.splice(running.indexOf(container), 1); f.setRunning(running); };
  return { f, start, stop, running };
}

/**
 * A connect file that waits (an app that does not answer) until `finish`, or until its run is cancelled (`signal`), as
 * the real runner's `wait:` step does: then it answers as the wire runner does for a cancelled run.
 */
function waitingWire() {
  let finish: (answer: { ran: boolean; error?: string }) => void = () => {};
  let hold = false;
  const wire = (running: string[], options?: { remove?: boolean; signal?: AbortSignal }) => {
    if (options?.remove) return Promise.resolve({ ran: true });
    if (!running.includes('app-searxng')) return Promise.resolve({ ran: false, error: 'Could not wire search → searxng' });
    if (!hold) return Promise.resolve({ ran: true });
    return new Promise<{ ran: boolean; error?: string; aborted?: boolean }>((resolve) => {
      finish = resolve;
      options?.signal?.addEventListener('abort', () => resolve({ ran: false, error: 'Could not wire search → searxng', aborted: true }), { once: true });
    });
  };
  return { wire, hold: (on: boolean) => { hold = on; }, finish: (answer: { ran: boolean; error?: string }) => finish(answer) };
}

test('a connection approved while its target is stopped is not "Connected": it is marked and waits for the start', async () => {
  const { f } = stoppedTarget();
  const result = await f.api.connectApps('search', 'searxng', 'settings');
  assert.equal(result.activated, false, 'not wired, so not activated');
  assert.equal(result.waitingFor, 'searxng');
  const [stored] = f.bridges() as any[];
  assert.equal(stored.active, true, 'the grant is made (a stopped target keeps its reserved address)');
  assert.equal(stored.rewirePending, true);
  assert.equal(stored.wiringDeferred, true);
  assert.deepEqual(f.wired, ['wire search -> searxng'], 'the one try at the approval');
  assert.match(f.warnings.join('\n'), /search-to-searxng is approved; searxng is stopped, so it is wired when searxng starts/);
  // Settings shows which app it waits for.
  const [listed] = await f.api.withWaitingFor(f.bridges());
  assert.equal(listed.waitingFor, 'searxng');
  // A pass while searxng is still stopped runs nothing.
  assert.deepEqual([...await f.api.rewirePendingConnections()], ['search-to-searxng']);
  await settle();
  assert.equal(f.wired.length, 1);
});

test('the start of the target wires the deferred connection once, whole (no 20 s cap), and clears its marks', async () => {
  const { f, start } = stoppedTarget();
  await f.api.connectApps('search', 'searxng', 'settings');
  start('app-searxng');
  f.api.requestRewire('searxng');
  f.api.rewireWatchTick();
  await settle();
  assert.deepEqual(f.wired, ['wire search -> searxng', 'wire search -> searxng']);
  assert.deepEqual(f.deadlines, [undefined, undefined], 'the connect file gets its own limits, as on activation');
  const [stored] = f.bridges() as any[];
  assert.equal(stored.rewirePending, undefined);
  assert.equal(stored.wiringDeferred, undefined);
  assert.equal((await f.api.withWaitingFor(f.bridges()))[0].waitingFor, undefined);
  // It runs outside the apps' locks (as activation's wiring does); only clearing the marks takes them.
  const wiredAt = f.locks.lastIndexOf('wire search -> searxng');
  assert.deepEqual(f.locks.slice(wiredAt), ['wire search -> searxng', '+search', '+searxng', '+bridge-lifecycle', '-bridge-lifecycle', '-searxng', '-search']);
  // Nothing marked any more: later passes run nothing.
  await f.api.rewirePendingConnections();
  await settle();
  assert.equal(f.wired.length, 2);
});

test('a stopped consumer defers the wiring too, named as the app it waits for', async () => {
  const f = connections([bridge('search', 'searxng', { accessMode: 'network', active: false })], {
    running: ['app-searxng'], wire: async () => ({ ran: false, error: 'Could not wire search → searxng' }),
  });
  const result = await f.api.connectApps('search', 'searxng', 'settings');
  assert.equal(result.waitingFor, 'search');
  assert.equal(result.activated, false);
});

test('a wiring that fails with both apps running is not deferred: it fails as before', async () => {
  const { f, start } = stoppedTarget({}, async () => ({ ran: false, error: 'Could not wire search → searxng' }));
  start('app-searxng');
  const result = await f.api.connectApps('search', 'searxng', 'settings');
  assert.equal(result.activated, true);
  assert.equal(result.waitingFor, undefined);
  assert.equal((f.bridges()[0] as any).rewirePending, undefined, 'not marked: nothing would wire it at a start');
});

test('a deferred wiring that runs long is started once; one that fails keeps its marks and backs off', async () => {
  let finish: (answer: { ran: boolean; error?: string }) => void = () => {};
  let hold = false;
  const { f, start } = stoppedTarget({}, (running) => {
    if (!running.includes('app-searxng')) return Promise.resolve({ ran: false, error: 'Could not wire search → searxng' });
    return hold ? new Promise((resolve) => { finish = resolve; }) : Promise.resolve({ ran: true });
  });
  let clock = 1_000_000;
  const now = () => clock;
  await f.api.connectApps('search', 'searxng', 'settings');
  start('app-searxng');
  hold = true;
  await f.api.rewirePendingConnections(undefined, now);
  await settle();
  // ONLYOFFICE's first health check takes minutes: the next passes see it running and start nothing.
  assert.deepEqual([...await f.api.rewirePendingConnections(undefined, now)], ['search-to-searxng']);
  await settle();
  assert.equal(f.wired.length, 2, 'one wiring at the approval, one running now');
  finish({ ran: false, error: 'Could not wire search → searxng' });
  await settle();
  assert.equal((f.bridges()[0] as any).wiringDeferred, true, 'a failure keeps the marks');
  assert.match(f.warnings.join('\n'), /search-to-searxng is still not wired again \(try 1\); next try in 30 s/);
  clock += 10_000;
  await f.api.rewirePendingConnections(undefined, now);
  await settle();
  assert.equal(f.wired.length, 2, 'backing off');
  hold = false;
  clock += 30_000;
  await f.api.rewirePendingConnections(undefined, now);
  await settle();
  assert.equal(f.wired.length, 3);
  assert.equal((f.bridges()[0] as any).rewirePending, undefined);
});

test('an uninstall that did not complete turns a deferred mark into its own: wired again under the locks', async () => {
  const { f } = stoppedTarget();
  await f.api.connectApps('search', 'searxng', 'settings');
  assert.deepEqual([...await f.api.markConnectionsForRewire('searxng')], ['search-to-searxng']);
  const [stored] = f.bridges() as any[];
  assert.equal(stored.rewirePending, true);
  assert.equal(stored.wiringDeferred, undefined);
});

test('approving again with both apps running wires a deferred connection and clears its marks at once', async () => {
  const { f, start } = stoppedTarget();
  await f.api.connectApps('search', 'searxng', 'settings');
  start('app-searxng');
  const result = await f.api.connectApps('search', 'searxng', 'settings');
  assert.equal(result.activated, true);
  assert.equal(result.waitingFor, undefined);
  assert.equal((f.bridges()[0] as any).rewirePending, undefined);
  assert.equal((f.bridges()[0] as any).wiringDeferred, undefined);
  await f.api.rewirePendingConnections();
  await settle();
  assert.equal(f.wired.length, 2, 'the pass does not run the file a third time');
});

test('a Disconnect while a deferred wiring waits for an app cancels it at once, then its remove: steps undo it', async () => {
  const file = waitingWire();
  const { f, start } = stoppedTarget({}, file.wire);
  await f.api.connectApps('search', 'searxng', 'settings');
  start('app-searxng');
  file.hold(true);
  await f.api.rewirePendingConnections();
  await settle();
  assert.equal(f.wired.length, 2, 'the deferred wiring runs (the file waits for an app that does not answer)');
  assert.equal((await f.api.withWaitingFor(f.bridges()))[0].settingUp, true, 'Settings says it is being set up');
  // The owner presses Disconnect now: it does not wait the file's 20 minutes out.
  const deleting = f.api.deleteBridge('search-to-searxng');
  assert.equal(await Promise.race([deleting.then(() => true), settle().then(() => false)]), true, 'the Disconnect returns at once');
  assert.deepEqual(f.wired, ['wire search -> searxng', 'wire search -> searxng', 'unwire search -> searxng'],
    'the wiring was cancelled first, then the remove: steps undid it');
  assert.deepEqual(f.bridges(), []);
  assert.deepEqual(f.errors, [], 'a cancelled wiring is no failure');
  assert.deepEqual(f.warnings.filter((line: string) => /still not wired/.test(line)), [], 'and not backed off');
  // Nothing is left marked: no new wiring starts.
  await f.api.rewirePendingConnections();
  await settle();
  assert.equal(f.wired.length, 3);
});

test('a Disconnect while the deferred wiring writes waits for that write, then its remove: steps undo it', async () => {
  // Radarr's file POSTs the download client (Radarr tests it first: seconds) as the owner presses Disconnect: the
  // runner lets a write under way land (setup-runner.ts), so the remove: steps must start only after it.
  let land: () => void = () => {};
  let writing = false;
  const { f, start } = stoppedTarget({}, (running, options) => {
    if (options?.remove) return Promise.resolve({ ran: true });
    if (!running.includes('app-searxng')) return Promise.resolve({ ran: false, error: 'Could not wire search → searxng' });
    if (!writing) return Promise.resolve({ ran: true });
    // The cancel is seen, but the run ends only once the POST under way answers.
    let cancelled = false;
    options?.signal?.addEventListener('abort', () => { cancelled = true; }, { once: true });
    return new Promise((resolve) => { land = () => resolve(cancelled ? { ran: false, error: 'Could not wire search → searxng', aborted: true } : { ran: true }); });
  });
  await f.api.connectApps('search', 'searxng', 'settings');
  start('app-searxng');
  writing = true;
  await f.api.rewirePendingConnections();
  await settle();
  assert.equal(f.wired.length, 2);
  const deleting = f.api.deleteBridge('search-to-searxng');
  assert.equal(await Promise.race([deleting.then(() => true), settle().then(() => false)]), false, 'waits for the write under way');
  assert.deepEqual(f.wired.slice(2), [], 'no remove: step before the write landed');
  land();
  await deleting;
  assert.deepEqual(f.wired, ['wire search -> searxng', 'wire search -> searxng', 'unwire search -> searxng'],
    'the write landed first, then the remove: steps undid it');
  assert.deepEqual(f.bridges(), []);
});

test('a deferred wiring ends when its consumer stops or starts again; the file\'s own restart does not end it', async () => {
  // The consumer (search) restarts while the file waits: the prober's or a crash loop's restart.
  let file = waitingWire();
  let target = stoppedTarget({}, file.wire);
  await target.f.api.connectApps('search', 'searxng', 'settings');
  target.start('app-searxng');
  file.hold(true);
  await target.f.api.rewirePendingConnections();
  await settle();
  assert.equal(target.f.wired.length, 2);
  await target.f.tick();
  await settle();
  assert.equal((await target.f.api.withWaitingFor(target.f.bridges()))[0].settingUp, true, 'still running: the same start');
  target.f.restart('app-search');
  await target.f.tick();
  await settle();
  assert.equal((await target.f.api.withWaitingFor(target.f.bridges()))[0].settingUp, undefined, 'it ended');
  assert.equal((target.f.bridges()[0] as any).wiringDeferred, true, 'still marked: tried again later');
  assert.match(target.f.warnings.join('\n'), /search-to-searxng's wiring stopped: search stopped or started again \(try 1\); next try in 30 s/);
  assert.equal((target.f.bridges()[0] as any).lastWiring, undefined, 'nothing recorded: it did not fail');
  // The consumer stops while the file waits: ended too.
  file = waitingWire();
  target = stoppedTarget({}, file.wire);
  await target.f.api.connectApps('search', 'searxng', 'settings');
  target.start('app-searxng');
  file.hold(true);
  await target.f.api.rewirePendingConnections();
  await settle();
  target.stop('app-search');
  await target.f.tick();
  await settle();
  assert.equal((await target.f.api.withWaitingFor(target.f.bridges()))[0].settingUp, undefined);
  // The file restarts its own app (a `restart:` step): the new start is watched from then on, the wiring goes on.
  file = waitingWire();
  const intended: string[] = [];
  target = stoppedTarget({}, file.wire, { intended });
  await target.f.api.connectApps('search', 'searxng', 'settings');
  target.start('app-searxng');
  file.hold(true);
  await target.f.api.rewirePendingConnections();
  await settle();
  intended.push('search');
  target.f.restart('app-search');
  await target.f.tick();
  await settle();
  intended.length = 0;
  await target.f.tick();
  await settle();
  assert.equal((await target.f.api.withWaitingFor(target.f.bridges()))[0].settingUp, true, 'its own restart is no new start');
  file.finish({ ran: true });
  await settle();
  assert.equal((target.f.bridges()[0] as any).rewirePending, undefined, 'wired, marks cleared');
});

test('three automatic restarts start a deferred wiring once; only the owner\'s start or a success clears its back-off', async () => {
  // The watch's pass runs on the real clock: this one starts there.
  let clock = Date.now();
  const now = () => clock;
  const file = waitingWire();
  const { f, start } = stoppedTarget({}, file.wire);
  await f.api.connectApps('search', 'searxng', 'settings');
  start('app-searxng');
  file.hold(true);
  await f.api.rewirePendingConnections(undefined, now);
  await settle();
  assert.equal(f.wired.length, 2, 'the approval\'s try, and the deferred wiring now');
  for (let restart = 0; restart < 3; restart++) {
    // The prober restarts search (a crash loop pauses it after three); YouEye's own restart asks for its connections
    // as an automatic one (the DNS repair's restart does), and the reconcile pass runs.
    clock += 5_000;
    f.restart('app-search');
    await f.tick();
    await settle();
    f.api.requestRewire('search', now, { owner: false });
    f.api.rewireWatchTick();
    await settle();
    await f.api.rewirePendingConnections(undefined, now);
    await settle();
  }
  assert.equal(f.wired.length, 2, 'not started again at each restart');
  // The owner starts it: tried at once.
  f.api.requestRewire('search', now);
  await f.api.rewirePendingConnections(undefined, now);
  await settle();
  assert.equal(f.wired.length, 3);
  file.finish({ ran: true });
  await settle();
  assert.equal((f.bridges()[0] as any).rewirePending, undefined);
  // The DNS repair's restart is YouEye's own: it leaves the crash-loop count and the back-off.
  const dnsRepair = readFileSync('src/lib/bridges/dns-repair.ts', 'utf8');
  assert.match(dnsRepair, /controlInstalledApp\(appId, 'restart', by, \{ automatic: true \}\)/);
  const lifecycle = readFileSync('src/lib/apps/lifecycle.ts', 'utf8');
  assert.match(lifecycle, /\(action === 'start' \|\| action === 'restart'\) && !options\.automatic\) appReconciler\(\)\.resetCrashLoop/);
});

test('a Disconnect that comes while the pass resolves the container names is not followed by the deferred wiring', async () => {
  let gate: Promise<void> | null = null;
  let release: () => void = () => {};
  const running = ['app-search'];
  const f = connections([bridge('search', 'searxng', { accessMode: 'network', active: false })], {
    running,
    metadataGate: () => gate ?? undefined,
    wire: async (_from, _to, options) => options?.remove || running.includes('app-searxng') ? { ran: true } : { ran: false, error: 'Could not wire search → searxng' },
  });
  await f.api.connectApps('search', 'searxng', 'settings');
  running.push('app-searxng'); f.setRunning(running);
  // The pass reaches the connection (not deferred, not being removed) and awaits the container names.
  gate = new Promise((resolve) => { release = () => { gate = null; resolve(); }; });
  const pass = f.api.rewirePendingConnections();
  await settle();
  assert.equal(f.wired.length, 1, 'the pass waits on the names');
  // The owner presses Disconnect now, before the deferred wiring is registered.
  const deleting = f.api.deleteBridge('search-to-searxng');
  await settle();
  release();
  await pass;
  await deleting;
  await settle();
  assert.deepEqual(f.wired, ['wire search -> searxng', 'unwire search -> searxng'],
    'the remove: steps are not followed by the connect file');
  assert.deepEqual(f.bridges(), []);
  await f.api.rewirePendingConnections();
  await settle();
  assert.equal(f.wired.length, 2);
});

test('no deferred wiring starts for a connection being removed, nor while an app of it is held', async () => {
  const held: string[] = [];
  const running = ['app-search'];
  const f = connections([bridge('search', 'searxng', { accessMode: 'network', active: false })], {
    running, held,
    wire: async (_from, _to, options) => options?.remove || running.includes('app-searxng') ? { ran: true } : { ran: false, error: 'Could not wire search → searxng' },
  });
  await f.api.connectApps('search', 'searxng', 'settings');
  running.push('app-searxng'); f.setRunning(running);
  // searxng's uninstall (or update) holds it: the pass leaves the connection marked, and runs nothing.
  held.push('searxng');
  await f.api.rewirePendingConnections();
  await settle();
  assert.equal(f.wired.length, 1);
  assert.equal((f.bridges()[0] as any).wiringDeferred, true);
  held.length = 0;
  await f.api.rewirePendingConnections();
  await settle();
  assert.equal(f.wired.length, 2);
  assert.equal((f.bridges()[0] as any).rewirePending, undefined);
});

// ─── a connect file that fails is recorded on the connection, with its reason ───

const FAILED_WIRE = {
  ran: false, error: 'Could not wire search → searxng', step: 'setup/connect-searxng.yaml step 2 (http)',
  reason: 'POST /api/v1/applications returned HTTP 400: API Key is invalid',
};

test('an activation whose connect file fails stays active, answers failed with the reason, and stores it; a later success stores ok', async () => {
  let answer: { ran: boolean; error?: string; step?: string; reason?: string } = FAILED_WIRE;
  const f = connections([bridge('search', 'searxng', { accessMode: 'network' })], {
    running: ['app-search', 'app-searxng'], wire: async () => answer,
  });
  const failed = await f.api.activateBridge('search-to-searxng');
  assert.equal(failed.bridge.active, true, 'the activation stands');
  assert.deepEqual({ ...failed.wiring }, { state: 'failed', step: FAILED_WIRE.step, reason: FAILED_WIRE.reason });
  const stored = (f.bridges()[0] as any).lastWiring;
  assert.equal(stored.state, 'failed');
  assert.equal(stored.step, FAILED_WIRE.step);
  assert.equal(stored.reason, FAILED_WIRE.reason);
  assert.ok(!Number.isNaN(Date.parse(stored.at)));
  assert.deepEqual({ ...failed.bridge.lastWiring }, { ...stored }, 'the answer carries the stored record');
  // connectApps (Settings' Approve, `youeye app connect`, a bundle, a restore) says so too, and is still activated.
  const connected = await f.api.connectApps('search', 'searxng', 'settings');
  assert.equal(connected.activated, true);
  assert.deepEqual({ ...connected.setupFailed }, { step: FAILED_WIRE.step, reason: FAILED_WIRE.reason });
  // Try again after the app is fixed: ok.
  answer = { ran: true };
  const fixed = await f.api.activateBridge('search-to-searxng');
  assert.deepEqual({ ...fixed.wiring }, { state: 'ok' });
  assert.equal((f.bridges()[0] as any).lastWiring.state, 'ok');
  assert.equal((f.bridges()[0] as any).lastWiring.reason, undefined);
  assert.equal((await f.api.connectApps('search', 'searxng', 'settings')).setupFailed, undefined);
});

test('a connection without a connect file gets no result; one that had a failure gets ok; deactivating forgets it', async () => {
  const f = connections([bridge('search', 'searxng', { accessMode: 'network' })], { running: ['app-search', 'app-searxng'] });
  assert.deepEqual({ ...(await f.api.activateBridge('search-to-searxng')).wiring }, { state: 'ok' });
  assert.equal((f.bridges()[0] as any).lastWiring, undefined, 'nothing ran, nothing to say');
  f.setBridges([bridge('search', 'searxng', { accessMode: 'network', lastWiring: { state: 'failed', at: '2026-12-01T00:00:00Z', reason: 'old' } } as any)]);
  await f.api.activateBridge('search-to-searxng');
  assert.equal((f.bridges()[0] as any).lastWiring.state, 'ok', 'an old failure does not outlive a run that worked');
  await f.api.deactivateBridge('search-to-searxng');
  assert.equal((f.bridges()[0] as any).active, false);
  assert.equal((f.bridges()[0] as any).lastWiring, undefined);
});

test('a wiring deferred to a stopped app clears an earlier failure; its later run at the start records how it went', async () => {
  let fail = true;
  const { f, start } = stoppedTarget({ lastWiring: { state: 'failed', at: '2026-12-01T00:00:00Z', reason: 'old' } } as any,
    async (running) => !running.includes('app-searxng') ? { ran: false, error: 'Could not wire search → searxng', reason: 'no address' }
      : fail ? FAILED_WIRE : { ran: true });
  const result = await f.api.connectApps('search', 'searxng', 'settings');
  assert.equal(result.waitingFor, 'searxng');
  assert.equal(result.setupFailed, undefined, 'waiting for a start is not a failed setup');
  assert.equal((f.bridges()[0] as any).lastWiring, undefined);
  // searxng starts and the deferred file fails: recorded, marks kept for the retry.
  start('app-searxng');
  await f.api.rewirePendingConnections();
  await settle();
  const [failed] = f.bridges() as any[];
  assert.equal(failed.wiringDeferred, true);
  assert.equal(failed.lastWiring.state, 'failed');
  assert.equal(failed.lastWiring.reason, FAILED_WIRE.reason);
  // The next try (after its back-off) works: ok, marks cleared.
  fail = false;
  await f.api.rewirePendingConnections(undefined, () => Date.now() + 60_000);
  await settle();
  const [wired] = f.bridges() as any[];
  assert.equal(wired.rewirePending, undefined);
  assert.equal(wired.lastWiring.state, 'ok');
});

test('the locked re-wiring after an uninstall that did not complete records a failure and the success that follows', async () => {
  let answer: { ran: boolean; error?: string; step?: string; reason?: string } = FAILED_WIRE;
  const f = connections([bridge('search', 'searxng', { accessMode: 'network', rewirePending: true, lastWiring: { state: 'ok', at: '2026-12-01T00:00:00Z' } } as Partial<FixtureBridge>)], {
    running: ['app-search', 'app-searxng'], wire: async () => answer,
  });
  // The uninstall's mark clears what was known: its remove: steps undid the wiring.
  await f.api.markConnectionsForRewire('searxng');
  assert.equal((f.bridges()[0] as any).lastWiring, undefined);
  await f.api.rewirePendingConnections();
  const [failed] = f.bridges() as any[];
  assert.equal(failed.rewirePending, true, 'still marked');
  assert.equal(failed.lastWiring.state, 'failed');
  assert.equal(failed.lastWiring.step, FAILED_WIRE.step);
  answer = { ran: true };
  await f.api.rewirePendingConnections(undefined, () => Date.now() + 60_000);
  const [wired] = f.bridges() as any[];
  assert.equal(wired.rewirePending, undefined);
  assert.equal(wired.lastWiring.state, 'ok');
});

test('a result for a connection disconnected while its file ran is not written', async () => {
  const f = connections([bridge('search', 'searxng', { accessMode: 'network' })], {
    running: ['app-search', 'app-searxng'],
    wire: async () => {
      // Disconnected (or deactivated) meanwhile.
      f.setBridges([bridge('search', 'searxng', { accessMode: 'network', active: false })]);
      return FAILED_WIRE;
    },
  });
  const result = await f.api.activateBridge('search-to-searxng');
  assert.equal(result.wiring.state, 'failed', 'the answer still says what this run saw');
  assert.equal((f.bridges()[0] as any).lastWiring, undefined);
});

test('a result that no longer applies is not written: approved again, a later run recorded, an uninstall marked it', async () => {
  const run = (meanwhile: (f: ReturnType<typeof connections>) => void) => {
    const f = connections([bridge('search', 'searxng', { accessMode: 'network' })], {
      running: ['app-search', 'app-searxng'],
      wire: async () => { meanwhile(f); return FAILED_WIRE; },
    });
    return f;
  };
  // Disconnected and approved again while the file ran: another connection with the same id.
  const again = run((f) => f.setBridges([bridge('search', 'searxng', { accessMode: 'network', approvedAt: '2026-12-02T09:00:00Z' })]));
  assert.equal((await again.api.activateBridge('search-to-searxng')).wiring.state, 'failed');
  assert.equal((again.bridges()[0] as any).lastWiring, undefined);
  // A run that started later (Try again during a slow deferred run) recorded first: the older result does not win.
  const later = { state: 'ok', at: new Date(Date.now() + 60_000).toISOString(), startedAt: new Date(Date.now() + 30_000).toISOString() };
  const newer = run((f) => f.setBridges([bridge('search', 'searxng', { accessMode: 'network', lastWiring: later } as any)]));
  await newer.api.activateBridge('search-to-searxng');
  assert.deepEqual({ ...(newer.bridges()[0] as any).lastWiring }, later);
  // An uninstall marked it while the file ran: its wiring was undone, so "runs again" applies, not this result.
  const marked = run((f) => f.setBridges([bridge('search', 'searxng', { accessMode: 'network', rewirePending: true })]));
  await marked.api.activateBridge('search-to-searxng');
  assert.equal((marked.bridges()[0] as any).lastWiring, undefined);
  assert.equal((marked.bridges()[0] as any).rewirePending, true);
});

test('of two overlapping runs the one started later is kept, also when the earlier one ends first', async () => {
  // A pass's slow deferred file (R1) started before this Try again (R2), failed and recorded while R2 ran: R1 ended
  // after R2 started, but started before it. R2 ends second and is the result.
  const before = Date.now();
  const r1 = { state: 'failed', at: new Date(before + 60_000).toISOString(), startedAt: new Date(before - 60_000).toISOString(),
    step: FAILED_WIRE.step, reason: FAILED_WIRE.reason };
  const f = connections([bridge('search', 'searxng', { accessMode: 'network', rewirePending: true, wiringDeferred: true } as any)], {
    running: ['app-search', 'app-searxng'],
    wire: async () => {
      f.setBridges([bridge('search', 'searxng', { accessMode: 'network', rewirePending: true, wiringDeferred: true, lastWiring: r1 } as any)]);
      return { ran: true };
    },
  });
  assert.equal((await f.api.activateBridge('search-to-searxng')).wiring.state, 'ok');
  const [wired] = f.bridges() as any[];
  assert.equal(wired.lastWiring.state, 'ok', 'the run that wired it last is what the connection says');
  assert.ok(wired.lastWiring.startedAt >= new Date(before).toISOString() && wired.lastWiring.startedAt <= wired.lastWiring.at);
  assert.equal(wired.rewirePending, undefined, 'its marks are cleared: nothing runs it again');
});

test('a manifest that cannot be read says nothing: an earlier failure stays', async () => {
  const old = { state: 'failed', at: '2026-12-01T00:00:00Z', reason: 'API Key is invalid' };
  const f = connections([bridge('search', 'searxng', { accessMode: 'network', lastWiring: old } as any)], {
    running: ['app-search', 'app-searxng'], wire: async () => ({ ran: false, unread: true }) as any,
  });
  await f.api.activateBridge('search-to-searxng');
  assert.deepEqual({ ...(f.bridges()[0] as any).lastWiring }, old);
});

test('Try again that works on a connection an uninstall marked clears the mark: the pass need not run the file again', async () => {
  const f = connections([bridge('search', 'searxng', { accessMode: 'network', rewirePending: true,
    lastWiring: { state: 'failed', at: '2026-12-01T00:00:00Z', reason: 'old' } } as any)], {
    running: ['app-search', 'app-searxng'], wire: async () => ({ ran: true }),
  });
  assert.equal((await f.api.activateBridge('search-to-searxng')).wiring.state, 'ok');
  const [wired] = f.bridges() as any[];
  assert.equal(wired.rewirePending, undefined);
  assert.equal(wired.wiringDeferred, undefined);
  assert.equal(wired.lastWiring.state, 'ok');
});

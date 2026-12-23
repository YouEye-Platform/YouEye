import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  addForwardAuthToRoute,
  addRoute,
  addScopedAppGrantRoute,
  ensureHeaderStrippingRoute,
  ensureIdentityRoute,
  ensurePingRoute,
  ensureScopedAppGrantDenyRoute,
  ensureSetupHttpServer,
  getConfig,
  getRoutes,
  loadExternalCert,
  reconcileManagedRoutes,
  removeExternalCert,
  removeRoute,
  setDefaultRoute,
  setConfig,
  setDomain,
} from '../src/lib/caddy/client';
import { withCaddyMutation } from '../src/lib/caddy/serial';
import { repairStartupRoutes } from '../src/lib/incus/startup-reconciliation';
import { controlPanelCaddyfile } from '../src/lib/caddy/caddyfile';
import {
  applySetupHttpServer,
  canonicalJSON,
  hasClientAddressListenerWrappers,
  INTERNAL_CERT_LIFETIME_NS,
  IPV4_HOST_PATTERN,
  MDNS_HOST_PATTERN,
  mainServerName,
  routeServers,
  SETUP_HTTP_SERVER,
  setupHttpServer,
  STRIPPED_REQUEST_HEADERS,
} from '../src/lib/caddy/servers';
import type { CaddyConfig } from '../src/lib/caddy/types';
import { startSetupHttpServerConvergence } from '../src/lib/caddy/setup-http-startup';
import { tlsPermissionEndpoint } from '../src/lib/caddy/tls-permission';

const CONTROL_DIAL = '10.45.18.16:3000';

/** Caddy's JSON output: Go encodes maps with sorted keys, so `setup_http` comes before `srv0`. */
const caddyJSON = canonicalJSON;

/** What `caddy adapt` makes of `controlPanelCaddyfile` (Caddy 2.11): one :443 server, srv0. */
function adaptedCaddyfile(): CaddyConfig {
  return {
    admin: { listen: '10.45.18.13:2019', origins: ['10.45.18.13:2019'] },
    apps: {
      http: {
        servers: {
          srv0: {
            listen: [':443'],
            // Checked with `caddy adapt` on a box (Caddy 2.11.4).
            listener_wrappers: [{ wrapper: 'proxy_protocol', allow: ['127.0.0.1/32'] }, { wrapper: 'tls' }],
            routes: [{ handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: CONTROL_DIAL }] }] }],
            tls_connection_policies: [{}],
            automatic_https: { disable_redirects: true },
          },
        },
      },
      tls: {
        automation: {
          policies: [{ on_demand: true, issuers: [{ module: 'internal', lifetime: INTERNAL_CERT_LIFETIME_NS }] }],
          on_demand: { permission: { module: 'http', endpoint: 'http://10.45.18.16:3000/api/setup/config' } },
        },
      },
      pki: { certificate_authorities: { local: { intermediate_lifetime: 30 * 24 * 3600 * 1e9 } } },
    } as CaddyConfig['apps'],
  };
}

async function withFixtures(initial: CaddyConfig, run: (current: () => CaddyConfig, writes: () => number) => Promise<void>): Promise<void> {
  let body = caddyJSON(initial);
  let writes = 0;
  const caddy = http.createServer((req, res) => {
    const etag = `"${createHash('sha256').update(body).digest('hex')}"`;
    if (req.method === 'GET' && req.url === '/config/') {
      res.setHeader('content-type', 'application/json');
      res.setHeader('etag', etag);
      res.end(body);
      return;
    }
    if (req.method === 'POST' && req.url === '/config/') {
      if (req.headers['if-match'] !== etag) {
        res.statusCode = 412;
        res.end();
        return;
      }
      let next = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { next += chunk; });
      req.on('end', () => {
        body = caddyJSON(JSON.parse(next));
        writes++;
        res.end();
      });
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  const dir = await mkdtemp(join(tmpdir(), 'setup-http-incus-'));
  const socket = join(dir, 'incus.sock');
  const incus = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/1.0/networks/incusbr0') {
      res.end(JSON.stringify({ type: 'sync', metadata: { config: { 'ipv4.address': '10.45.18.1/24' } } }));
      return;
    }
    res.end(JSON.stringify({ type: 'error', error_code: 404, error: 'not found' }));
  });
  await new Promise<void>((resolve) => caddy.listen(0, '127.0.0.1', resolve));
  await new Promise<void>((resolve) => incus.listen(socket, resolve));
  const address = caddy.address();
  assert.ok(address && typeof address === 'object');
  const previous = { admin: process.env.CADDY_ADMIN_URL, socket: process.env.INCUS_SOCKET, https: process.env.INCUS_HTTPS_URL };
  process.env.CADDY_ADMIN_URL = `http://127.0.0.1:${address.port}`;
  process.env.INCUS_SOCKET = socket;
  delete process.env.INCUS_HTTPS_URL;
  try {
    await run(() => JSON.parse(body) as CaddyConfig, () => writes);
  } finally {
    for (const [key, value] of [['CADDY_ADMIN_URL', previous.admin], ['INCUS_SOCKET', previous.socket], ['INCUS_HTTPS_URL', previous.https]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new Promise<void>((resolve) => caddy.close(() => resolve()));
    await new Promise<void>((resolve) => incus.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
}

function assertLayout(config: CaddyConfig, step: string): void {
  const servers = config.apps?.http?.servers ?? {};
  assert.deepEqual(Object.keys(servers).sort(), [SETUP_HTTP_SERVER, 'srv0'], `${step}: servers`);
  assert.deepEqual(servers[SETUP_HTTP_SERVER], setupHttpServer(CONTROL_DIAL), `${step}: :80 setup server is canonical`);
  assert.deepEqual(servers.srv0.listen, [':443'], `${step}: main server stays on :443`);
  assert.equal(servers.srv0.automatic_https?.disable_redirects, true, `${step}: Caddy adds no redirects of its own`);
  assert.ok(hasClientAddressListenerWrappers(servers.srv0), `${step}: :443 reads a PROXY header first`);
  assert.ok(hasClientAddressListenerWrappers(servers[SETUP_HTTP_SERVER]), `${step}: :80 reads a PROXY header first`);
  for (const policy of config.apps?.tls?.automation?.policies ?? []) {
    for (const issuer of policy.issuers ?? []) {
      if (issuer.module === 'internal') assert.equal(issuer.lifetime, INTERNAL_CERT_LIFETIME_NS, `${step}: 7-day leaves`);
    }
  }
  assert.ok((config.apps as Record<string, unknown>).pki, `${step}: pki app (30-day intermediate) kept`);
  assert.deepEqual(config.apps?.tls?.automation?.on_demand?.permission,
    { module: 'http', endpoint: tlsPermissionEndpoint(CONTROL_DIAL) }, `${step}: certificates only for the box's names`);
}

test('the Caddyfile uses permission http, 7-day leaves, a 30-day intermediate and no automatic redirects', () => {
  const caddyfile = controlPanelCaddyfile('10.45.18.13:2019', '10.45.18.16');
  assert.match(caddyfile, /^ {4}auto_https disable_redirects$/m);
  assert.match(caddyfile, /pki \{\n\s+ca local \{\n\s+intermediate_lifetime 30d\n\s+\}\n\s+\}/);
  // Caddy's PermissionByHTTP takes the endpoint as its one argument (no block).
  assert.match(caddyfile, /on_demand_tls \{\n\s+permission http http:\/\/10\.45\.18\.16:3000\/api\/setup\/config\n\s+\}/);
  assert.doesNotMatch(caddyfile, /\bask\b/);
  assert.match(caddyfile, /issuer internal \{\n\s+lifetime 7d\n\s+\}/);
  assert.match(caddyfile, /admin 10\.45\.18\.13:2019 \{\n\s+origins 10\.45\.18\.13:2019\n\s+\}/);
  assert.equal(INTERNAL_CERT_LIFETIME_NS, 7 * 24 * 3600 * 1e9);
});

test('the :80 setup server proxies the IP and youeye(-N).local to the Control Panel and redirects everything else', () => {
  const server = setupHttpServer(CONTROL_DIAL);
  assert.deepEqual(server.listen, [':80']);
  const [strip, local, redirect] = server.routes;
  assert.equal(strip.handle[0].handler, 'headers');
  assert.ok(((strip.handle[0] as { request: { delete: string[] } }).request.delete).includes('X-Ui-Bridge-Token'));
  assert.equal(strip.match, undefined, 'strip runs for every request');
  assert.deepEqual(local.match, [
    { header_regexp: { Host: { pattern: MDNS_HOST_PATTERN } } },
    { header_regexp: { Host: { pattern: IPV4_HOST_PATTERN } } },
  ]);
  // A Control Panel restart is ridden out, not answered with 502.
  assert.deepEqual(local.handle, [{
    handler: 'reverse_proxy', upstreams: [{ dial: CONTROL_DIAL }], load_balancing: { try_duration: '10s', try_interval: '250ms' },
    // Its streams outlive a reload, as every write gives every proxy (`applyProxyStreamCloseDelay`).
    stream_close_delay: '10m',
  }]);
  assert.equal(local.terminal, true);
  assert.equal(redirect.match, undefined);
  assert.deepEqual(redirect.handle, [{
    handler: 'static_response', status_code: 308,
    headers: { Location: ['https://{http.request.host}{http.request.uri}'] },
  }]);
  const ipHost = new RegExp(IPV4_HOST_PATTERN);
  for (const host of ['192.168.1.50', '192.168.1.50:80', '10.0.0.2:8080']) assert.ok(ipHost.test(host), host);
  for (const host of ['youeye.local', 'sandy-spring.ui.bingo', '192.168.1.50.nip.io', '[fe80::1]']) assert.ok(!ipHost.test(host), host);
  // Go RE2's leading (?i) is JavaScript's `i` flag.
  assert.ok(MDNS_HOST_PATTERN.startsWith('(?i)'));
  const mdnsHost = new RegExp(MDNS_HOST_PATTERN.slice(4), 'i');
  for (const host of ['youeye.local', 'youeye.local:80', 'YouEye-2.local', 'youeye-1234.local:8080']) assert.ok(mdnsHost.test(host), host);
  // Any other .local name may be a platform domain: it is redirected to HTTPS like every named host.
  for (const host of ['foo.local', 'youeye-12345.local', 'myyoueye.local', 'youeye.local.evil.example', 'control.youeye.local', '192.168.1.50']) {
    assert.ok(!mdnsHost.test(host), host);
  }
});

test('writers pick the :443 server by listen address, never by key order', () => {
  const config: CaddyConfig = { apps: { http: { servers: {
    [SETUP_HTTP_SERVER]: setupHttpServer(CONTROL_DIAL),
    srv0: { listen: [':443'], routes: [] },
  } } } };
  assert.equal(Object.keys(JSON.parse(caddyJSON(config)).apps.http.servers)[0], SETUP_HTTP_SERVER);
  assert.equal(mainServerName(JSON.parse(caddyJSON(config))), 'srv0');
  assert.deepEqual(routeServers(config), [config.apps!.http!.servers!.srv0]);
  // A Caddy that fell back to its stock :80 config: the stock server becomes the main one, and loses :80.
  const stock: CaddyConfig = { apps: { http: { servers: { srv0: { listen: [':80'], routes: [] } } } } };
  assert.equal(mainServerName(stock), 'srv0');
  assert.equal(applySetupHttpServer(stock, CONTROL_DIAL), true);
  assert.deepEqual(stock.apps!.http!.servers!.srv0.listen, []);
  assert.equal(applySetupHttpServer(stock, CONTROL_DIAL), false, 'idempotent');
  assert.equal(mainServerName({}), 'srv0');
});

test('every Caddy writer keeps the :80 setup server and the :443 main server apart', async () => {
  await withFixtures(adaptedCaddyfile(), async (current) => {
    await setDefaultRoute('youeye-control', 3000);
    assertLayout(current(), 'setDefaultRoute');
    await ensurePingRoute('youeye-control', 3000);
    assertLayout(current(), 'ensurePingRoute');
    await ensureHeaderStrippingRoute();
    assertLayout(current(), 'ensureHeaderStrippingRoute');
    assert.equal(current().apps!.http!.servers!.srv0.routes[0]['@id'], 'security-header-strip');
    assert.ok(current().apps!.http!.servers!.srv0.routes.some((route) => route['@id'] === 'api-ping-route'));

    await setDomain('box.example.test');
    assertLayout(current(), 'setDomain');
    await reconcileManagedRoutes('box.example.test', {
      ready: async () => {}, verify: async () => {}, pointerDeployed: async () => false,
    });
    assertLayout(current(), 'reconcileManagedRoutes');
    await ensureIdentityRoute('id.box.example.test');
    assertLayout(current(), 'ensureIdentityRoute');
    const { route } = await addRoute({ hostname: 'notes.box.example.test', path: '/*', upstream: '10.45.18.40', port: 3000 });
    assertLayout(current(), 'addRoute');
    // Before 0.6.21 an app install's addRoute dropped the global header strip (no matcher, no proxy).
    assert.equal(current().apps!.http!.servers!.srv0.routes[0]['@id'], 'security-header-strip', 'addRoute keeps the strip');
    await addForwardAuthToRoute('notes.box.example.test', { upstreamDial: CONTROL_DIAL, uri: '/forward-auth/caddy', copyHeaders: ['X-Youeye-User'] });
    assertLayout(current(), 'addForwardAuthToRoute');
    await addScopedAppGrantRoute({ id: 'app-grant-notes', hostname: 'notes.box.example.test', upstreamDial: '10.45.18.40:3000', paths: ['/api/*'], appToken: 'token' });
    await ensureScopedAppGrantDenyRoute();
    assertLayout(current(), 'scoped app grants');
    await loadExternalCert('certificate', 'key', ['box.example.test', '*.box.example.test']);
    assertLayout(current(), 'loadExternalCert');
    assert.equal(current().apps!.http!.servers!.srv0.tls_connection_policies![0].certificate_selection?.any_tag?.[0], 'external');
    await removeExternalCert();
    assertLayout(current(), 'removeExternalCert');

    assert.ok((await getRoutes()).every((proxy) => !proxy.id.startsWith('setup-http')), 'setup routes are not app routes');
    await removeRoute(route.id);
    assertLayout(current(), 'removeRoute');

    // A full rebuild from the Caddyfile (Caddy redeployed) drops :80 until the next writer puts it back.
    const before = current();
    await withFixtures(adaptedCaddyfile(), async (rebuilt, writes) => {
      await ensureSetupHttpServer();
      assertLayout(rebuilt(), 'ensureSetupHttpServer');
      assert.equal(writes(), 1);
      await ensureSetupHttpServer();
      assert.equal(writes(), 1, 'no write when already converged');
    });
    assert.deepEqual(before.apps!.http!.servers![SETUP_HTTP_SERVER], setupHttpServer(CONTROL_DIAL));
  });
});

test('the Control Panel start keeps the permission every release answers, and writes back the 0.6.21 development one', async () => {
  // A box on 0.6.20 or earlier asks /api/setup/config: nothing to write, so an update that fails after the new Control
  // Panel started and recovers leaves Caddy asking what the old release answers.
  await withFixtures(adaptedCaddyfile(), async (current) => {
    assert.equal(current().apps!.tls!.automation!.on_demand!.permission!.endpoint, 'http://10.45.18.16:3000/api/setup/config');
    await ensureSetupHttpServer();
    assert.equal(current().apps!.tls!.automation!.on_demand!.permission!.endpoint, 'http://10.45.18.16:3000/api/setup/config');
  });
  // A 0.6.21 development build wrote /api/internal/tls-permission, which 0.6.20 answers 401.
  const dev = adaptedCaddyfile();
  dev.apps!.tls!.automation!.on_demand = { permission: { module: 'http', endpoint: 'http://10.45.18.16:3000/api/internal/tls-permission' } };
  await withFixtures(dev, async (current, writes) => {
    await ensureSetupHttpServer();
    assert.equal(current().apps!.tls!.automation!.on_demand!.permission!.endpoint, 'http://10.45.18.16:3000/api/setup/config');
    const count = writes();
    await ensureSetupHttpServer();
    assert.equal(writes(), count, 'no write when already converged');
  });
  // An endpoint the owner set themself is left as it is.
  const own = adaptedCaddyfile();
  own.apps!.tls!.automation!.on_demand = { permission: { module: 'http', endpoint: 'http://10.45.18.50:8080/ask' } };
  await withFixtures(own, async (current) => {
    await ensureSetupHttpServer();
    await setDomain('box.example.test');
    assert.equal(current().apps!.tls!.automation!.on_demand!.permission!.endpoint, 'http://10.45.18.50:8080/ask');
  });
});

/** A box set up before the setup server existed: Caddy's autosave has srv0 on :443 and its own redirects. */
function preSetupServerConfig(disableRedirects: boolean): CaddyConfig {
  const config = adaptedCaddyfile();
  const srv0 = config.apps!.http!.servers!.srv0;
  srv0.routes = [{ '@id': 'default-catchall', handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: CONTROL_DIAL }] }] }];
  if (disableRedirects) srv0.automatic_https = { disable_redirects: true };
  else delete srv0.automatic_https;
  return config;
}

test('app-to-app grant routes strip every service-auth header, and a grant written before 0.6.21 is fixed', async () => {
  const wanted = ['X-Youeye-App-Token', ...STRIPPED_REQUEST_HEADERS];
  const grantDeletes = (config: CaddyConfig, id: string) => {
    const route = config.apps!.http!.servers!.srv0.routes!.find((r) => r['@id'] === id)!;
    return (route.handle as any[]).find((h) => h.handler === 'reverse_proxy').headers.request.delete;
  };
  await withFixtures(adaptedCaddyfile(), async (current) => {
    await ensureHeaderStrippingRoute();
    await addScopedAppGrantRoute({ id: 'app-grant-notes-to-wiki', hostname: 'wiki.box.example.test', upstreamDial: '10.45.18.41:3000', paths: ['/api/*'], appToken: 'token' });
    assert.deepEqual(grantDeletes(current(), 'app-grant-notes-to-wiki'), wanted);
    assert.ok(grantDeletes(current(), 'app-grant-notes-to-wiki').includes('X-Youeye-User'));

    // The shape a box holds from before: only the token deleted. The start-up repair gives it the full list.
    const old = current();
    const route = old.apps!.http!.servers!.srv0.routes!.find((r) => r['@id'] === 'app-grant-notes-to-wiki')!;
    (route.handle as any[]).find((h) => h.handler === 'reverse_proxy').headers.request.delete = ['X-Youeye-App-Token'];
    await withFixtures(old, async (fixed, writes) => {
      await ensureScopedAppGrantDenyRoute();
      assert.deepEqual(grantDeletes(fixed(), 'app-grant-notes-to-wiki'), wanted);
      assert.equal(writes(), 1);
      await ensureScopedAppGrantDenyRoute();
      assert.equal(writes(), 1, 'no write when already converged');
      const deny = fixed().apps!.http!.servers!.srv0.routes!.find((r) => r['@id'] === 'app-grant-token-deny')!;
      assert.equal((deny.handle as any[])[0].handler, 'static_response', 'the deny route is left as it is');
    });
  });
});

test('the grant routes and their deny route stay in front of every app route after an app install', async () => {
  const order = (config: CaddyConfig) => config.apps!.http!.servers!.srv0.routes!.map((route) => route['@id'] ?? '');
  const assertLeading = (config: CaddyConfig, label: string) => {
    const ids = order(config);
    const deny = ids.indexOf('app-grant-token-deny');
    assert.ok(deny >= 0, `${label}: the deny route is there`);
    assert.equal(ids[0], 'security-header-strip', `${label}: the strip first`);
    for (const [index, id] of ids.entries()) {
      if (id.startsWith('app-grant-') && id !== 'app-grant-token-deny') assert.ok(index < deny, `${label}: grant ${id} before the deny`);
      else if (!['security-header-strip', 'api-ping-route', 'app-grant-token-deny'].includes(id)) {
        assert.ok(index > deny, `${label}: ${id || 'a route'} behind the deny (${ids.join(', ')})`);
      }
    }
  };
  await withFixtures(adaptedCaddyfile(), async (current) => {
    await setDefaultRoute('youeye-control', 3000);
    await ensurePingRoute('youeye-control', 3000);
    await ensureHeaderStrippingRoute();
    await setDomain('box.example.test');
    await addRoute({ hostname: 'wiki.box.example.test', path: '/*', upstream: '10.45.18.41', port: 3000 });
    await addScopedAppGrantRoute({ id: 'app-grant-notes-to-wiki', hostname: 'wiki.box.example.test', upstreamDial: '10.45.18.41:3000', paths: ['/api/*'], appToken: 'token' });
    assertLeading(current(), 'after the grant');
    // The next app install sorted the host-less deny route behind every host route: a grant token then reached the
    // other apps' routes, and a public-access app let it through.
    await addRoute({ hostname: 'notes.box.example.test', path: '/*', upstream: '10.45.18.40', port: 3000 });
    assertLeading(current(), 'after the next app install');
    await ensureIdentityRoute('id.box.example.test');
    await reconcileManagedRoutes('box.example.test', {
      ready: async () => {}, verify: async () => {}, pointerDeployed: async () => false,
    });
    await ensurePingRoute('youeye-control', 3000);
    await ensureScopedAppGrantDenyRoute();
    assertLeading(current(), 'after the start-up writers');
  });
  // A box that already holds the misordered list: the start-up repair puts the deny route back in front.
  const broken = adaptedCaddyfile();
  broken.apps!.http!.servers!.srv0.routes = [
    { '@id': 'security-header-strip', handle: [{ handler: 'headers', request: { delete: [...STRIPPED_REQUEST_HEADERS] } } as never] },
    { '@id': 'app-grant-notes-to-wiki', match: [{ host: ['wiki.box.example.test'], path: ['/api/*'] }], handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: '10.45.18.41:3000' }], headers: { request: { delete: ['X-Youeye-App-Token', ...STRIPPED_REQUEST_HEADERS] } } } as never], terminal: true },
    { '@id': 'app-route-notes-1', match: [{ host: ['notes.box.example.test'] }], handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: '10.45.18.40:3000' }] }], terminal: true },
    { '@id': 'app-grant-token-deny', match: [{ header: { 'X-Youeye-App-Token': ['*'] } } as never], handle: [{ handler: 'static_response', status_code: 403, body: 'App token is not allowed for this route' } as never], terminal: true },
  ];
  await withFixtures(broken, async (current) => {
    await ensureScopedAppGrantDenyRoute();
    assert.deepEqual(order(current()), ['security-header-strip', 'app-grant-notes-to-wiki', 'app-grant-token-deny', 'app-route-notes-1']);
  });
});

test('the start-up route repairs wait for a Caddy writer that is under way, instead of getting a 412', async () => {
  const misordered = adaptedCaddyfile();
  await withFixtures(misordered, async (current, writes) => {
    // A writer in the middle of its read-modify-write: a setup step, a Names certificate load.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const writer = withCaddyMutation(async () => {
      const config = await getConfig();
      config.apps!.http!.servers!.srv0.routes!.push({ '@id': 'app-route-notes-1', match: [{ host: ['notes.box.example.test'] }], handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: '10.45.18.40:3000' }] }], terminal: true });
      await held;
      await setConfig(config);
    });
    const repairs = repairStartupRoutes('box.example.test', {
      ready: async () => {}, resolve: async (_name: string, port: number) => `10.45.18.16:${port}`, verify: async () => {}, pointerDeployed: async () => false,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(writes(), 0, 'the repairs wait for the writer');
    release();
    await Promise.all([writer, repairs]);
    const ids = current().apps!.http!.servers!.srv0.routes!.map((route) => route['@id']);
    assert.ok(ids.includes('app-route-notes-1'), 'the writer\'s route kept');
    assert.equal(ids[0], 'security-header-strip');
    assert.ok(ids.indexOf('app-grant-token-deny') < ids.indexOf('app-route-notes-1'));
  });
});

test('without the setup server, route writers keep Caddy\'s own HTTP->HTTPS redirects', async () => {
  for (const disableRedirects of [false, true]) {
    await withFixtures(preSetupServerConfig(disableRedirects), async (current) => {
      await addRoute({ hostname: 'notes.box.example.test', path: '/*', upstream: '10.45.18.40', port: 3000 });
      await setDomain('box.example.test');
      await ensureIdentityRoute('id.box.example.test');
      const servers = current().apps!.http!.servers!;
      assert.deepEqual(Object.keys(servers), ['srv0'], 'no :80 server yet');
      assert.notEqual(servers.srv0.automatic_https?.disable_redirects, true, `redirects stay on (was ${disableRedirects})`);
      assert.deepEqual(servers.srv0.listen, [':443']);
      assert.ok(hasClientAddressListenerWrappers(servers.srv0), 'every write puts the wrappers on :443');

      // The Control Panel start (or reconcile) adds the setup server; only then are Caddy's redirects off.
      await ensureSetupHttpServer();
      assertLayout(current(), 'ensureSetupHttpServer on an updated box');
      // And later writers keep them off.
      await addRoute({ hostname: 'wiki.box.example.test', path: '/*', upstream: '10.45.18.41', port: 3000 });
      assertLayout(current(), 'addRoute after the setup server');
    });
  }
});

test('the setup server is ensured at Control Panel start, retrying while Caddy is not up', async () => {
  let calls = 0;
  const scheduled: number[] = [];
  const ensured = await startSetupHttpServerConvergence({
    ensure: async () => { calls++; if (calls < 3) throw new Error('connect ECONNREFUSED'); },
    retryMs: 5_000,
    schedule: (run, ms) => { scheduled.push(ms); setImmediate(run); },
  });
  assert.equal(ensured, true);
  assert.equal(calls, 3);
  assert.deepEqual(scheduled, [5_000, 5_000]);

  const warn = console.warn;
  console.warn = () => {};
  try {
    const gaveUp = await startSetupHttpServerConvergence({
      ensure: async () => { throw new Error('Caddy is down'); }, attempts: 2, schedule: (run) => setImmediate(run),
    });
    assert.equal(gaveUp, false, 'never throws');
  } finally {
    console.warn = warn;
  }
});

test('the Control Panel start hook runs the setup server convergence', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../src/instrumentation.ts', import.meta.url), 'utf8');
  assert.match(source, /startSetupHttpServerConvergence\(\)/);
});

test('the strip route drops the agent bridge key, and an older box\'s strip route gets the full list once', async () => {
  assert.ok(STRIPPED_REQUEST_HEADERS.includes('X-Agent-Bridge-Token'));
  const strip = (config: CaddyConfig) => config.apps!.http!.servers!.srv0.routes!.find((r) => r['@id'] === 'security-header-strip')!;
  await withFixtures(adaptedCaddyfile(), async (current) => {
    await ensureHeaderStrippingRoute();
    // The shape a box holds from before the agent bridge: its list without the new header.
    const old = current();
    (strip(old).handle![0] as { request: { delete: string[] } }).request.delete = STRIPPED_REQUEST_HEADERS.filter((h) => h !== 'X-Agent-Bridge-Token');
    await withFixtures(old, async (fixed, writes) => {
      await ensureHeaderStrippingRoute();
      assert.deepEqual((strip(fixed()).handle![0] as { request: { delete: string[] } }).request.delete, [...STRIPPED_REQUEST_HEADERS]);
      assert.equal(fixed().apps!.http!.servers!.srv0.routes!.filter((r) => r['@id'] === 'security-header-strip').length, 1, 'one strip route');
      assert.equal(fixed().apps!.http!.servers!.srv0.routes![0]['@id'], 'security-header-strip', 'still first');
      assert.equal(writes(), 1);
      await ensureHeaderStrippingRoute();
      assert.equal(writes(), 1, 'no write when already converged');
    });
  });
});

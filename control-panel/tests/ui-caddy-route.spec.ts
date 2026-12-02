/**
 * POST /api/ui (enableUI -> configureCaddyUIRoute) puts the dashboard's host route on the :443 server. A bare unshift
 * put it in front of the header strip, /api/ping and the grant routes until the next sorted write (an app install), so a
 * LAN client's X-Youeye-User and X-Ui-Bridge-Token reached the dashboard and an app token skipped the deny route.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { withHostRouteFirst } from '../src/lib/caddy/client';
import { mainServer } from '../src/lib/caddy/servers';
import type { CaddyConfig, CaddyRoute } from '../src/lib/caddy/types';

const root = process.env.CONTROL_PANEL_ROOT || process.cwd();
const host = (name: string, dial: string): CaddyRoute => ({
  match: [{ host: [name] }], handle: [{ handler: 'reverse_proxy', upstreams: [{ dial }] }],
});
const ui = (dial: string): CaddyRoute => ({
  match: [{ host: ['box.example.test'] }],
  handle: [{ handler: 'subroute', routes: [{ handle: [{ handler: 'reverse_proxy', upstreams: [{ dial }] }] }] }],
});
const label = (route: CaddyRoute) => route['@id'] ?? `${route.match?.[0]?.host?.[0]} -> ${JSON.stringify(route.handle).match(/"dial":"([^"]+)"/)?.[1]}`;

test('the dashboard route goes first among the host routes, behind the strip, ping and grant routes', () => {
  const live: CaddyRoute[] = [
    { '@id': 'security-header-strip', handle: [{ handler: 'headers', request: { delete: ['X-Youeye-User', 'X-Ui-Bridge-Token'] } }] },
    { '@id': 'api-ping-route', match: [{ path: ['/api/ping'] }], handle: [{ handler: 'static_response' }] },
    { '@id': 'app-grant-notes-files', match: [{ host: ['files.box.example.test'] }], handle: [{ handler: 'reverse_proxy' }] },
    { '@id': 'app-grant-token-deny', match: [{ header: { 'X-Youeye-App-Token': ['*'] } }], handle: [{ handler: 'static_response', status_code: 403 }] },
    host('notes.box.example.test', '10.45.18.40:3000'),
    ui('10.45.18.30:3000'),
    host('control.box.example.test', '10.45.18.16:3000'),
  ];
  const routes = withHostRouteFirst(live, ui('10.45.18.31:3000'), 'box.example.test');
  assert.deepEqual(routes.map(label), [
    'security-header-strip', 'api-ping-route', 'app-grant-notes-files', 'app-grant-token-deny',
    'box.example.test -> 10.45.18.31:3000', 'notes.box.example.test -> 10.45.18.40:3000', 'control.box.example.test -> 10.45.18.16:3000',
  ]);
  // Leading routes out of order (a write by an older release) are put in order too.
  const shuffled = [live[3], live[4], live[0], live[2], live[1]];
  assert.deepEqual(withHostRouteFirst(shuffled, ui('10.45.18.31:3000'), 'box.example.test').map(label), [
    'security-header-strip', 'api-ping-route', 'app-grant-notes-files', 'app-grant-token-deny',
    'box.example.test -> 10.45.18.31:3000', 'notes.box.example.test -> 10.45.18.40:3000',
  ]);
  // A server with no routes yet.
  assert.deepEqual(withHostRouteFirst([], ui('10.45.18.31:3000'), 'box.example.test').map(label), ['box.example.test -> 10.45.18.31:3000']);
});

test('enableUI writes the dashboard route through withHostRouteFirst, never a bare unshift', () => {
  const manager = readFileSync(join(root, 'src/lib/ui/manager.ts'), 'utf8');
  assert.match(manager, /server\.routes = caddy\.withHostRouteFirst\(server\.routes \|\| \[\], uiRoute, uiSubdomain\)/);
  assert.doesNotMatch(manager, /\.unshift\(/);
});

// The platform domain's own routes, as configureControlSettingsRoutes and configurePointerInferenceRoutes write them.
const domain = 'box.example.test';
const control = (id: string, path: string[]): CaddyRoute => ({
  '@id': id, match: [{ host: [domain], path }], handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: '10.45.18.16:3000' }] }],
});
const platformRoutes = (): CaddyRoute[] => [
  { '@id': 'security-header-strip', handle: [{ handler: 'headers' }] },
  { '@id': 'api-ping-route', match: [{ path: ['/api/ping'] }], handle: [{ handler: 'static_response' }] },
  control('control-settings-route', ['/settings', '/settings/*', '/onboarding']),
  control('control-market-route', ['/market', '/market/*']),
  { ...control('control-settings-support-route', ['/_next/*', '/api/ui/*']), match: [{ host: [domain], path: ['/_next/*', '/api/ui/*'], header: { Referer: [`*://${domain}/settings*`] } } as never] },
  control('control-pointer-assets-route', ['/api/pointer-ui/*']),
  control('pointer-inference-route', ['/v1', '/v1/*', '/v1beta', '/v1beta/*']),
  host('notes.box.example.test', '10.45.18.40:3000'),
  ui('10.45.18.30:3000'),
];

/** enableUI with its Spine, Incus and YouEye ID calls stubbed and the real route code over an in-memory Caddy config. */
async function enableUIOver(config: CaddyConfig) {
  const code = ts.transpileModule(readFileSync(join(root, 'src/lib/ui/manager.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const api: any = {};
  let written: CaddyConfig | undefined;
  const dependencies: Record<string, unknown> = {
    '@/lib/spine/client': { spineClient: { getPostgresCredentials: async () => ({ user: 'u', password: 'p', host: 'h', port: 5432 }) } },
    '@/lib/incus/container-ip': { getContainerIP: async (name: string) => (name === 'youeye-ui' ? '10.45.18.31' : '10.45.18.2') },
    '@/lib/identity/core-clients': { configureUIIdentitySSO: async () => undefined },
    '@/lib/identity/provider': { removeOAuthClient: async () => undefined },
    '@/lib/releases/installed-release': { installedRelease: async () => null },
    '@/lib/caddy/client': {
      __esModule: true,
      getConfig: async () => structuredClone(config),
      setConfig: async (next: CaddyConfig) => { written = next; },
      withHostRouteFirst,
    },
    '@/lib/caddy/servers': { __esModule: true, mainServer },
  };
  const quiet = { log() {}, warn() {}, error(...args: unknown[]) { throw Error(`enableUI logged an error: ${args.join(' ')}`); } };
  runInNewContext(code, {
    exports: api, console: quiet, require(id: string) {
      if (Object.hasOwn(dependencies, id)) return dependencies[id];
      throw Error(`Unexpected dependency: ${id}`);
    },
  });
  const result = await api.enableUI({ domain });
  assert.equal(result.success, true);
  assert.ok(written, 'enableUI wrote no Caddy config');
  return mainServer(written!).routes!;
}

test('POST /api/ui on the platform domain keeps its Settings, Market, support and /v1 routes ahead of the dashboard', async () => {
  const config: CaddyConfig = { apps: { http: { servers: { srv0: { listen: [':443'], routes: platformRoutes() } } } } };
  const routes = await enableUIOver(config);
  assert.deepEqual(routes.map(label), [
    'security-header-strip', 'api-ping-route',
    'control-settings-route', 'control-market-route', 'control-settings-support-route', 'control-pointer-assets-route',
    'pointer-inference-route',
    // The earlier dashboard route (10.45.18.30) is replaced, behind the domain's own routes.
    'box.example.test -> 10.45.18.31:3000',
    'notes.box.example.test -> 10.45.18.40:3000',
  ]);
});

test('the dashboard route replaces only the host catch-all, never a route with a path or a header for that host', () => {
  const routes = withHostRouteFirst([
    { match: [{ host: [domain], path: ['/x/*'] }], handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: '10.45.18.50:80' }] }] },
    host('notes.box.example.test', '10.45.18.40:3000'),
    { match: [{ host: [domain], header: { 'X-Thing': ['1'] } } as never], handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: '10.45.18.51:80' }] }] },
    host(domain, '10.45.18.16:3000'),
  ], ui('10.45.18.31:3000'), domain);
  assert.deepEqual(routes.map(label), [
    'box.example.test -> 10.45.18.50:80', 'notes.box.example.test -> 10.45.18.40:3000', 'box.example.test -> 10.45.18.51:80',
    'box.example.test -> 10.45.18.31:3000',
  ]);
});

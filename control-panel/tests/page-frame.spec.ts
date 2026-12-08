/**
 * A page provider's page (`provides: - type: page`) can be shown inside another app on the box: its route drops
 * `X-Frame-Options` and, when the app sends no `Content-Security-Policy`, allows `frame-ancestors` for the box's own
 * names. Every other route stays as it was, byte for byte.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { formDataToRoute, movePageFrameDomain, pageFrameHandlers, setRoutePageFrame } from '../src/lib/caddy/client';
import type { CaddyConfig, CaddyRoute } from '../src/lib/caddy/types';
import { applyProxyStreamCloseDelay } from '../src/lib/caddy/servers';

const forwardAuth = { upstreamDial: '10.10.0.2:3001', uri: '/forward-auth/caddy', copyHeaders: ['X-YouEye-Uid'] };

const FRAME = [
  { handler: 'headers', response: { delete: ['X-Frame-Options'], deferred: true } },
  {
    handler: 'headers',
    response: {
      set: { 'Content-Security-Policy': ["frame-ancestors 'self' https://home.example https://*.home.example"] },
      require: { headers: { 'Content-Security-Policy': null } },
      deferred: true,
    },
  },
];

test('a page provider\'s route has the frame headers right before the app\'s proxy, after the sign-in check', async () => {
  const { route } = await formDataToRoute({
    hostname: 'zigbee.home.example', path: '/*', upstream: '10.20.0.5', port: 8080, appId: 'zigbee', forwardAuth,
    pageFrame: { domain: 'home.example' },
  });
  const kinds = route.handle.map((handler) => `${handler.handler}${(handler as { handle_response?: unknown }).handle_response ? ' (sign-in)' : ''}`);
  assert.deepEqual(kinds, ['headers', 'reverse_proxy (sign-in)', 'headers', 'headers', 'reverse_proxy']);
  assert.deepEqual(route.handle.slice(2, 4), FRAME);
  assert.deepEqual(pageFrameHandlers('home.example'), FRAME);
  assert.throws(() => pageFrameHandlers('home.example https://evil.example'), /not a domain name/);
});

test('any other app\'s route is what it was: no frame headers', async () => {
  const data = { hostname: 'music.home.example', path: '/*', upstream: '10.20.0.6', port: 4533, appId: 'music', forwardAuth };
  const { route } = await formDataToRoute(data);
  assert.equal(route.handle.length, 3);
  assert.ok(!JSON.stringify(route).includes('X-Frame-Options'));
  assert.ok(!JSON.stringify(route).includes('frame-ancestors'));
  // Byte-identical with the field absent or undefined.
  const { route: same } = await formDataToRoute({ ...data, pageFrame: undefined });
  assert.equal(JSON.stringify(same.handle), JSON.stringify(route.handle));
});

test('every writer of an app\'s route passes the frame setting for a page provider', () => {
  const read = (file: string) => readFileSync(path.join(import.meta.dirname, '..', file), 'utf8');
  assert.match(read('src/lib/market/engine.ts'), /appId,\n\s*\/\/ A page provider's page[^\n]*\n\s*\.\.\.\(manifest\.provides\.some\(\(provided\) => provided\.type === 'page'\) \? \{ pageFrame: \{ domain: config\.domain \} \} : \{\}\)/);
  assert.match(read('src/lib/market/reconciler.ts'), /appId: meta\.appId,\n\s*\.\.\.\(meta\.provides\?\.some\(\(provided\) => provided\.type === 'page'\) \? \{ pageFrame: \{ domain: meta\.domain \} \} : \{\}\)/);
  // A restore writes no route of its own: its install (engine.ts above) writes them all, the frame included.
  assert.doesNotMatch(read('src/lib/backup/app-restore.ts'), /addRoute\(/);
  assert.match(read('src/lib/reconfigure/index.ts'), /caddy\.movePageFrameDomain\(config, oldDomain, newDomain\);/);
  assert.match(read('src/lib/market/updater.ts'), /setRoutePageFrame\(`\$\{installMeta\.subdomain\}\.\$\{installMeta\.domain\}`, page \? installMeta\.domain : null\)/);
});

test('after a domain change the frame headers name the new domain; other routes are untouched', async () => {
  const { route: page } = await formDataToRoute({ hostname: 'zigbee.home.example', path: '/*', upstream: '10.20.0.5', port: 8080, appId: 'zigbee', pageFrame: { domain: 'home.example' } });
  const { route: other } = await formDataToRoute({ hostname: 'music.home.example', path: '/*', upstream: '10.20.0.6', port: 4533, appId: 'music' });
  const config: CaddyConfig = { apps: { http: { servers: { srv0: { listen: [':443'], routes: [page, other] } } } } };
  const before = JSON.stringify(other);
  assert.equal(movePageFrameDomain(config, 'home.example', 'new.example'), 1);
  const csp = (config.apps!.http!.servers!.srv0.routes[0].handle[1] as { response: { set: Record<string, string[]> } }).response.set['Content-Security-Policy'];
  assert.deepEqual(csp, ["frame-ancestors 'self' https://new.example https://*.new.example"]);
  assert.equal(JSON.stringify(config.apps!.http!.servers!.srv0.routes[1]), before);
  // Run twice: nothing more to change.
  assert.equal(movePageFrameDomain(config, 'home.example', 'new.example'), 0);
});

async function withAdmin(initial: CaddyConfig, run: (admin: { config: () => CaddyConfig; writes: () => number }) => Promise<void>) {
  let config = structuredClone(initial);
  let writes = 0;
  const etag = () => `"${createHash('sha256').update(JSON.stringify(config)).digest('hex')}"`;
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/config/') { res.setHeader('etag', etag()); res.end(JSON.stringify(config)); return; }
    if (req.method === 'POST' && req.url === '/config/') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => { writes++; config = JSON.parse(body); res.end(); });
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
    await run({ config: () => structuredClone(config), writes: () => writes });
  } finally {
    if (previous === undefined) delete process.env.CADDY_ADMIN_URL; else process.env.CADDY_ADMIN_URL = previous;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('an update that adds type: page puts the headers on that app\'s route only, and one that drops it takes them out', async () => {
  const { route: zigbee } = await formDataToRoute({ hostname: 'zigbee.home.example', path: '/*', upstream: '10.20.0.5', port: 8080, appId: 'zigbee', forwardAuth });
  const { route: music } = await formDataToRoute({ hostname: 'music.home.example', path: '/*', upstream: '10.20.0.6', port: 4533, appId: 'music', forwardAuth });
  const initial: CaddyConfig = { apps: { http: { servers: { srv0: { listen: [':443'], routes: [zigbee, music] } } } } };
  // The proxies as every write leaves them (servers.ts), so the first write here changes only the page frame.
  applyProxyStreamCloseDelay(initial);
  await withAdmin(initial, async (admin) => {
    const route = (id: string) => admin.config().apps!.http!.servers!.srv0.routes.find((candidate: CaddyRoute) => candidate.match?.[0]?.host?.[0] === `${id}.home.example`)!;
    const musicBefore = JSON.stringify(route('music'));
    assert.equal(await setRoutePageFrame('zigbee.home.example', 'home.example'), true);
    assert.deepEqual(route('zigbee').handle.slice(2, 4), FRAME);
    assert.equal(route('zigbee').handle.at(-1)?.handler, 'reverse_proxy');
    assert.equal(JSON.stringify(route('music')), musicBefore);
    // Unchanged: not written again.
    const writes = admin.writes();
    assert.equal(await setRoutePageFrame('zigbee.home.example', 'home.example'), false);
    assert.equal(admin.writes(), writes);
    assert.equal(await setRoutePageFrame('music.home.example', null), false);
    assert.equal(admin.writes(), writes);
    // Dropped: the route is the plain one again.
    assert.equal(await setRoutePageFrame('zigbee.home.example', null), true);
    assert.equal(JSON.stringify(route('zigbee').handle), JSON.stringify(zigbee.handle));
  });
});

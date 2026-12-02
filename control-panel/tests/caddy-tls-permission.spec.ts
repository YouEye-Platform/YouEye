/**
 * Caddy's on-demand certificates only for the box's own names: before, its permission asked
 * /api/setup/config, which answered 200 for anything, so a LAN client got a certificate made and stored for any name.
 * The permission still asks /api/setup/config, which every release answers: a 0.6.21 development build
 * rewrote it to /api/internal/tls-permission, and a box recovered to 0.6.20 then asked a route that answered 401.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyTlsPermission, mayIssueCertificateFor, networkStateAddresses, tlsPermissionEndpoint, tlsPermissionOutdated, type BoxNames,
} from '../src/lib/caddy/tls-permission';

const box: BoxNames = { domain: 'box.example.test', addresses: new Set(['127.0.0.1', '::1', '192.168.1.40', '10.23.221.1', 'fd00::40']) };

test('the box\'s domain, one label below it, its setup name and its own addresses get certificates', () => {
  for (const name of [
    'box.example.test', 'BOX.example.test.', 'notes.box.example.test', 'id.box.example.test', 'my-app2.box.example.test',
    'youeye.local', 'youeye-3.local',
    '192.168.1.40', '127.0.0.1', '::1', '[::1]', 'fd00::40', '::ffff:192.168.1.40', '10.23.221.1',
  ]) assert.equal(mayIssueCertificateFor(name, box), true, name);
});

test('every other name is refused', () => {
  for (const name of [
    'other.example', 'example.test', 'evilbox.example.test', 'box.example.test.evil.example',
    'a.b.box.example.test', '-x.box.example.test', 'x-.box.example.test', '_x.box.example.test', '.box.example.test',
    'mybox.local', 'localhost',
    '192.168.1.41', '10.0.0.1', '8.8.8.8', 'fd00::41', '::ffff:10.0.0.1', '1.2.3.4.5',
    '', null, undefined, `${'a'.repeat(250)}.box.example.test`,
  ]) assert.equal(mayIssueCertificateFor(name, box), false, String(name));
});

test('before setup names a domain, only the setup name and the box\'s addresses', () => {
  const unset: BoxNames = { domain: '', addresses: box.addresses };
  assert.equal(mayIssueCertificateFor('youeye.local', unset), true);
  assert.equal(mayIssueCertificateFor('192.168.1.40', unset), true);
  assert.equal(mayIssueCertificateFor('box.example.test', unset), false);
  assert.equal(mayIssueCertificateFor('anything.example', unset), false);
});

test('the host\'s addresses are read from an Incus network state', () => {
  assert.deepEqual(networkStateAddresses({ addresses: [
    { family: 'inet', address: '192.168.1.40', netmask: '24' }, { family: 'inet6', address: 'FE80::1' }, { address: 7 },
  ] }), ['192.168.1.40', 'fe80::1']);
  assert.deepEqual(networkStateAddresses(null), []);
  assert.deepEqual(networkStateAddresses({ addresses: 'x' }), []);
});

test('the permission every release answers is kept, the 0.6.21 development one written back, a missing one set, an owner\'s own kept', () => {
  const dial = '10.45.18.16:3000';
  assert.equal(tlsPermissionEndpoint(dial), 'http://10.45.18.16:3000/api/setup/config');
  // A box on 0.6.20 or earlier: nothing to write, so an update that fails and recovers leaves what 0.6.20 answers.
  const stable = { apps: { tls: { automation: { on_demand: { permission: { module: 'http', endpoint: 'http://10.45.18.16:3000/api/setup/config' } } } } } };
  assert.equal(applyTlsPermission(stable, dial), false);
  assert.equal(tlsPermissionOutdated(stable), false);
  const dev = { apps: { tls: { automation: { on_demand: { permission: { module: 'http', endpoint: 'http://youeye-control.youeye:3000/api/internal/tls-permission' } } } } } };
  assert.equal(tlsPermissionOutdated(dev), true);
  assert.equal(applyTlsPermission(dev, dial), true);
  assert.deepEqual(dev.apps.tls.automation.on_demand.permission, { module: 'http', endpoint: tlsPermissionEndpoint(dial) });
  assert.equal(applyTlsPermission(dev, dial), false, 'idempotent');
  assert.equal(applyTlsPermission(dev, '10.45.18.17:3000'), true, 'the Control Panel moved: the dial follows');
  const none: Record<string, any> = {};
  assert.equal(tlsPermissionOutdated(none), true);
  assert.equal(applyTlsPermission(none, dial), true);
  assert.equal(none.apps.tls.automation.on_demand.permission.endpoint, 'http://10.45.18.16:3000/api/setup/config');
  const own = { apps: { tls: { automation: { on_demand: { permission: { module: 'http', endpoint: 'http://10.45.18.50:8080/ask' } } } } } };
  assert.equal(applyTlsPermission(own, dial), false);
  assert.equal(own.apps.tls.automation.on_demand.permission.endpoint, 'http://10.45.18.50:8080/ask');
});

// What a request carries when it reaches the route in production: the launcher's peer and forwarded mark, and the
// x-forwarded-* headers Next adds to every request (base-server.js `??=`), Caddy's own ask included.
const NEXT_ADDS = { 'x-forwarded-for': '10.45.18.12', 'x-forwarded-host': '10.45.18.16:3000', 'x-forwarded-port': '3000', 'x-forwarded-proto': 'http' };
const CADDY_ASKS = { ...NEXT_ADDS, 'x-youeye-peer': '10.45.18.12', 'x-youeye-forwarded': '0' };
// Through one of Caddy's routes: the client (Caddy's reverse_proxy) sent X-Forwarded-For, the launcher marked it.
const THROUGH_CADDY = { ...NEXT_ADDS, 'x-forwarded-for': '192.168.1.5', 'x-youeye-peer': '10.45.18.12', 'x-youeye-forwarded': '1' };

test('both permission routes answer 200 only for the box\'s names, and never through Caddy', async () => {
  const { settingsService } = await import('../src/lib/settings');
  const saved = { getRaw: settingsService.getRaw, hostIP: process.env.HOST_IP, socket: process.env.INCUS_SOCKET, flag: process.env.YOUEYE_PEER_HEADER, env: process.env.NODE_ENV };
  (settingsService as any).getRaw = async () => ({ domain: 'box.example.test', setup_completed: true, smtp: { password: 'x' } });
  process.env.HOST_IP = '192.168.1.40';
  process.env.INCUS_SOCKET = '/nonexistent/incus.sock';
  process.env.YOUEYE_PEER_HEADER = '1';
  const env = process.env as Record<string, string | undefined>;
  try {
    const { NextRequest } = await import('next/server');
    const setupConfig = await import('../src/app/api/setup/config/route');
    const internal = await import('../src/app/api/internal/tls-permission/route');
    for (const [path, GET] of [['/api/setup/config', setupConfig.GET], ['/api/internal/tls-permission', internal.GET]] as const) {
      const ask = (name: string, headers: Record<string, string> = CADDY_ASKS) =>
        GET(new NextRequest(`http://10.45.18.16:3000${path}?domain=${encodeURIComponent(name)}`, { headers }));
      env.NODE_ENV = saved.env;
      process.env.YOUEYE_PEER_HEADER = '1';
      assert.equal((await ask('notes.box.example.test')).status, 200, `${path}: Caddy's ask, with the headers Next adds`);
      assert.equal((await ask('192.168.1.40')).status, 200, path);
      assert.equal((await ask('127.0.0.1')).status, 200, path);
      assert.equal((await ask('youeye.local')).status, 200, path);
      assert.equal((await ask('other.example')).status, 403, path);
      assert.equal((await ask('192.168.1.99')).status, 403, path);
      if (path === '/api/internal/tls-permission') {
        assert.equal((await ask('notes.box.example.test', THROUGH_CADDY)).status, 404);
        assert.equal((await ask('notes.box.example.test', { ...THROUGH_CADDY, 'x-youeye-forwarded': '' })).status, 404, 'no mark: forwarded');
      } else {
        // Through Caddy the route is the public setup config, whatever the query: no decision, no other name allowed.
        for (const headers of [THROUGH_CADDY, { ...THROUGH_CADDY, 'x-youeye-forwarded': '' }]) {
          const response = await ask('other.example', headers);
          assert.equal(response.status, 200);
          assert.deepEqual(Object.keys(await response.json()).sort(), ['domain', 'setup_completed']);
        }
        // The pages' own fetch (no domain) gets the public config.
        const page = await GET(new NextRequest(`http://10.45.18.16:3000${path}`, { headers: CADDY_ASKS }));
        assert.deepEqual(await page.json(), { domain: 'box.example.test', setup_completed: true });
      }
      delete process.env.YOUEYE_PEER_HEADER;
      env.NODE_ENV = 'production';
      const closed = await ask('other.example');
      // A production server without the launcher fails closed: no certificate for another name.
      assert.equal(closed.status, path === '/api/internal/tls-permission' ? 404 : 403, path);
      env.NODE_ENV = 'development';
      assert.equal((await ask('notes.box.example.test', NEXT_ADDS)).status, 200, `${path}: next dev: no launcher, nothing to tell`);
      assert.equal((await ask('other.example', NEXT_ADDS)).status, 403, path);
    }
  } finally {
    (settingsService as any).getRaw = saved.getRaw;
    for (const [key, value] of [['HOST_IP', saved.hostIP], ['INCUS_SOCKET', saved.socket], ['YOUEYE_PEER_HEADER', saved.flag], ['NODE_ENV', saved.env]] as const) {
      if (value === undefined) delete env[key]; else env[key] = value;
    }
  }
});

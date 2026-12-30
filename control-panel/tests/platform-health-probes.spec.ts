// Platform health asks each service over the network, never by running something inside its container: Pi-hole by a
// DNS query and a signed-in API read, Caddy by its admin API, the certificate by a TLS connect, the start time from
// Incus's instance (`last_used_at`). Probes against real fake endpoints here; the health service with fakes of them.
// Run: node --import tsx --test tests/platform-health-probes.spec.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { createServer as createTcpServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createServer as createTlsServer } from 'node:tls';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { dnsAnswers, dnsQuery } from '../src/lib/health/dns-probe';
import { certificateExpiry } from '../src/lib/health/tls-expiry';

const root = process.env.CONTROL_PANEL_ROOT || path.join(import.meta.dirname, '..');

/** A DNS server on 127.0.0.1 that answers each query with `code` (or with another id, or not at all). */
async function fakeDns(answer: 'noerror' | 'nxdomain' | 'servfail' | 'wrong-id' | 'silent') {
  const socket = createSocket('udp4');
  const asked: string[] = [];
  socket.on('message', (message, from) => {
    asked.push(message.subarray(12, message.length - 4).toString('latin1'));
    if (answer === 'silent') return;
    const reply = Buffer.from(message);
    if (answer === 'wrong-id') reply.writeUInt16BE((message.readUInt16BE(0) + 1) & 0xffff, 0);
    const code = answer === 'nxdomain' ? 3 : answer === 'servfail' ? 2 : 0;
    reply.writeUInt16BE(0x8180 | code, 2);
    socket.send(reply, from.port, from.address);
  });
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
  return { port: (socket.address() as AddressInfo).port, asked, close: () => new Promise<void>((resolve) => socket.close(() => resolve())) };
}

test('the DNS probe: a reply to its own query counts (no error or no such name); a failure, a refusal, a stranger or silence does not', async () => {
  assert.deepEqual([...dnsQuery('pi.hole', 0x1234).subarray(0, 6)], [0x12, 0x34, 0x01, 0x00, 0x00, 0x01]);
  for (const [answer, expected] of [['noerror', true], ['nxdomain', true], ['servfail', false], ['wrong-id', false], ['silent', false]] as const) {
    const server = await fakeDns(answer);
    try {
      const started = Date.now();
      assert.equal(await dnsAnswers('127.0.0.1', 'pi.hole', 300, server.port), expected, answer);
      assert.ok(Date.now() - started < 1_500, `${answer}: bounded`);
      assert.equal(server.asked.length, 1);
      assert.match(server.asked[0], /pi.hole/);
    } finally { await server.close(); }
  }
  // Nobody on the port.
  const gone = await fakeDns('silent');
  const port = gone.port;
  await gone.close();
  assert.equal(await dnsAnswers('127.0.0.1', 'pi.hole', 300, port), false);
});

test('the certificate probe reads the expiry of what the server serves for the name; nothing there, or no handshake, is null', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tls-probe-'));
  try {
    const key = path.join(dir, 'key.pem');
    const cert = path.join(dir, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', key,
      '-out', cert, '-subj', '/CN=box.test', '-days', '20'], { stdio: 'ignore' });
    const names: string[] = [];
    const server = createTlsServer({ key: readFileSync(key), cert: readFileSync(cert), SNICallback: (name, done) => { names.push(name); done(null); } },
      (socket) => socket.end());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const expiry = await certificateExpiry('127.0.0.1', 'box.test', 2_000, port);
      assert.ok(expiry, 'an expiry');
      const days = (expiry!.getTime() - Date.now()) / 86_400_000;
      assert.ok(days > 19 && days < 21, `about 20 days, got ${days}`);
      assert.deepEqual(names, ['box.test'], 'asked for the box\'s name');
    } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
    assert.equal(await certificateExpiry('127.0.0.1', 'box.test', 2_000, port), null, 'nothing listening');
    // A server that accepts and never answers the handshake.
    const held: import('node:net').Socket[] = [];
    const mute = createTcpServer((socket) => { held.push(socket); });
    await new Promise<void>((resolve) => mute.listen(0, '127.0.0.1', resolve));
    try {
      const started = Date.now();
      assert.equal(await certificateExpiry('127.0.0.1', 'box.test', 300, (mute.address() as AddressInfo).port), null);
      assert.ok(Date.now() - started < 1_500);
    } finally {
      for (const socket of held) socket.destroy();
      await new Promise<void>((resolve) => mute.close(() => resolve()));
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Caddy\'s admin probe: a 200 from /config/ is up; a 403, an error or nobody is not; one request, no retries', async () => {
  const asked: string[] = [];
  let status = 200;
  const server = http.createServer((request, response) => {
    asked.push(`${request.method} ${request.url} origin=${request.headers.origin ?? '-'}`);
    response.statusCode = status;
    response.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const before = process.env.CADDY_ADMIN_URL;
  process.env.CADDY_ADMIN_URL = `http://127.0.0.1:${port}`;
  try {
    const { adminAnswers } = await import('../src/lib/caddy/client');
    assert.equal(await adminAnswers(1_000), true);
    assert.deepEqual(asked, ['GET /config/ origin=-'], 'no Origin header: Caddy refuses one');
    status = 403;
    assert.equal(await adminAnswers(1_000), false);
    status = 500;
    assert.equal(await adminAnswers(1_000), false);
    assert.equal(asked.length, 3, 'never retried');
    await new Promise<void>((resolve) => server.close(() => resolve()));
    assert.equal(await adminAnswers(1_000), false, 'nobody there');
  } finally {
    if (before === undefined) delete process.env.CADDY_ADMIN_URL; else process.env.CADDY_ADMIN_URL = before;
    server.close();
  }
});

/** The health service with fakes for Incus, Pi-hole, Caddy and the rest; `world` is what they answer. */
function loadHealth(world: {
  started: Record<string, string>; running?: boolean; dns: boolean; piholeApi: boolean | string; caddy: boolean; now: number;
  calls: string[];
}) {
  const source = ts.transpileModule(readFileSync(path.join(root, 'src/lib/health/service.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports: any = {};
  runInNewContext(source, {
    exports, globalThis: {}, Buffer, setTimeout, AbortSignal,
    Date: class extends Date { static now() { return world.now; } },
    async fetch() { return new Response('{"status":"ready"}', { status: 200 }); },
    require(id: string) {
      // Only reads from the outside: nothing here can run a command or pull a file in a container.
      if (id === '@/lib/incus/server') return {
        async getInstanceWithState(name: string) {
          world.calls.push(`incus ${name}`);
          return { type: 'sync', metadata: { last_used_at: world.started[name], state: {
            status: world.running === false ? 'Stopped' : 'Running', cpu: { usage: 1 }, memory: { usage: 1 << 20 } } } };
        },
      };
      if (id === 'node:os') return { cpus: () => [{}, {}, {}, {}] };
      if (id === '@/lib/incus/container-ip') return { async getContainerIP(name: string) { return name === 'youeye-pihole' ? '10.0.0.14' : null; } };
      if (id === '@/lib/health/dns-probe') return {
        async dnsAnswers(address: string, name: string) { world.calls.push(`dns ${address} ${name}`); return world.dns; },
      };
      if (id === '@/lib/apps/pihole-api') return {
        async getPiholeVersion() {
          world.calls.push('pihole api');
          if (world.piholeApi === false) throw new Error('API request failed: 503');
          return typeof world.piholeApi === 'string' ? world.piholeApi : '6.1';
        },
      };
      if (id === '@/lib/caddy/client') return { async adminAnswers() { world.calls.push('caddy admin'); return world.caddy; } };
      if (id === '@/lib/spine/client') return { spineClient: { async health() { return { status: 'ok' }; }, async version() { return { version: 't' }; } } };
      if (id === '@/lib/postgres/platform') return { async platformCommand() { return '17'; } };
      if (id === '@/lib/releases/installed-release') return { selectedRelease: () => null };
      if (id === '@/lib/pointer/client') return { POINTER_MANAGEMENT_BASE: 'http://p:4001' };
      if (id === '@/lib/pointer/release-metadata') return { async installedPointerVersion() { return '1'; } };
      if (id === '@/lib/identity/ping') return { async identityAnswersWithin() { return true; } };
      throw new Error(`unexpected dependency ${id}`);
    },
  });
  return exports as { getAllServicesHealth(): Promise<Array<{ slug: string; status: string; version: string; uptime: string }>>;
    computeCpuPercent(container: string, ns: number, cores?: number): number };
}

test('Pi-hole: DNS and API answering is running; DNS answering but the API down is degraded, with the version read at this start; DNS down is degraded', async () => {
  const at = Date.parse('2026-12-13T12:00:00Z');
  const world = { started: { 'youeye-pihole': '2026-12-13T10:30:00Z', 'youeye-caddy': '2026-12-12T12:00:00Z' } as Record<string, string>,
    dns: true, piholeApi: '6.1' as boolean | string, caddy: true, now: at, calls: [] as string[] };
  const health = loadHealth(world);
  const service = async (slug: string) => (await health.getAllServicesHealth()).find((each) => each.slug === slug)!;
  let pihole = await service('pihole');
  assert.equal(pihole.status, 'running');
  assert.equal(pihole.version, '6.1');
  assert.equal(pihole.uptime, '1h 30m', 'uptime from Incus\'s last start');
  assert.ok(world.calls.includes('dns 10.0.0.14 pi.hole'));
  assert.equal((await service('caddy')).uptime, '1d 0m');

  world.now += 15_001; world.piholeApi = false;
  pihole = await service('pihole');
  assert.deepEqual([pihole.status, pihole.version], ['degraded', '6.1'], 'DNS up, API down: degraded, the version kept for this start');

  world.now += 15_001; world.started['youeye-pihole'] = '2026-12-13T12:00:20Z';
  pihole = await service('pihole');
  assert.deepEqual([pihole.status, pihole.version], ['degraded', ''], 'a new start: the old version is not shown');

  world.now += 15_001; world.piholeApi = '6.2'; world.dns = false;
  pihole = await service('pihole');
  assert.deepEqual([pihole.status, pihole.version], ['degraded', '6.2'], 'DNS down: degraded even with the API up');
});

test('a service\'s processor is its share of the whole box, as Usage shows it, not of one core', () => {
  const world = { started: {}, dns: true, piholeApi: true, caddy: true, now: 0, calls: [] };
  const health = loadHealth(world);
  assert.equal(health.computeCpuPercent('youeye-postgres', 0), -1, 'one reading says nothing');
  world.now = 10_000;
  assert.equal(health.computeCpuPercent('youeye-postgres', 10e9), 25, 'one busy core of four');
});

test('Caddy: its admin API answering is running, not answering (twice) is degraded; a stopped container is not asked', async () => {
  const world = { started: { 'youeye-caddy': '2026-12-13T10:00:00Z' } as Record<string, string>, dns: true, piholeApi: true as boolean | string,
    caddy: false, now: Date.parse('2026-12-13T12:00:00Z'), calls: [] as string[] };
  const health = loadHealth(world);
  const caddy = (await health.getAllServicesHealth()).find((each) => each.slug === 'caddy')!;
  assert.equal(caddy.status, 'degraded');
  assert.equal(world.calls.filter((call) => call === 'caddy admin').length, 2);
  world.now += 15_001; world.caddy = true;
  assert.equal((await health.getAllServicesHealth()).find((each) => each.slug === 'caddy')!.status, 'running');
  const stopped = { ...world, running: false, calls: [] as string[] };
  const all = await loadHealth(stopped).getAllServicesHealth();
  assert.equal(all.find((each) => each.slug === 'caddy')!.status, 'stopped');
  assert.ok(!stopped.calls.some((call) => call === 'caddy admin' || call === 'pihole api' || call.startsWith('dns ')));
});

test('no health or certificate check runs a command in a container', () => {
  for (const file of ['src/lib/health/service.ts', 'src/lib/caddy/root-ca.ts']) {
    assert.doesNotMatch(readFileSync(path.join(root, file), 'utf8'), /execShell|execCommand|incusDownloadFile\(\w+, '\/proc/, file);
  }
  const monitor = readFileSync(path.join(root, 'src/lib/health/monitor.ts'), 'utf8');
  const expiry = monitor.slice(monitor.indexOf('async function checkCertExpiry'), monitor.indexOf('// ─── App Updates'));
  assert.doesNotMatch(expiry, /execShell|openssl/);
  assert.match(expiry, /certificateExpiry\(address, domain/);
  assert.doesNotMatch(readFileSync(path.join(root, 'src/lib/incus/snapshot.ts'), 'utf8'), /healthCheckViaExec/);
});

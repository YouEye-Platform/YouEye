// Run: node --import tsx --test tests/setup-probes-gated.spec.ts
// the setup probes (check-dns, profile) run an Incus read each; only the setup surface (check-dns
// before setup completes) or an admin session may call them. The CA certificate is read once per start of Caddy.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { NextResponse } from 'next/server';
import { isLocalSetupHost } from '../src/lib/auth/mode';

const root = process.env.CONTROL_PANEL_ROOT || process.cwd();
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');

function load(file: string, dependencies: Record<string, unknown>, globals: Record<string, unknown> = {}) {
  const api: any = {};
  const code = ts.transpileModule(read(file), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  runInNewContext(code, {
    exports: api, Symbol, Promise, Date, ...globals, require(id: string) {
      if (Object.hasOwn(dependencies, id)) return dependencies[id];
      throw Error(`Unexpected dependency/effect: ${id}`);
    },
  });
  return api;
}

type Session = { isAdmin: boolean } | null;
function probeGate(state: { completed: boolean; session: Session; reads: string[] }) {
  return load('src/lib/auth/setup-probe.ts', {
    'next/server': { NextResponse },
    '@/lib/auth/mode': { isLocalSetupHost },
    '@/lib/auth': { getSession: async () => { state.reads.push('session'); return state.session; } },
    '@/lib/settings': { settingsService: { getRaw: async () => ({ setup_completed: state.completed }) } },
  }).setupProbeRefusal as (request: { headers: Headers }, options: { afterSetup: boolean }) => Promise<Response | null>;
}

const from = (host: string) => ({ headers: new Headers({ host }) });

test('check-dns: the setup surface before setup; afterwards, and on any other host, an admin session', async () => {
  const cases: Array<[string, boolean, Session, number | null]> = [
    ['192.168.1.50', false, null, null],
    ['youeye.local', false, null, null],
    ['youeye-2.local:443', false, null, null],
    ['192.168.1.50', true, null, 404],
    ['youeye.local', true, { isAdmin: true }, 404],
    ['control.example.test', false, null, 401],
    ['control.example.test', true, null, 401],
    ['control.example.test', true, { isAdmin: false }, 403],
    ['control.example.test', true, { isAdmin: true }, null],
    ['localhost:3000', true, null, 401],
    ['192.168.1.50:3000', true, null, 401],
  ];
  for (const [host, completed, session, status] of cases) {
    const state = { completed, session, reads: [] as string[] };
    const refused = await probeGate(state)(from(host), { afterSetup: false });
    assert.equal(refused?.status ?? null, status, `${host} completed=${completed} session=${JSON.stringify(session)}`);
  }
});

test('profile: the setup surface also after setup (the setup-complete page offers it); elsewhere an admin', async () => {
  for (const [host, session, status] of [
    ['192.168.1.50', null, null],
    ['youeye.local', null, null],
    ['example.test', null, 401],
    ['control.example.test', { isAdmin: false }, 403],
    ['control.example.test', { isAdmin: true }, null],
  ] as Array<[string, Session, number | null]>) {
    const refused = await probeGate({ completed: true, session, reads: [] })(from(host), { afterSetup: true });
    assert.equal(refused?.status ?? null, status, host);
  }
});

test('both routes ask the gate before any Incus read; the proxy keeps check-dns off the setup surface after setup', () => {
  for (const [file, afterSetup] of [['src/app/api/setup/check-dns/route.ts', false], ['src/app/api/setup/profile/route.ts', true]] as const) {
    const source = read(file);
    const handler = source.slice(source.indexOf('export async function GET('));
    const gate = handler.indexOf(`setupProbeRefusal(request, { afterSetup: ${afterSetup} })`);
    assert.ok(gate > 0, file);
    assert.ok(handler.indexOf('if (refused) return refused;') > gate, file);
    for (const later of ['incusDownloadFile(', 'readCaddyRootCertificate(', 'settingsService.getRaw(']) {
      const at = handler.indexOf(later);
      assert.ok(at === -1 || at > gate, `${file}: ${later}`);
    }
    assert.doesNotMatch(source, /execShell/, `${file}: no Incus exec of its own`);
  }
  const paths = read('src/lib/auth/setup-host-paths.ts');
  const afterRead = paths.slice(paths.indexOf('const AFTER_SETUP_READ'), paths.indexOf('const AFTER_SETUP_WRITE'));
  assert.doesNotMatch(afterRead, /check-dns/);
  assert.match(afterRead, /'\/api\/setup\/profile'/);
});

test('the CA certificate is read once per start of Caddy, shared by concurrent callers; a failed read is not kept', async () => {
  const pulls: string[] = [];
  let started: string | null = '2026-12-13T08:00:00Z';
  let file: Buffer | Error = Buffer.from('-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n');
  const globals = {} as Record<PropertyKey, unknown>;
  const rootCa = load('src/lib/caddy/root-ca.ts', {
    'node:crypto': { X509Certificate: class {} },
    '@/lib/incus/server': {
      instanceLastStart: async (name: string) => { assert.equal(name, 'youeye-caddy'); if (started === 'fail') throw new Error('incus'); return started; },
      incusDownloadFile: async (container: string, file_: string) => {
        pulls.push(`${container}:${file_}`);
        if (file instanceof Error) throw file;
        return file;
      },
      execShell: async () => { throw new Error('no command runs in Caddy'); },
    },
  }, { globalThis: globals });
  const [a, b] = await Promise.all([rootCa.readCaddyRootCertificate(), rootCa.readCaddyRootCertificate()]);
  assert.equal(a, b);
  assert.match(a, /BEGIN CERTIFICATE/);
  assert.deepEqual(pulls, ['youeye-caddy:/data/caddy/pki/authorities/local/root.crt']);
  await rootCa.readCaddyRootCertificate();
  assert.equal(pulls.length, 1, 'same start of Caddy: kept');
  started = '2026-12-13T09:00:00Z';
  await rootCa.readCaddyRootCertificate();
  assert.equal(pulls.length, 2, 'Caddy started again: read again');
  started = 'fail';
  await rootCa.readCaddyRootCertificate();
  await rootCa.readCaddyRootCertificate();
  assert.equal(pulls.length, 4, 'Incus can\'t say when Caddy started: read, not kept');
  started = '2026-12-13T10:00:00Z';
  file = new Error('404');
  assert.equal(await rootCa.readCaddyRootCertificate(), null);
  file = Buffer.from('not a certificate');
  assert.equal(await rootCa.readCaddyRootCertificate(), null, 'a missing certificate is asked for again');
  file = Buffer.from('-----BEGIN CERTIFICATE-----\nB\n-----END CERTIFICATE-----\n');
  assert.match(await rootCa.readCaddyRootCertificate(), /B\n/);
  assert.equal(pulls.length, 7);
  assert.match(read('src/app/api/setup/ca-cert/route.ts'), /readCaddyRootCertificate\(\)/);
  // App proxy connections take it from here too, not a pull of their own on every pass.
  const manager = read('src/lib/bridges/manager.ts');
  assert.match(manager, /readCaddyRootCertificate\(\)/);
  assert.doesNotMatch(manager, /incusDownloadFile\('youeye-caddy'/);
});

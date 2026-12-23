import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { gzipSync } from 'node:zlib';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import { loadApp } from '../src/lib/market/app-format/compile';
import type { SetupStep } from '../src/lib/market/app-format/schema';
import { INTENDED_RESTART_GRACE_MS, isIntendedRestart } from '../src/lib/apps/intended-restarts';
import {
  cappedFetch, installSetupPlan, runSetup, SETUP_LIMITS, SetupStepError,
  type SetupHttpRequest, type SetupPurpose, type SetupRunContext, type SetupTransport,
} from '../src/lib/market/setup-runner';
import { secretTerms, SETUP_OUTPUT_LIMITS, setupOutputTail } from '../src/lib/market/setup-output';
import { sensitivitySafeInstallError } from '../src/lib/market/install-tracker';
import { runConnectionWiring, type WiringDeps } from '../src/lib/market/wire-runner';
import { connectionPort } from '../src/lib/market/connection-port';
import { setupContainers } from '../src/lib/market/setup-context';
import { connectionInterface } from '../src/lib/incus/connection-nic';
import type { AppManifest, ContainerSpec, InstallMetadata, SetupFile, VariableContext } from '../src/lib/market/types';
import { appFixture } from './fixtures/app-format';
import { checkAppAddress } from '../src/lib/incus/app-network-ipam';

const root = process.env.CONTROL_PANEL_ROOT ?? path.resolve(__dirname, '..');

// ─── Fake transport ───────────────────────────────────────

interface HttpCall { method: string; url: string; host: string; port: number; path: string; headers: Record<string, string>; body?: string }
type Responder = (call: HttpCall) => { status?: number; body?: unknown } | undefined;

interface Fake extends SetupTransport {
  http: HttpCall[];
  execs: { container: string; argv: string[]; timeoutMs: number }[];
  files: { container: string; path: string; data: string; mode: string }[];
  restarts: string[];
  sleeps: number[];
}

const ADDRESSES: Record<string, string> = {
  'app-demo': '10.10.0.2',
  'app-demo-main': '10.10.0.2',
  'app-demo-worker': '10.10.0.3',
  'app-peer': '10.20.0.2',
};

function fakeTransport(respond: Responder = () => undefined, options: {
  exitCode?: (argv: string[]) => number;
  output?: (argv: string[]) => { stdout?: string; stderr?: string };
} = {}): Fake {
  const fake: Fake = {
    http: [], execs: [], files: [], restarts: [], sleeps: [],
    async address(container, _network, iface) {
      // A connection NIC: the consumer's address on the peer's network.
      if (iface) return `${ADDRESSES[container] ?? '10.99.0.2'}|${iface}` === `10.10.0.2|${connectionInterface('peer')}` ? '10.20.0.7' : '10.99.0.9';
      const ip = ADDRESSES[container] ?? '10.99.0.2';
      return ip;
    },
    async fetch(url: string, request: SetupHttpRequest) {
      const parsed = new URL(url);
      const call: HttpCall = {
        method: request.method, url, host: parsed.hostname, port: Number(parsed.port),
        path: `${parsed.pathname}${parsed.search}`, headers: { ...request.headers }, body: request.body,
      };
      fake.http.push(call);
      const reply = respond(call) ?? {};
      const body = reply.body === undefined ? '' : typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body);
      return { status: reply.status ?? 200, body };
    },
    async exec(container, argv, timeoutMs) {
      fake.execs.push({ container, argv, timeoutMs });
      const output = options.output?.(argv) ?? { stdout: '', stderr: 'boom' };
      return { exitCode: options.exitCode?.(argv) ?? 0, stdout: output.stdout ?? '', stderr: output.stderr ?? '' };
    },
    async writeFile(container, filePath, data, mode) {
      fake.files.push({ container, path: filePath, data: data.toString('utf8'), mode });
    },
    async restart(container) { fake.restarts.push(container); },
    async sleep(ms) { fake.sleeps.push(ms); },
  };
  return fake;
}

function container(name: string, port?: number): ContainerSpec {
  return { name, type: 'oci', primary: name === 'main', image: 'x', port, environment: {}, volumes: [], network: 'isolated' };
}

/** A hand-built manifest, so tests can reach the runner with files the parser would refuse. */
function manifestWith(steps: unknown[], options: { for?: string; remove?: unknown[]; containers?: ContainerSpec[] } = {}): Pick<AppManifest, 'setups' | 'containers'> {
  const file: SetupFile = {
    name: 'setup/test.yaml',
    for: options.for ?? 'sso',
    steps: steps as SetupStep[],
    remove: options.remove as SetupStep[] | undefined,
  };
  return { setups: [file], containers: options.containers ?? [container('main', 8080), container('worker')] };
}

const VARIABLES: Partial<VariableContext> = {
  app: { id: 'demo', name: 'Demo', subdomain: 'demo', fqdn: 'demo.box.test', url: 'https://demo.box.test', internal_url: 'http://app-demo.youeye:8080' },
  secret: { admin_password: 'pw-secret' },
  sso: {
    slug: 'youeye-app-demo', issuer: 'http://10.10.0.1:3002/application/o/youeye-app-demo/', discovery_url: 'http://10.10.0.1:3002/d',
    authorize_url: 'https://id.box.test/application/o/authorize', client_id: 'youeye-app-demo', client_secret: 'cs',
    callback_url: 'https://demo.box.test/cb', logout_url: 'https://id.box.test/logout', admin_group: 'admin',
  },
  identity: { name: 'YouEye ID', external_url: 'https://id.box.test', internal_url: 'http://10.10.0.1:3002' },
};

function context(transport: SetupTransport, changes: Partial<SetupRunContext> = {}): SetupRunContext {
  return {
    appId: 'demo',
    containers: { main: 'app-demo-main', worker: 'app-demo-worker' },
    variables: VARIABLES,
    transport,
    ...changes,
  };
}

async function run(steps: unknown[], respond?: Responder, options: { for?: string; remove?: unknown[]; purpose?: SetupPurpose; context?: Partial<SetupRunContext> } = {}) {
  const fake = fakeTransport(respond);
  const ran = await runSetup(manifestWith(steps, options), options.purpose ?? (options.for as SetupPurpose) ?? 'sso', context(fake, options.context));
  return { fake, ran };
}

async function refused(steps: unknown[], pattern: RegExp, respond?: Responder, options: Parameters<typeof run>[2] = {}) {
  const fake = fakeTransport(respond);
  await assert.rejects(
    runSetup(manifestWith(steps, options), options.purpose ?? (options.for as SetupPurpose) ?? 'sso', context(fake, options.context)),
    (error: unknown) => {
      assert.ok(error instanceof SetupStepError, `expected SetupStepError, got ${String(error)}`);
      assert.match(error.message, pattern);
      return true;
    },
  );
  return fake;
}

// ─── Step types ───────────────────────────────────────────

test('no setup file, or no remove steps, is a no-op', async () => {
  const fake = fakeTransport();
  assert.equal(await runSetup(appFixture(), 'sso', context(fake)), false);
  assert.equal(await runSetup(manifestWith([{ sleep: 1 }]), 'sso', context(fake, { remove: true })), false);
  assert.equal(fake.sleeps.length, 0);
});

test('wait polls the app until a 2xx', async () => {
  let calls = 0;
  const { fake } = await run([{ wait: { http: '/health', timeout: 30 } }], () => ({ status: ++calls < 3 ? 503 : 200 }));
  assert.equal(fake.http.length, 3);
  assert.equal(fake.http[0].url, 'http://10.10.0.2:8080/health');
  assert.equal(fake.sleeps.length, 2);
});

test('wait fails after its timeout', async () => {
  const fake = fakeTransport(() => ({ status: 503 }));
  // The fake sleep returns at once; let the deadline pass for real.
  fake.sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 300)));
  await assert.rejects(runSetup(manifestWith([{ wait: { http: '/health', timeout: 1 } }]), 'sso', context(fake)),
    /was not ready in time \(GET \/health returned HTTP 503\)/);
});

test('http sends method, headers and an interpolated body; saves from the response', async () => {
  const { fake } = await run([
    { http: { method: 'POST', path: '/login', headers: { 'X-Client': 'YouEye ${app.name}' }, body: { user: 'admin', password: '${secret.admin_password}', remember: true }, save: { token: 'data.tokens[0].value', all: '$' } } },
    { http: { method: 'GET', path: '/me', headers: { Authorization: 'Bearer ${vars.token}' } } },
  ], (call) => call.path === '/login' ? { body: { data: { tokens: [{ value: 'tok-1' }] } } } : { status: 204 });
  const [login, me] = fake.http;
  assert.equal(login.method, 'POST');
  assert.equal(login.headers['X-Client'], 'YouEye Demo');
  assert.deepEqual(JSON.parse(login.body!), { user: 'admin', password: 'pw-secret', remember: true });
  assert.equal(me.headers.Authorization, 'Bearer tok-1');
  assert.equal(me.body, undefined);
});

test('object and array bodies are JSON with Content-Type set automatically; strings are sent as is', async () => {
  const { fake } = await run([
    { http: { method: 'POST', path: '/a', body: { a: 1 } } },
    { http: { method: 'POST', path: '/b', body: [1, 2] } },
    { http: { method: 'POST', path: '/c', body: 'raw=${app.id}' } },
    { http: { method: 'POST', path: '/d', headers: { 'content-type': 'application/merge-patch+json' }, body: { a: 1 } } },
  ]);
  assert.equal(fake.http[0].headers['Content-Type'], 'application/json');
  assert.equal(fake.http[1].body, '[1,2]');
  assert.equal(fake.http[1].headers['Content-Type'], 'application/json');
  assert.equal(fake.http[2].body, 'raw=demo');
  assert.equal(fake.http[2].headers['Content-Type'], undefined);
  assert.equal(fake.http[3].headers['content-type'], 'application/merge-patch+json');
  assert.equal(fake.http[3].headers['Content-Type'], undefined);
});

test('form: sends interpolated fields form-encoded, so quotes and backslashes in values stay intact', async () => {
  const { fake } = await run([
    { http: { method: 'POST', path: '/api/system/settings/general', form: { sonarr_apikey: '${secret.admin_password}"\\&x=1', use_sonarr: 'true' } } },
    { http: { method: 'POST', path: '/b', headers: { 'Content-Type': 'multipart/whatever' }, form: { a: 'b' } } },
  ]);
  assert.equal(fake.http[0].headers['Content-Type'], 'application/x-www-form-urlencoded');
  assert.equal(new URLSearchParams(fake.http[0].body!).get('sonarr_apikey'), 'pw-secret"\\&x=1');
  assert.equal(new URLSearchParams(fake.http[0].body!).get('use_sonarr'), 'true');
  assert.equal(fake.http[1].headers['Content-Type'], 'multipart/whatever');
});

test('body_from + set merges into a copy of a saved value', async () => {
  const { fake } = await run([
    { http: { path: '/config', save: { config: '$' } } },
    { http: { method: 'PUT', path: '/config', body_from: 'config', set: { 'oauth.enabled': true, 'oauth.clientId': '${sso.client_id}', 'new.deep.key': 'x' } } },
    { http: { method: 'PUT', path: '/again', body_from: 'config' } },
  ], (call) => call.method === 'GET' ? { body: { oauth: { enabled: false, scope: 'openid' }, other: [1] } } : {});
  assert.deepEqual(JSON.parse(fake.http[1].body!), {
    oauth: { enabled: true, scope: 'openid', clientId: 'youeye-app-demo' }, other: [1], new: { deep: { key: 'x' } },
  });
  // The saved value itself was not changed by set.
  assert.deepEqual(JSON.parse(fake.http[2].body!), { oauth: { enabled: false, scope: 'openid' }, other: [1] });
});

test('ok codes, failures and allow_failure', async () => {
  await run([{ http: { path: '/x', ok: [404] } }], () => ({ status: 404 }));
  await refused([{ http: { path: '/x' } }], /step 1 \(http\): GET \/x returned HTTP 500/, () => ({ status: 500 }));
  const { fake } = await run([
    { http: { path: '/fails', allow_failure: true, save: { token: 'token' } } },
    { http: { path: '/next' } },
  ], (call) => ({ status: call.path === '/fails' ? 500 : 200 }));
  assert.deepEqual(fake.http.map((call) => call.path), ['/fails', '/next']);
});

test('error messages leave out query strings (they may carry tokens)', async () => {
  const fake = await refused([{ http: { path: '/sso?api_key=${secret.admin_password}' } }], /GET \/sso returned HTTP 401$/, () => ({ status: 401 }));
  assert.equal(fake.http[0].path, '/sso?api_key=pw-secret');
});

test('file writes json, yaml, ini and text into the app\'s own container', async () => {
  const { fake } = await run([
    { file: { path: '/config/a.json', json: { issuer: '${sso.issuer}', n: 1 } } },
    { file: { container: 'worker', path: '/config/b.yaml', yaml: { list: ['${app.id}'] }, mode: '0600' } },
    { file: { path: '/config/c.ini', ini: { top: 1, auth: { client: '${sso.client_id}', on: true } } } },
    { file: { path: '/config/d.txt', text: 'hello ${app.name}\n', mode: '644' } },
  ]);
  assert.deepEqual(fake.files.map((file) => [file.container, file.path, file.mode]), [
    ['app-demo-main', '/config/a.json', '0644'],
    ['app-demo-worker', '/config/b.yaml', '0600'],
    ['app-demo-main', '/config/c.ini', '0644'],
    ['app-demo-main', '/config/d.txt', '0644'],
  ]);
  assert.deepEqual(JSON.parse(fake.files[0].data), { issuer: VARIABLES.sso!.issuer, n: 1 });
  assert.equal(fake.files[1].data, 'list:\n  - demo\n');
  assert.equal(fake.files[2].data, 'top=1\n\n[auth]\nclient=youeye-app-demo\non=true\n');
  assert.equal(fake.files[3].data, 'hello Demo\n');
});

test('file paths stay absolute without ".." after interpolation; INI values stay on one line', async () => {
  const dots = { ...VARIABLES, app: { ...VARIABLES.app!, id: '..' } };
  await refused([{ file: { path: '/config/${app.id}/x', text: 'x' } }], /not an absolute path/, undefined, { context: { variables: dots } });
  await refused([{ file: { path: '/config/x.ini', ini: { a: 'one\ntwo' } } }], /single-line/);
});

test('exec passes argv without a shell, with its timeout', async () => {
  const { fake } = await run([
    { exec: { run: ['php', 'occ', 'user_oidc:provider', '${identity.name}', '--clientsecret=${sso.client_secret}; rm -rf /'], timeout: 120 } },
    { exec: { container: 'worker', run: ['valkey-cli', 'FLUSHALL'] } },
  ]);
  assert.deepEqual(fake.execs[0], {
    container: 'app-demo-main',
    argv: ['php', 'occ', 'user_oidc:provider', 'YouEye ID', '--clientsecret=cs; rm -rf /'],
    timeoutMs: 120_000,
  });
  assert.deepEqual(fake.execs[1], { container: 'app-demo-worker', argv: ['valkey-cli', 'FLUSHALL'], timeoutMs: SETUP_LIMITS.execMs });
});

test('setup failures name the path as the file wrote it, never the substituted secret', async () => {
  const leaks = (error: Error) => !error.message.includes('pw-secret');
  await assert.rejects(run([{ http: { path: '/api/${secret.admin_password}' } }], () => ({ status: 500 })),
    (error: Error) => leaks(error) && /\/api\/\$\{secret\.admin_password\} returned HTTP 500/.test(error.message));
  await assert.rejects(run([{ http: { path: '/a', for_each: { path: '/list/${secret.admin_password}' } } }], () => ({ status: 404 })), leaks);
  await assert.rejects(run([{ wait: { http: '/ready/${secret.admin_password}', timeout: 1 } }], () => ({ status: 503 })), leaks);
  await assert.rejects(run([{ file: { path: '${secret.admin_password}', text: 'x' } }]), leaks);
});

test('a failing exec fails the step unless allow_failure', async () => {
  const fake = fakeTransport(() => undefined, { exitCode: (argv) => (argv[0] === 'bad' ? 3 : 0) });
  // The step's redacted output tail follows.
  await assert.rejects(runSetup(manifestWith([{ exec: { run: ['bad'] } }]), 'sso', context(fake)),
    (error: Error) => /bad exited with 3: boom$/.test(error.message));
  assert.equal(await runSetup(manifestWith([{ exec: { run: ['bad'], allow_failure: true } }, { exec: { run: ['good'] } }]), 'sso', context(fake)), true);
  assert.deepEqual(fake.execs.map((call) => call.argv[0]), ['bad', 'bad', 'good']);
});

test('a failing step leaves its output tail, bounded and redacted, in the error, the journal and allowed failures', async () => {
  const noisy = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n');
  const fake = fakeTransport(() => undefined, {
    exitCode: (argv) => (argv[0] === 'good' ? 0 : 1),
    output: (argv) => (argv[0] === 'noisy'
      ? { stdout: `${noisy}\n${'x'.repeat(1000)}` }
      : { stdout: 'Installing \u001b[32mapps\u001b[0m\nusing pw-secret and cs', stderr: 'Error: password=hunter22 rejected\nAuthorization: Bearer abcdefghijkl123\n' }),
  });
  const errors: string[] = [];
  const warnings: string[] = [];
  const original = { error: console.error, warn: console.warn };
  console.error = (...args: unknown[]) => { errors.push(args.join(' ')); };
  console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')); };
  try {
    await assert.rejects(runSetup(manifestWith([{ exec: { run: ['occ', '${secret.admin_password}'] } }]), 'sso', context(fake)),
      (error: unknown) => {
        assert.ok(error instanceof SetupStepError);
        assert.equal(error.output, [
          'stdout:', 'Installing apps', 'using <redacted> and cs',
          'stderr:', 'Error: password=<redacted> rejected', 'Authorization: <redacted> <redacted>',
        ].join('\n'));
        // `cs` is shorter than SETUP_OUTPUT_LIMITS.minTerm: too short to search for.
        assert.match(error.message, /occ exited with 1: Installing apps \| using <redacted> and cs \| Error: password=<redacted> rejected/);
        assert.doesNotMatch(error.message, /pw-secret|hunter22|abcdefghijkl123/);
        return true;
      });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /step 1 \(exec\) failed: occ exited with 1; its output ended with:\n {2}stdout:\n {2}Installing apps/);
    assert.doesNotMatch(errors[0], /pw-secret|hunter22|abcdefghijkl123|\u001b/);

    // Long output: the last 20 lines, each cut at 300 characters.
    const allowed: Array<{ message: string; output?: string }> = [];
    assert.equal(await runSetup(manifestWith([{ exec: { run: ['noisy'], allow_failure: true } }, { exec: { run: ['good'] } }]), 'sso',
      context(fake, { onAllowedFailure: (failure) => allowed.push(failure) })), true);
    const lines = allowed[0].output!.split('\n');
    assert.equal(lines.length, SETUP_OUTPUT_LIMITS.lines);
    assert.equal(lines[0], 'line 22');
    assert.equal(lines.at(-1), `${'x'.repeat(SETUP_OUTPUT_LIMITS.lineChars)}…`);
    assert.ok(allowed[0].message.length < 200 + SETUP_OUTPUT_LIMITS.messageChars);
    assert.match(warnings.at(-1)!, /failed \(allowed\): noisy exited with 1; its output ended with:\n {2}line 22/);
  } finally {
    console.error = original.error;
    console.warn = original.warn;
  }

  // An http step: the response body's tail, query string and secrets left out; a redirect's body is not shown.
  await refused([{ http: { path: '/api?key=${secret.admin_password}' } }],
    /GET \/api returned HTTP 400: \{"error":"bad token <redacted>","client_secret":<redacted>\}$/,
    () => ({ status: 400, body: { error: 'bad token pw-secret', client_secret: 'cs-long-value' } }));
  await refused([{ http: { path: '/r' } }], /GET \/r returned HTTP 302 \(redirects are not followed\)$/, () => ({ status: 302, body: 'Location: x' }));
});

test('setup output redaction: known secrets, secret shapes, PEM blocks across lines', () => {
  const terms = secretTerms({
    secret: { admin_password: 'pw-secret', short: 'ab' },
    database: { url: 'postgres://app:dbpass99@10.0.0.1/app', password: 'dbpass99', name: 'app' },
    sso: { client_id: 'youeye-app-demo', client_secret: 'cs-secret-1' },
    saved: { api_token: 'saved-token-7', count: '12' },
  });
  assert.deepEqual(new Set(terms), new Set(['pw-secret', 'postgres://app:dbpass99@10.0.0.1/app', 'dbpass99', 'cs-secret-1', 'saved-token-7']));
  assert.equal(terms[0], 'postgres://app:dbpass99@10.0.0.1/app');
  const text = [
    'connect postgres://app:dbpass99@10.0.0.1/app failed', 'ab is fine', 'id youeye-app-demo',
    '-----BEGIN PRIVATE KEY-----', 'MIIEv', '-----END PRIVATE KEY-----',
    'jwt eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl', 'token ghp_abcdefghijklmnop', 'mysql --password hunter22 -u root',
    'url https://user:pass1234@example.test/x', '"api_key": "k-123456"', 'saved-token-7',
  ].join('\n');
  const tail = setupOutputTail({ stderr: text }, terms);
  for (const secret of ['dbpass99', 'MIIEv', 'eyJzdWIiOi', 'ghp_abcdefghijklmnop', 'hunter22', 'pass1234', 'k-123456', 'saved-token-7']) {
    assert.ok(!tail.includes(secret), `${secret} leaked: ${tail}`);
  }
  assert.match(tail, /ab is fine/);
  assert.match(tail, /id youeye-app-demo/);
  assert.match(tail, /<redacted pem>/);
  assert.equal(setupOutputTail({ stdout: '\n  \n', stderr: '' }, terms), '');
});

test('a cancelled run cuts what only reads (a wait, a GET, a sleep) and lets a write under way finish; no later step runs', async () => {
  // A wait for an app that never answers: cut short at the cancel, not after its timeout, and never "not ready".
  const fake = fakeTransport(() => ({ status: 503 }));
  const controller = new AbortController();
  fake.sleep = (ms) => { fake.sleeps.push(ms); controller.abort(); return new Promise(() => {}); };
  await assert.rejects(
    runSetup(manifestWith([{ wait: { http: '/health', timeout: 600 } }, { exec: { run: ['after'] } }]), 'sso', context(fake, { signal: controller.signal })),
    (error: unknown) => (error as Error).name === 'SetupAbortedError',
  );
  assert.equal(fake.execs.length, 0);
  // A GET under way in an allow_failure step: cut, the cancel is no allowed failure, and the file ends there.
  const hanging = fakeTransport();
  const cancel = new AbortController();
  const allowed: unknown[] = [];
  hanging.fetch = async () => { cancel.abort(); return new Promise(() => {}); };
  await assert.rejects(
    runSetup(manifestWith([{ http: { method: 'GET', path: '/x', allow_failure: true } }, { sleep: 1 }]), 'sso',
      context(hanging, { signal: cancel.signal, onAllowedFailure: (failure) => allowed.push(failure) })),
    (error: unknown) => (error as Error).name === 'SetupAbortedError',
  );
  assert.deepEqual([allowed, hanging.sleeps], [[], []]);
  // A sleep step under way: cut.
  const sleeping = fakeTransport();
  const stop = new AbortController();
  sleeping.sleep = () => { stop.abort(); return new Promise(() => {}); };
  await assert.rejects(runSetup(manifestWith([{ sleep: 30 }]), 'sso', context(sleeping, { signal: stop.signal })),
    (error: unknown) => (error as Error).name === 'SetupAbortedError');
  // A POST and an exec under way may write (Radarr saves a download client): the run waits for them to end, so what
  // follows the cancel (a Disconnect's remove: steps) sees what they wrote; then it ends before its next step.
  for (const step of [{ http: { method: 'POST', path: '/api/v3/downloadclient' } }, { exec: { run: ['configure'] } }]) {
    const writing = fakeTransport();
    const cut = new AbortController();
    let finish: () => void = () => {};
    const landed = new Promise<void>((resolve) => { finish = resolve; });
    const fetch = writing.fetch.bind(writing);
    const exec = writing.exec.bind(writing);
    writing.fetch = async (url, request) => { cut.abort(); await landed; return fetch(url, request); };
    writing.exec = async (container, argv, timeoutMs) => { cut.abort(); await landed; return exec(container, argv, timeoutMs); };
    let ended = false;
    const run = runSetup(manifestWith([step, { exec: { run: ['after'] } }]), 'sso', context(writing, { signal: cut.signal }))
      .finally(() => { ended = true; });
    run.catch(() => undefined);
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(ended, false, `${Object.keys(step)[0]}: the run waits for the write under way`);
    finish();
    await assert.rejects(run, (error: unknown) => (error as Error).name === 'SetupAbortedError');
    assert.deepEqual([writing.http.length + writing.execs.length, writing.execs.some((call) => call.argv[0] === 'after')], [1, false],
      'the write landed; the next step never ran');
  }
  // Cancelled before it began: no step runs.
  const before = fakeTransport();
  await assert.rejects(runSetup(manifestWith([{ exec: { run: ['x'] } }]), 'sso', context(before, { signal: AbortSignal.abort() })),
    (error: unknown) => (error as Error).name === 'SetupAbortedError');
  assert.equal(before.execs.length, 0);
});

test('restart and sleep', async () => {
  const { fake } = await run([{ restart: 'worker' }, { sleep: 15 }]);
  assert.deepEqual(fake.restarts, ['app-demo-worker']);
  assert.deepEqual(fake.sleeps, [15_000]);
});

test('a restart step is the app\'s intended restart while it runs and for its grace after, a failed one too', async () => {
  const fake = fakeTransport();
  const seen: boolean[] = [];
  fake.restart = async (container) => { fake.restarts.push(container); seen.push(isIntendedRestart('demo')); };
  isIntendedRestart('demo', Number.MAX_SAFE_INTEGER); // forgets the mark of an earlier test's restart step
  try {
    assert.equal(isIntendedRestart('demo'), false);
    await runSetup(manifestWith([{ restart: 'main' }]), 'sso', context(fake));
    assert.deepEqual(seen, [true]);
    assert.equal(isIntendedRestart('demo'), true, 'still marked while the app comes up');
    assert.equal(isIntendedRestart('demo', Date.now() + INTENDED_RESTART_GRACE_MS), false, 'then watched as before');
    fake.restart = async () => { throw new Error('could not start after its stop'); };
    await assert.rejects(runSetup(manifestWith([{ restart: 'main' }]), 'sso', context(fake)), /could not start/);
    assert.equal(isIntendedRestart('demo'), true);
  } finally {
    isIntendedRestart('demo', Number.MAX_SAFE_INTEGER);
  }
});

test('steps only reach this app\'s own containers', async () => {
  await refused([{ exec: { container: 'postgres', run: ['true'] } }], /"postgres" is not a container of demo/);
  await refused([{ restart: 'youeye-control' }], /not a container of demo/);
  await refused([{ file: { container: 'other', path: '/x', text: '' } }], /not a container of demo/);
  await refused([{ http: { container: 'worker', path: '/x' } }], /container "worker" has no port/);
  // Inherited names are not containers either.
  await refused([{ restart: 'constructor' }], /not a container of demo/);
});

// ─── URL safety (bug 2) ───────────────────────────────────

test('http paths are relative to the container; the runner builds the URL', async () => {
  const absolute = await refused([{ http: { path: 'http://169.254.169.254/latest' } }], /is not a path on the app/);
  assert.equal(absolute.http.length, 0);
  const evil = { ...VARIABLES, app: { ...VARIABLES.app!, id: '/evil.example' } };
  const injected = await refused([{ http: { path: '/${app.id}/x' } }], /is not a path on the app/, undefined, { context: { variables: evil } });
  assert.equal(injected.http.length, 0);
  const at = { ...VARIABLES, app: { ...VARIABLES.app!, id: '@evil.example' } };
  const { fake } = await run([{ http: { path: '/${app.id}' } }], undefined, { context: { variables: at } });
  assert.equal(new URL(fake.http[0].url).host, '10.10.0.2:8080');
  await refused([{ http: { path: '/../admin' } }], /is not a path on the app/);
});

test('a host name from the transport is refused; only an IP address is used', async () => {
  const fake = fakeTransport();
  fake.address = async () => 'evil.example';
  await assert.rejects(runSetup(manifestWith([{ http: { path: '/x' } }]), 'sso', context(fake)), /no IP address/);
  assert.equal(fake.http.length, 0);
});

test('a container address is used only inside its app network, never the gateway', () => {
  const network = { cidr: '10.76.0.32/27', gateway: '10.76.0.33' };
  assert.equal(checkAppAddress('10.76.0.34', network), '10.76.0.34');
  assert.throws(() => checkAppAddress('10.76.0.33', network), /gateway/);
  for (const outside of ['10.0.3.10', '10.76.0.32', '10.76.0.63', '10.76.0.64', '127.0.0.1']) {
    assert.throws(() => checkAppAddress(outside, network), /outside the app network/, outside);
  }
  assert.throws(() => checkAppAddress('fd00::1', network), /no IPv4 address/);
});

test('own containers are looked up on the app\'s network and the peer on the peer\'s; a checked address is reused', async () => {
  const fake = fakeTransport();
  const lookups: string[] = [];
  const address = fake.address.bind(fake);
  fake.address = async (container, network, iface) => {
    lookups.push(`${container}@${network}${iface ? `/${iface}` : ''}`);
    return address(container, network, iface);
  };
  await runSetup(manifestWith([
    { http: { path: '/a' } }, { http: { path: '/b' } }, { http: { path: '/c', target: 'peer' } },
  ], { for: 'connect:peer' }), 'connect:peer', context(fake, { peer: { appId: 'peer', container: 'app-peer', port: 9696 } }));
  assert.deepEqual(lookups, ['app-demo-main@demo', 'app-peer@peer']);
  assert.equal(fake.http.length, 3);
});

async function localServer(handler: (path: string) => { status: number; headers?: Record<string, string>; body?: string | Buffer }) {
  const hits: string[] = [];
  const server: Server = createServer((request, response) => {
    hits.push(request.url ?? '');
    const reply = handler(request.url ?? '');
    response.writeHead(reply.status, reply.headers);
    response.end(reply.body ?? '');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, hits, port: (server.address() as AddressInfo).port };
}

test('redirects are never followed (real fetch against a local server)', async () => {
  const { server, hits, port } = await localServer((url) => url === '/start'
    ? { status: 302, headers: { Location: 'http://169.254.169.254/latest/meta-data' } }
    : url === '/local' ? { status: 301, headers: { Location: '/other' } } : { status: 200, body: '{}' });
  try {
    const transport: SetupTransport = { ...fakeTransport(), address: async () => '127.0.0.1', fetch: cappedFetch };
    const manifest = (steps: unknown[]) => manifestWith(steps, { containers: [container('main', port)] });
    await assert.rejects(runSetup(manifest([{ http: { path: '/start#client-only' } }]), 'sso', context(transport)),
      /GET \/start returned HTTP 302 \(redirects are not followed\)/);
    await assert.rejects(runSetup(manifest([{ http: { path: '/local' } }]), 'sso', context(transport)), /HTTP 301/);
    assert.equal(await runSetup(manifest([{ http: { path: '/start', ok: [302] } }]), 'sso', context(transport)), true);
    assert.deepEqual(hits, ['/start', '/local', '/start']);
  } finally {
    server.close();
  }
});

test('an HTTP 421 response never resends a POST', async () => {
  let calls = 0;
  const { server, port } = await localServer(() => ({ status: ++calls === 1 ? 421 : 201 }));
  try {
    const transport = { ...fakeTransport(), address: async () => '127.0.0.1', fetch: cappedFetch };
    const manifest = manifestWith([{ http: { method: 'POST', path: '/signup', body: 'test' } }],
      { containers: [container('main', port)] });
    await assert.rejects(runSetup(manifest, 'sso', context(transport)), /POST \/signup returned HTTP 421/);
    assert.equal(calls, 1);
  } finally {
    server.close();
  }
});

test('an app that closes the connection before it answers is named so, and the POST is not sent again', async () => {
  let calls = 0;
  const server = createServer((request) => {
    calls += 1;
    // Read the whole POST, then drop the connection without an answer.
    request.resume();
    request.on('end', () => request.socket.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const port = (server.address() as AddressInfo).port;
    const transport = { ...fakeTransport(), address: async () => '127.0.0.1', fetch: cappedFetch };
    const manifest = manifestWith([{ http: { method: 'POST', path: '/signup', body: 'test' } }],
      { containers: [container('main', port)] });
    await assert.rejects(runSetup(manifest, 'sso', context(transport)),
      /POST \/signup: the app closed the connection before it answered/);
    assert.equal(calls, 1);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('a compressed response is decoded within the same size cap', async () => {
  const { server, port } = await localServer(() => ({
    status: 200, headers: { 'Content-Encoding': 'gzip' }, body: gzipSync('a'.repeat(1024)),
  }));
  try {
    const url = `http://127.0.0.1:${port}/`;
    const req = { method: 'GET', headers: {}, timeoutMs: 1000, maxBytes: 1024 };
    assert.equal((await cappedFetch(url, req)).body, 'a'.repeat(1024));
    await assert.rejects(cappedFetch(url, { ...req, maxBytes: 100 }), /response is larger than 100 bytes/);
  } finally {
    server.close();
  }
});

test('responses are size-capped', async () => {
  const big = Buffer.alloc(SETUP_LIMITS.responseBytes + 1, 'a');
  const { server, port } = await localServer((url) => url === '/declared'
    ? { status: 200, body: big }
    : { status: 200, headers: { 'Transfer-Encoding': 'chunked' }, body: big });
  try {
    const transport: SetupTransport = { ...fakeTransport(), address: async () => '127.0.0.1', fetch: cappedFetch };
    const manifest = (pathName: string) => manifestWith([{ http: { path: pathName } }], { containers: [container('main', port)] });
    await assert.rejects(runSetup(manifest('/declared'), 'sso', context(transport)), /larger than 4194304 bytes/);
    await assert.rejects(runSetup(manifest('/chunked'), 'sso', context(transport)), /larger than 4194304 bytes/);
  } finally {
    server.close();
  }
});

test('requests are time-limited', async () => {
  const server = createServer(() => { /* never answers */ });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/slow`;
    await assert.rejects(cappedFetch(url, { method: 'GET', headers: {}, timeoutMs: 200, maxBytes: 10 }), /timed out|abort/i);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('a header with a line break is refused', async () => {
  const evil = { ...VARIABLES, secret: { admin_password: 'x\r\nHost: evil' } };
  await refused([{ http: { path: '/x', headers: { Authorization: '${secret.admin_password}' } } }], /line break/, undefined, { context: { variables: evil } });
});

// ─── Peer target ──────────────────────────────────────────

const PEER = { appId: 'peer', container: 'app-peer', port: 9696 };

test('target: peer reaches the approved peer\'s primary container in its connect file', async () => {
  const { fake } = await run([
    { http: { method: 'POST', path: '/api/v1/applications', target: 'peer', headers: { 'X-Api-Key': '${peer.api_key}' }, body: { url: '${self.url}' } } },
    { http: { method: 'POST', path: '/api/v3/downloadclient', body: { host: '${peer.host}' } } },
  ], undefined, {
    for: 'connect:peer',
    context: {
      peer: PEER,
      variables: { ...VARIABLES, peer: { id: 'peer', host: '10.20.0.2', url: 'http://10.20.0.2:9696', api_key: 'pk' }, self: { host: '10.10.0.2', url: 'http://10.10.0.2:8080', api_key: 'sk' } },
    },
  });
  assert.equal(fake.http[0].url, 'http://10.20.0.2:9696/api/v1/applications');
  assert.equal(fake.http[0].headers['X-Api-Key'], 'pk');
  assert.equal(fake.http[1].url, 'http://10.10.0.2:8080/api/v3/downloadclient');
});

test('target: peer is refused outside a connect file, for another peer, and with a container', async () => {
  const step = { http: { path: '/x', target: 'peer' } };
  const outside = await refused([step], /only allowed in a connect file/, undefined, { context: { peer: PEER } });
  assert.equal(outside.http.length, 0);
  await refused([step], /needs the approved connection to peer/, undefined, { for: 'connect:peer' });
  await refused([step], /needs the approved connection to peer/, undefined, { for: 'connect:peer', context: { peer: { ...PEER, appId: 'other' } } });
  await refused([{ http: { path: '/x', target: 'peer', container: 'main' } }], /primary container/, undefined, { for: 'connect:peer', context: { peer: PEER } });
});

// ─── Prototype pollution (bug 3) ──────────────────────────

function assertNotPolluted(): void {
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted'), false);
}

test('set refuses __proto__, constructor and prototype in a key path', async () => {
  const save = { http: { path: '/c', save: { config: '$' } } };
  const respond: Responder = () => ({ body: { a: {} } });
  for (const key of ['__proto__.polluted', 'a.__proto__.polluted', 'constructor.prototype.polluted', 'a.prototype']) {
    await refused([save, { http: { method: 'PUT', path: '/c', body_from: 'config', set: { [key]: 'yes' } } }], /is not allowed/, respond);
  }
  await refused([{ http: { method: 'PUT', path: '/c', set: { 'x.constructor': 1 } } }], /"constructor" is not allowed/);
  assertNotPolluted();
});

test('saved JSON with __proto__, constructor or prototype keys is refused', async () => {
  for (const body of [
    '{"a":{"__proto__":{"polluted":1}}}',
    '{"a":{"constructor":{"prototype":{"polluted":1}}}}',
    '{"a":[{"prototype":1}]}',
  ]) {
    await refused([{ http: { path: '/c', save: { x: 'a' } } }], /is not allowed/, () => ({ body }));
    await refused([{ http: { path: '/c', save: { x: '$' } } }], /is not allowed/, () => ({ body }));
  }
  // A save path cannot walk into a prototype either.
  await refused([{ http: { path: '/c', save: { x: '__proto__' } } }], /is not allowed/, () => ({ body: {} }));
  // Nor a body inside the setup file itself.
  await refused([{ http: { method: 'POST', path: '/c', body: JSON.parse('{"__proto__":{"polluted":1}}') } }], /is not allowed/);
  assertNotPolluted();
});

test('${vars.__proto__…} and other prototype lookups are refused', async () => {
  for (const name of ['vars.__proto__', 'vars.__proto__.toString', 'vars.constructor', 'secret.constructor.name', 'app.prototype']) {
    const fake = await refused([{ http: { path: `/x/\${${name}}` } }], /is not allowed/);
    assert.equal(fake.http.length, 0);
  }
  // Also in conditions, which are otherwise lenient.
  await refused([{ http: { path: '/x', if: { empty: '${vars.__proto__}' } } }], /is not allowed/);
  // Inherited properties never resolve.
  await refused([{ http: { path: '/x/${vars.toString}' } }], /unresolved variable/);
  assertNotPolluted();
});

test('for_each items with __proto__ keys are refused', async () => {
  await refused([{ http: { method: 'DELETE', path: '/i/${item.id}', for_each: { path: '/i' } } }], /is not allowed/,
    (call) => call.method === 'GET' ? { body: '[{"id":1,"__proto__":{"polluted":1}}]' } : {});
  assertNotPolluted();
});

// ─── File deadline ────────────────────────────────────────

/** A fake transport on a fake clock: sleeps and requests move the clock. */
function clockedTransport(respond: Responder = () => undefined, requestMs = 0) {
  const clock = { now: 1_000_000 };
  const fake = fakeTransport(respond);
  const fetch = fake.fetch.bind(fake);
  const timeouts: number[] = [];
  Object.assign(fake, {
    now: () => clock.now,
    async sleep(ms: number) { fake.sleeps.push(ms); clock.now += ms; },
    async fetch(url: string, request: SetupHttpRequest) {
      timeouts.push(request.timeoutMs);
      clock.now += requestMs;
      return fetch(url, request);
    },
  });
  return { fake, clock, timeouts };
}

async function deadlineRun(steps: unknown[], transport: SetupTransport) {
  return runSetup(manifestWith(steps), 'sso', context(transport));
}

test('a 90 second HTTP step can complete a request that takes more than 30 seconds', async () => {
  const { fake, timeouts } = clockedTransport(undefined, 45_000);
  await deadlineRun([{ http: { method: 'POST', path: '/signup', timeout: 90 } }], fake);
  assert.deepEqual(timeouts, [90_000]);
  assert.equal(fake.http.length, 1);
});

test('a custom HTTP step deadline covers the list request and every item', async () => {
  const { fake, timeouts } = clockedTransport(
    (call) => call.path === '/list' ? { body: [{ id: 1 }, { id: 2 }] } : { status: 204 }, 20_000,
  );
  await deadlineRun([{ http: { method: 'DELETE', path: '/items/${item.id}', timeout: 90, for_each: { path: '/list' } } }], fake);
  assert.deepEqual(timeouts, [90_000, 70_000, 50_000]);
});

test('a refused connection is retried within the HTTP step limit', async () => {
  const refused = new Error('fetch failed', { cause: Object.assign(new Error('private network details'), { code: 'ECONNREFUSED' }) });
  const post = { http: { method: 'POST', path: '/signup/${secret.admin_password}?key=private-query', timeout: 5 } };
  const { fake, timeouts } = clockedTransport(() => {
    if (timeouts.length === 1) throw refused;
    return { status: 201 };
  });
  await deadlineRun([post], fake);
  assert.deepEqual(timeouts, [5000, 3000]);
  assert.deepEqual(fake.sleeps, [2000]);

  const never = clockedTransport(() => { throw refused; });
  await assert.rejects(deadlineRun([post], never.fake), (error) => {
    assert.ok(error instanceof SetupStepError);
    assert.equal(sensitivitySafeInstallError(error),
      'setup/test.yaml step 1 (http): POST /signup/${secret.admin_password}: the connection was refused');
    return true;
  });
  assert.deepEqual(never.timeouts, [5000, 3000, 1000]);
});

for (const stalledBody of [false, true]) {
  test(`a timed-out POST ${stalledBody ? 'with a stalled response body' : 'without a response'} is sent once`, async () => {
    let requests = 0;
    const server = createServer((_request, response) => {
      requests++;
      if (stalledBody) response.writeHead(503).write('private response content');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const transport: SetupTransport = {
        ...fakeTransport(),
        address: async () => '127.0.0.1',
        fetch(url, request) {
          assert.equal(request.timeoutMs > 29_000 && request.timeoutMs <= 30_000, true);
          return cappedFetch(url, { ...request, timeoutMs: 200 });
        },
      };
      const manifest = manifestWith(
        [{ http: { method: 'POST', path: '/signup/${secret.admin_password}?key=private-query', body: '${secret.admin_password}' } }],
        { containers: [container('main', (server.address() as AddressInfo).port)] },
      );
      await assert.rejects(runSetup(manifest, 'sso', context(transport)), (error) => {
        assert.ok(error instanceof SetupStepError);
        const reason = stalledBody
          ? 'POST /signup/${secret.admin_password} returned HTTP 503, but the response did not finish within 30 s'
          : 'no answer from POST /signup/${secret.admin_password} within 30 s';
        assert.equal(sensitivitySafeInstallError(error), `setup/test.yaml step 1 (http): ${reason}`);
        assert.equal(error.httpFailure?.statusCode, stalledBody ? 503 : undefined);
        return true;
      });
      assert.equal(requests, 1);
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });
}

test('a step cut at the setup file\'s deadline ends the file, also when its timer ends a moment before the clock says so', async () => {
  const transport = fakeTransport();
  transport.address = () => new Promise(() => {});
  const begun = Date.now();
  // (A timer may end a few milliseconds early by the clock.)
  transport.now = () => begun + Math.min(Date.now() - begun, 30);
  const manifest = manifestWith([{ http: { method: 'POST', path: '/signup', timeout: 90, allow_failure: true } }]);
  await assert.rejects(runSetup(manifest, 'sso', context(transport, { deadlineMs: 50 })), /finding the app address timed out/);
});

test('a slow address lookup is bounded by the time left for the setup file', async () => {
  const transport = fakeTransport();
  transport.address = () => new Promise(() => {});
  const manifest = manifestWith([{ http: { method: 'POST', path: '/signup', timeout: 90, allow_failure: true } }]);
  await assert.rejects(runSetup(manifest, 'sso', context(transport, { deadlineMs: 50 })), (error) => {
    assert.equal(sensitivitySafeInstallError(error), 'setup/test.yaml step 1 (http): POST /signup: finding the app address timed out');
    return true;
  });
  assert.equal(transport.http.length, 0);
});

test('a connection lost after a request starts never resends a POST', async () => {
  const { fake } = clockedTransport(() => {
    throw new Error('private dependency error', { cause: Object.assign(new Error('socket closed'), { code: 'UND_ERR_SOCKET' }) });
  });
  await assert.rejects(deadlineRun([{ http: { method: 'POST', path: '/signup' } }], fake), (error) => {
    assert.equal(sensitivitySafeInstallError(error), 'setup/test.yaml step 1 (http): POST /signup: the app closed the connection before it answered');
    return true;
  });
  assert.equal(fake.http.length, 1);
});

test('HTTP and wait failures report the status without the response body or expanded path', async () => {
  const path = '/health/${secret.admin_password}?key=private-query';
  for (const step of [{ http: { path } }, { wait: { http: path, timeout: 1 } }]) {
    const { fake } = clockedTransport(() => ({ status: 500, body: 'private response content' }));
    await assert.rejects(deadlineRun([step], fake), (error) => {
      assert.ok(error instanceof SetupStepError);
      assert.equal(error.httpFailure?.statusCode, 500);
      assert.match(sensitivitySafeInstallError(error), /GET \/health\/\$\{secret\.admin_password\} returned HTTP 500/);
      assert.doesNotMatch(sensitivitySafeInstallError(error), /private response|pw-secret|private-query/);
      return true;
    });
  }
});

test('a setup file has one deadline for all its steps', async () => {
  assert.equal(SETUP_LIMITS.fileMs, 20 * 60_000);
  const { fake } = clockedTransport();
  await assert.rejects(deadlineRun([{ sleep: 600 }, { sleep: 600 }, { sleep: 600 }], fake),
    (error: unknown) => error instanceof SetupStepError && error.step === 2 && /longer than 20 minutes/.test(error.message));
  assert.deepEqual(fake.sleeps, [600_000]);
});

test('a shorter deadline bounds the whole file, its wait: steps included (the periodic re-wire)', async () => {
  // Bazarr's connect file starts with `wait: /api/system/ping, timeout 180`; an app that runs but does not answer.
  const { fake, clock } = clockedTransport(() => ({ status: 503 }), 1_000);
  const started = clock.now;
  await assert.rejects(runSetup(manifestWith([{ wait: { http: '/api/system/ping', timeout: 180 } }, { http: { path: '/next' } }]),
    'sso', { ...context(fake), deadlineMs: 20_000 }),
  (error: unknown) => error instanceof SetupStepError && error.step === 1 && /not ready in time|longer than 20 seconds/.test(error.message));
  assert.ok(clock.now - started <= 20_000, `the run ended after ${clock.now - started} ms`);
  assert.ok(!fake.http.some((call) => call.path === '/next'));
  // Without it, the same wait takes its own 180 s.
  const full = clockedTransport(() => ({ status: 503 }), 1_000);
  const fullStart = full.clock.now;
  await assert.rejects(runSetup(manifestWith([{ wait: { http: '/api/system/ping', timeout: 180 } }]), 'sso', context(full.fake)));
  assert.ok(full.clock.now - fullStart >= 180_000);
  // It can only shorten the file limit, never lengthen it.
  const capped = clockedTransport();
  await assert.rejects(runSetup(manifestWith([{ sleep: 600 }, { sleep: 600 }, { sleep: 600 }]), 'sso',
    { ...context(capped.fake), deadlineMs: 60 * 60_000 }), /longer than 20 minutes/);
});

test('allow_failure never skips the deadline; requests get only the time left', async () => {
  const { fake, timeouts } = clockedTransport(undefined, 21 * 60_000);
  await assert.rejects(deadlineRun([{ http: { path: '/slow', allow_failure: true } }, { http: { path: '/never' } }], fake),
    (error: unknown) => error instanceof SetupStepError && error.step === 1 && /longer than 20 minutes/.test(error.message));
  assert.deepEqual(fake.http.map((call) => call.path), ['/slow']);
  assert.equal(timeouts[0], SETUP_LIMITS.requestMs);

  // 6 s before the deadline a request may take 6 s, not 30 s.
  const late = clockedTransport();
  await deadlineRun([{ sleep: 597 }, { sleep: 597 }, { http: { path: '/last' } }], late.fake);
  assert.equal(late.timeouts[0], 6_000);
});

test('for_each items count toward the file deadline and are capped', async () => {
  const list = Array.from({ length: SETUP_LIMITS.forEachItems }, (_, id) => ({ id }));
  const { fake } = clockedTransport((call) => (call.path === '/items' ? { body: list } : {}), 3_000);
  await assert.rejects(deadlineRun([{ http: { method: 'DELETE', path: '/items/${item.id}', for_each: { path: '/items' } } }], fake),
    /longer than 20 minutes/);
  const deletes = fake.http.filter((call) => call.method === 'DELETE').length;
  assert.ok(deletes > 0 && deletes < SETUP_LIMITS.forEachItems, `${deletes} items ran`);
  await refused([{ http: { method: 'DELETE', path: '/i/${item.id}', for_each: { path: '/i' } } }], /more than 500 items/,
    () => ({ body: Array.from({ length: SETUP_LIMITS.forEachItems + 1 }, (_, id) => ({ id })) }));
});

// ─── for_each, if, remove ─────────────────────────────────

test('for_each GETs the list and runs once per item matching where', async () => {
  const { fake } = await run([
    { http: {
      method: 'DELETE', path: '/api/v1/${item.name}', headers: { Authorization: 'Bearer t' },
      for_each: { path: '/api/v1/providers', items: 'data.providers', where: { type: 'OAUTH2', title: '${identity.name}' } },
    } },
  ], (call) => call.method === 'GET' ? { body: { data: { providers: [
    { name: 'providers/1', type: 'OAUTH2', title: 'YouEye ID' },
    { name: 'providers/2', type: 'OAUTH2', title: 'Other' },
    { name: 'providers/3', type: 'LDAP', title: 'YouEye ID' },
    { name: 'providers/4', type: 'OAUTH2', title: 'YouEye ID' },
  ] } } } : {});
  assert.deepEqual(fake.http.map((call) => `${call.method} ${call.path}`), [
    'GET /api/v1/providers', 'DELETE /api/v1/providers/1', 'DELETE /api/v1/providers/4',
  ]);
  assert.equal(fake.http[0].headers.Authorization, 'Bearer t');
});

test('for_each with a missing or empty list does nothing; numbers match by value', async () => {
  const missing = await run([{ http: { method: 'DELETE', path: '/x/${item.id}', for_each: { path: '/x', items: 'list' } } }], () => ({ body: {} }));
  assert.equal(missing.fake.http.length, 1);
  const numbers = await run([{ http: { method: 'DELETE', path: '/x/${item.id}', for_each: { path: '/x', where: { port: 8080 } } } }],
    (call) => call.method === 'GET' ? { body: [{ id: 1, port: 8080 }, { id: 2, port: 9090 }] } : {});
  assert.deepEqual(numbers.fake.http.map((call) => call.path), ['/x', '/x/1']);
  await refused([{ http: { path: '/x/${item.id}', for_each: { path: '/x' } } }], /not an array/, () => ({ body: { a: 1 } }));
});

test('if: equals, not_equals, empty, not_empty (unsaved values are empty)', async () => {
  const { fake } = await run([
    { http: { path: '/token', save: { token: 'token' }, allow_failure: true } },
    { http: { path: '/a', if: { equals: ['${vars.token}', ''] } } },
    { http: { path: '/b', if: { not_equals: ['${vars.token}', ''] } } },
    { http: { path: '/c', if: { empty: '${vars.token}' } } },
    { http: { path: '/d', if: { not_empty: '${vars.token}' } } },
    { http: { path: '/e', if: { equals: ['${sso.client_id}', 'youeye-app-demo'] } } },
  ], (call) => call.path === '/token' ? { status: 401 } : {});
  assert.deepEqual(fake.http.map((call) => call.path), ['/token', '/a', '/c', '/e']);
});

test('remove runs the remove steps instead of steps', async () => {
  const { fake, ran } = await run([{ exec: { run: ['install'] } }], undefined, {
    remove: [{ exec: { run: ['uninstall'] } }], context: { remove: true },
  });
  assert.equal(ran, true);
  assert.deepEqual(fake.execs.map((call) => call.argv), [['uninstall']]);
});

// ─── Connection wiring ────────────────────────────────────

function installed(appId: string, manifest: AppManifest): InstallMetadata {
  return {
    appId, subdomain: appId, domain: 'box.test', enableSSO: false, installedAt: 'now', integration: 'basic',
    containers: manifest.containers.map((spec) => ({ name: spec.name, containerName: `app-${appId}`, type: 'oci' as const })),
  };
}

function wiringFixture(approved: boolean) {
  const consumer = appFixture({
    id: 'demo',
    secrets: { api_key: { kind: 'key' } },
    api_key: { secret: 'api_key' },
    connects: [{ app: 'peer', name: 'Peer', setup: 'setup/connect-peer.yaml' }],
  }, {
    'setup/connect-peer.yaml': {
      schema: 'youeye.setup.v1',
      for: 'connect:peer',
      steps: [
        { http: { method: 'POST', path: '/api/v1/applications', target: 'peer', headers: { 'X-Api-Key': '${peer.api_key}' }, body: { prowlarrUrl: '${peer.url}', baseUrl: '${self.url}', apiKey: '${self.api_key}' } } },
        { http: { method: 'POST', path: '/api/v3/downloadclient', headers: { 'X-Api-Key': '${self.api_key}' }, body: { host: '${peer.host}' } } },
      ],
      remove: [
        { http: { method: 'DELETE', path: '/api/v1/applications/7', target: 'peer', headers: { 'X-Api-Key': '${peer.api_key}' } } },
      ],
    },
  });
  // The peer's key lives in a secret with another name: the frozen manifest says which.
  const peer = appFixture({ id: 'peer', port: 9696, env: { KEY: '${secret.admin_password}' }, api_key: { secret: 'admin_password' } });
  const transport = fakeTransport();
  const store: Record<string, Record<string, string>> = {
    demo: { api_key: 'demo-key' },
    peer: { admin_password: 'peer-key', api_key: 'not-this-one' },
  };
  const secretReads: string[] = [];
  const deps: WiringDeps = {
    readManifest: async (appId) => (appId === 'demo' ? consumer : peer),
    readMetadata: async (appId) => installed(appId, appId === 'demo' ? consumer : peer),
    isApproved: async () => approved,
    readSecret: async (appId, name) => { secretReads.push(`${appId}/${name}`); return store[appId]?.[name] ?? null; },
    transport,
  };
  return { deps, transport, secretReads };
}

test('wiring runs the consumer\'s connect file with peer/self values from both installed apps', async () => {
  const { deps, transport, secretReads } = wiringFixture(true);
  assert.deepEqual(await runConnectionWiring('demo', 'peer', deps), { ran: true });
  const [toPeer, toSelf] = transport.http;
  assert.equal(toPeer.url, 'http://10.20.0.2:9696/api/v1/applications');
  assert.equal(toPeer.headers['X-Api-Key'], 'peer-key');
  // The peer calls the consumer back on the consumer's connection NIC; the consumer's own steps use its own address.
  assert.deepEqual(JSON.parse(toPeer.body!), { prowlarrUrl: 'http://10.20.0.2:9696', baseUrl: 'http://10.20.0.7:8080', apiKey: 'demo-key' });
  assert.equal(toSelf.url, 'http://10.10.0.2:8080/api/v3/downloadclient');
  assert.deepEqual(JSON.parse(toSelf.body!), { host: '10.20.0.2' });
  assert.deepEqual([...new Set(secretReads)].sort(), ['demo/api_key', 'peer/admin_password']);
  assert.equal(transport.execs.length, 0);
});

test('a cancelled wiring answers aborted, not a failure of the file', async () => {
  const { deps, transport } = wiringFixture(true);
  const controller = new AbortController();
  // Cancelled while its first request (a POST to the peer) is under way: that request lands, the next never starts.
  const fetch = transport.fetch.bind(transport);
  transport.fetch = async (url, request) => { controller.abort(); return fetch(url, request); };
  const result = await runConnectionWiring('demo', 'peer', deps, { signal: controller.signal });
  assert.equal(transport.http.length, 1);
  assert.equal(result.aborted, true);
  assert.equal(result.ran, false);
  assert.equal(result.reason, 'cancelled');
});

test('installed setups use the container names of the install record, never derived ones', () => {
  const manifest = { containers: [container('main', 8080), container('worker')] };
  const containers = [
    { name: 'main', containerName: 'app-demo-renamed', type: 'oci' as const },
    { name: 'worker', containerName: 'app-demo-w2', type: 'oci' as const },
  ];
  assert.deepEqual(setupContainers(manifest, { appId: 'demo', containers }), { main: 'app-demo-renamed', worker: 'app-demo-w2' });
  assert.throws(() => setupContainers(manifest, { appId: 'demo', containers: containers.slice(0, 1) }),
    /install record of demo has no container "worker"/);
});

test('removing a connection runs the consumer\'s connect file remove: steps', async () => {
  const { deps, transport } = wiringFixture(true);
  assert.deepEqual(await runConnectionWiring('demo', 'peer', deps, { remove: true }), { ran: true });
  assert.deepEqual(transport.http.map((call) => `${call.method} ${call.url}`), ['DELETE http://10.20.0.2:9696/api/v1/applications/7']);
  assert.equal(transport.http[0].headers['X-Api-Key'], 'peer-key');
});

test('a stopped consumer\'s remove: steps still run when they only call the connected app', async () => {
  // SABnzbd's connect-sonarr remove: only calls Sonarr; SABnzbd itself may already be stopped (no address).
  const { deps, transport } = wiringFixture(true);
  const address = transport.address.bind(transport);
  transport.address = async (container, network, iface) => {
    if (container === 'app-demo') throw new Error('app-demo is not running or has no eth0');
    return address(container, network, iface);
  };
  assert.deepEqual(await runConnectionWiring('demo', 'peer', deps, { remove: true }), { ran: true });
  assert.deepEqual(transport.http.map((call) => `${call.method} ${call.url}`), ['DELETE http://10.20.0.2:9696/api/v1/applications/7']);
  // Wiring a new connection still needs both addresses.
  assert.deepEqual(await runConnectionWiring('demo', 'peer', deps),
    { ran: false, error: 'Could not wire demo → peer', reason: 'app-demo is not running or has no eth0' });
});

test('a remove: wait for a consumer that is off fails at once; one whose address lookup failed while it runs still waits', async () => {
  // changedetection.io's connect-mosquitto remove: waits up to 300 s for its own page, then execs in it: against a
  // stopped app the Disconnect held it for those 5 minutes.
  const stoppedRun = async (running: boolean | null) => {
    const { deps, transport } = wiringFixture(true);
    const manifest = await deps.readManifest('demo');
    const file = manifest.setups.find((setup) => setup.for === 'connect:peer')!;
    file.remove = [{ wait: { http: '/health', timeout: 300 } }, { exec: { run: ['forget-peer'] } }] as SetupStep[];
    const address = transport.address.bind(transport);
    let lookups = 0;
    transport.address = async (container, network, iface) => {
      // Off: never an address. Running: the first lookup fails (a lease renewing), the next ones answer.
      if (container === 'app-demo' && (running === false || lookups++ === 0)) throw new Error('app-demo is not running or has no eth0');
      return address(container, network, iface);
    };
    const asked: string[] = [];
    deps.running = async (container) => { asked.push(container); return running; };
    const result = await runConnectionWiring('demo', 'peer', deps, { remove: true });
    return { result, transport, asked };
  };
  const off = await stoppedRun(false);
  assert.deepEqual(off.result, {
    ran: false, error: 'Could not unwire demo → peer', step: 'setup/connect-peer.yaml step 1 (wait)', reason: 'main is stopped',
  });
  assert.deepEqual([off.transport.sleeps, off.transport.http.length, off.transport.execs.length], [[], 0, 0], 'no polling, no later step');
  assert.deepEqual(off.asked, ['app-demo'], 'asked only for the end without an address');
  // Running (or Incus can't say): the wait polls as before, and the file goes on.
  for (const running of [true, null]) {
    const on = await stoppedRun(running);
    assert.deepEqual(on.result, { ran: true }, `running: ${running}`);
    assert.deepEqual(on.transport.execs.map((call) => call.argv), [['forget-peer']]);
  }
});

test('a remove: step that needs a stopped app\'s address fails cleanly, never with a blank address', async () => {
  const { deps, transport } = wiringFixture(true);
  const manifest = await deps.readManifest('demo');
  const file = manifest.setups.find((setup) => setup.for === 'connect:peer')!;
  file.remove = [{ http: { method: 'DELETE', path: '/clients/${self.host}', target: 'peer' } }] as SetupStep[];
  transport.address = async (container) => {
    if (container === 'app-demo') throw new Error('app-demo is not running or has no eth0');
    return '10.20.0.2';
  };
  assert.deepEqual(await runConnectionWiring('demo', 'peer', deps, { remove: true }), {
    ran: false, error: 'Could not unwire demo → peer', step: 'setup/connect-peer.yaml step 1 (http)', reason: 'unresolved variable ${self.host}',
  });
  assert.equal(transport.http.length, 0);
});

test('a remove: step that failed with allow_failure against the other app is reported, not hidden', async () => {
  // Live on 0.6.20: Sonarr was stopped while SABnzbd was uninstalled; its DELETE failed (allowed), and the
  // uninstall said nothing while Sonarr kept listing SABnzbd.
  const { deps, transport } = wiringFixture(true);
  const manifest = await deps.readManifest('demo');
  const file = manifest.setups.find((setup) => setup.for === 'connect:peer')!;
  file.remove = [
    { http: { method: 'DELETE', path: '/api/v1/applications/7', target: 'peer', allow_failure: true } },
    { http: { method: 'DELETE', path: '/api/v3/downloadclient/1', allow_failure: true } },
  ] as SetupStep[];
  transport.address = async (container) => {
    if (container === 'app-peer') throw new Error('app-peer is not running or has no eth0');
    return '10.10.0.2';
  };
  // demo is being uninstalled: the failure against peer is what may be left.
  assert.deepEqual(await runConnectionWiring('demo', 'peer', deps, { remove: true, leaving: 'demo' }),
    { ran: true, error: 'Remove steps of demo → peer failed against peer' });
  assert.deepEqual(transport.http.map((call) => `${call.method} ${call.url}`), ['DELETE http://10.10.0.2:8080/api/v3/downloadclient/1']);
  // peer is being uninstalled: a step against the leaving app is moot, nothing to report.
  assert.deepEqual(await runConnectionWiring('demo', 'peer', deps, { remove: true, leaving: 'peer' }), { ran: true });
  // A plain disconnect (nobody leaving) reports it too; wiring (steps:) keeps allow_failure silent.
  assert.deepEqual(await runConnectionWiring('demo', 'peer', deps, { remove: true }),
    { ran: true, error: 'Remove steps of demo → peer failed against peer' });
});

test('an allowed step failure is passed to onAllowedFailure with the app it ran against', async () => {
  const { deps, transport } = wiringFixture(true);
  const manifest = await deps.readManifest('demo');
  const file = manifest.setups.find((setup) => setup.for === 'connect:peer')!;
  file.remove = [
    { http: { method: 'DELETE', path: '/a', target: 'peer', allow_failure: true } },
    { http: { method: 'DELETE', path: '/b', allow_failure: true } },
  ] as SetupStep[];
  transport.fetch = async () => { throw new Error('connect ECONNREFUSED'); };
  const failures: unknown[] = [];
  const ran = await runSetup(manifest, 'connect:peer', {
    appId: 'demo', containers: { main: 'app-demo' }, variables: {}, remove: true, transport,
    peer: { appId: 'peer', container: 'app-peer', port: 9696 },
    onAllowedFailure: (failure) => failures.push(failure),
  });
  assert.equal(ran, true);
  assert.deepEqual(JSON.parse(JSON.stringify(failures)).map((f: { step: number; appId: string }) => [f.step, f.appId]),
    [[1, 'peer'], [2, 'demo']]);
});

test('a wiring failure keeps its error fixed and says which step failed and why', async () => {
  const { deps } = wiringFixture(true);
  deps.transport = clockedTransport(() => {
    throw Object.assign(new Error('connect ECONNREFUSED 10.20.0.2:9696'), { code: 'ECONNREFUSED' });
  }).fake;
  const result = await runConnectionWiring('demo', 'peer', deps);
  assert.deepEqual(result, {
    ran: false, error: 'Could not wire demo → peer', step: 'setup/connect-peer.yaml step 1 (http)',
    reason: 'POST /api/v1/applications: the connection was refused',
  });
});

test('a failed step\'s reason carries the response but no secret of the scope', async () => {
  const { deps } = wiringFixture(true);
  // Prowlarr's answer to a bad key, echoing what it was sent: both apps' keys, and a password the redactor knows by shape.
  deps.transport = fakeTransport((call) => call.port === 9696 ? {
    status: 400,
    body: [{ propertyName: 'ApiKey', errorMessage: 'API Key is invalid', attemptedValue: 'demo-key peer-key' }, { password: 'hunter2-long' }],
  } : undefined);
  const logged: string[] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => { logged.push(args.join(' ')); };
  let result;
  try {
    result = await runConnectionWiring('demo', 'peer', deps);
  } finally {
    console.error = error;
  }
  assert.equal(result.error, 'Could not wire demo → peer');
  assert.equal(result.step, 'setup/connect-peer.yaml step 1 (http)');
  assert.match(result.reason!, /^POST \/api\/v1\/applications returned HTTP 400: .*API Key is invalid/);
  for (const text of [result.reason!, logged.join('\n')]) {
    assert.doesNotMatch(text, /demo-key|peer-key|hunter2-long/);
  }
  // The journal's line names the step and the same reason.
  assert.ok(logged.some((line) => line.includes(`[wire] Failed to wire demo → peer: setup/connect-peer.yaml step 1 (http): ${result.reason}`)), logged.join('\n'));
});

test('a long reason keeps the step\'s own words and the end of the output', async () => {
  const { deps } = wiringFixture(true);
  deps.transport = fakeTransport((call) => call.port === 9696 ? { status: 500, body: `${'x'.repeat(5000)}\nthe real cause at the end` } : undefined);
  const result = await runConnectionWiring('demo', 'peer', deps);
  assert.ok(result.reason!.length <= 800, `${result.reason!.length}`);
  assert.match(result.reason!, /^POST \/api\/v1\/applications returned HTTP 500/);
  assert.match(result.reason!, /the real cause at the end$/);
});

test('a JSON body in the reason reads as one value; other output lines keep their separator', async () => {
  const { deps } = wiringFixture(true);
  // Prowlarr answers with indented JSON.
  const pretty = JSON.stringify([{ isWarning: false, propertyName: 'ApiKey', errorMessage: 'API Key is invalid', severity: 'error' }], null, 2);
  deps.transport = fakeTransport((call) => call.port === 9696 ? { status: 400, body: pretty } : undefined);
  assert.equal((await runConnectionWiring('demo', 'peer', deps)).reason,
    'POST /api/v1/applications returned HTTP 400: [ { "isWarning": false, "propertyName": "ApiKey", '
    + '"errorMessage": "API Key is invalid", "severity": "error" } ]');
  deps.transport = fakeTransport((call) => call.port === 9696 ? { status: 502, body: 'upstream failed\n   retrying\ngave up' } : undefined);
  assert.equal((await runConnectionWiring('demo', 'peer', deps)).reason,
    'POST /api/v1/applications returned HTTP 502: upstream failed | retrying | gave up');
});

test('a consumer whose installed manifest cannot be read is "unread": nothing is known about its connect file', async () => {
  const { deps } = wiringFixture(true);
  deps.readManifest = async () => { throw new Error('no frozen manifest'); };
  assert.deepEqual(await runConnectionWiring('demo', 'peer', deps), { ran: false, unread: true });
});

test('wiring is refused for a connection that is not approved', async () => {
  const { deps, transport } = wiringFixture(false);
  assert.deepEqual(await runConnectionWiring('demo', 'peer', deps),
    { ran: false, error: 'connection demo → peer is not approved', reason: 'connection demo → peer is not approved' });
  assert.equal(transport.http.length, 0);
});

// ─── Connections to an app with no web page ───────────────

/** An app with no web page (only `ports:`), as 0.6.21 allows: an MQTT broker, or a UDP-only relay. */
function noWebPage(id: string, ports: unknown[], changes: Record<string, unknown> = {}) {
  return appFixture({ id, port: undefined, health: undefined, ports, requires: { youeye: '>=0.6.21' },
    listing: { description: 'No web page', category: 'utilities', icon: 'box', web_page: false }, ...changes });
}

function noWebPageFixture(peerId: string, peer: AppManifest, steps: unknown[], consumerChanges: Record<string, unknown> = {}) {
  const consumer = appFixture({
    id: 'demo',
    connects: [{ app: peerId, name: 'Peer', setup: `setup/connect-${peerId}.yaml` }, { type: 'mqtt', name: 'Broker' }],
    ...consumerChanges,
  }, { [`setup/connect-${peerId}.yaml`]: { schema: 'youeye.setup.v1', for: `connect:${peerId}`, steps } });
  const transport = fakeTransport();
  const deps: WiringDeps = {
    readManifest: async (appId) => (appId === 'demo' ? consumer : peer),
    readMetadata: async (appId) => installed(appId, appId === 'demo' ? consumer : peer),
    isApproved: async () => true,
    readSecret: async () => null,
    transport,
  };
  return { deps, transport };
}

test('a connect file to an app with no web page runs: the port of what it provides, no url', async () => {
  // Before: the broker has no port, only ports: and provides: mqtt; wiring failed with "has no primary container port".
  const broker = noWebPage('broker', [
    { name: 'admin', protocol: 'tcp', container: 18083, host: 18083 },
    { name: 'mqtt', protocol: 'tcp', container: 1883, host: 1883 },
  ], { provides: [{ type: 'stats', port: 18083 }, { type: 'mqtt', port: 1883 }] });
  const { deps, transport } = noWebPageFixture('broker', broker, [
    { exec: { run: ['configure-broker', '${peer.host}'] } },
    { http: { method: 'GET', path: '/ping', target: 'peer' } },
  ]);
  assert.deepEqual(await runConnectionWiring('demo', 'broker', deps), { ran: true });
  assert.deepEqual(transport.execs.map((call) => call.argv), [['configure-broker', '10.99.0.2']]);
  // The consumer wants mqtt: the broker is called on that entry's port, not its first one, and never 8080.
  assert.deepEqual(transport.http.map((call) => call.url), ['http://10.99.0.2:1883/ping']);
});

test('a connect file uses ${peer.url} only for an app with a web page', async () => {
  const broker = noWebPage('broker', [{ name: 'mqtt', protocol: 'tcp', container: 1883, host: 1883 }],
    { provides: [{ type: 'mqtt', port: 1883 }] });
  const { deps, transport } = noWebPageFixture('broker', broker, [{ exec: { run: ['configure', '${peer.url}'] } }]);
  assert.deepEqual(await runConnectionWiring('demo', 'broker', deps), {
    ran: false, error: 'Could not wire demo → broker', step: 'setup/connect-broker.yaml step 1 (exec)', reason: 'unresolved variable ${peer.url}',
  });
  assert.equal(transport.execs.length, 0);
});

test('a consumer with no web page runs its connect file too (no ${self.url})', async () => {
  const broker = noWebPage('broker', [{ name: 'mqtt', protocol: 'tcp', container: 1883, host: 1883 }],
    { provides: [{ type: 'mqtt', port: 1883 }] });
  const { deps, transport } = noWebPageFixture('broker', broker, [{ exec: { run: ['set-upstream', '${self.host}', '${peer.host}'] } }],
    { port: undefined, health: undefined, ports: [{ name: 'bridge', protocol: 'tcp', container: 1884, host: 1884 }],
      requires: { youeye: '>=0.6.21' }, listing: { description: 'No web page', category: 'utilities', icon: 'box', web_page: false } });
  assert.deepEqual(await runConnectionWiring('demo', 'broker', deps), { ran: true });
  assert.deepEqual(transport.execs.map((call) => call.argv), [['set-upstream', '10.99.0.9', '10.99.0.2']]);
});

test('an app that provides nothing is reached on its first TCP port; with none, only a step that calls it fails', async () => {
  const relay = noWebPage('relay', [
    { name: 'game', protocol: 'udp', container: 27015, host: 27015 },
    { name: 'rcon', protocol: 'tcp', container: 27016, host: 27016 },
  ]);
  const reached = noWebPageFixture('relay', relay, [{ http: { method: 'POST', path: '/rcon', target: 'peer' } }]);
  assert.deepEqual(await runConnectionWiring('demo', 'relay', reached.deps), { ran: true });
  assert.deepEqual(reached.transport.http.map((call) => call.url), ['http://10.99.0.2:27016/rcon']);

  const udpOnly = noWebPage('relay', [{ name: 'game', protocol: 'udp', container: 27015, host: 27015 }]);
  const configured = noWebPageFixture('relay', udpOnly, [{ exec: { run: ['add-server', '${peer.host}'] } }]);
  assert.deepEqual(await runConnectionWiring('demo', 'relay', configured.deps), { ran: true });
  const called = noWebPageFixture('relay', udpOnly, [{ http: { method: 'POST', path: '/rcon', target: 'peer' } }]);
  assert.deepEqual(await runConnectionWiring('demo', 'relay', called.deps), {
    ran: false, error: 'Could not wire demo → relay', step: 'setup/connect-relay.yaml step 1 (http)', reason: 'relay has no port to call',
  });
  assert.equal(called.transport.http.length, 0);
});

test('connectionPort: the web page first, then what the app provides, then its first TCP port', () => {
  const ports = [{ containerPort: 27015, protocol: 'udp' as const }, { containerPort: 27016, protocol: 'both' as const }];
  const provides = [{ type: 'stats', port: 18083, scope: 'user' as const }, { type: 'mqtt', port: 1883, scope: 'user' as const }];
  // An app with a web page is reached there, whatever it provides (as before).
  assert.equal(connectionPort({ port: 9696, provides, ports }, ['mqtt']), 9696);
  assert.equal(connectionPort({ provides, ports }, ['mqtt']), 1883);
  assert.equal(connectionPort({ provides, ports }), 18083);
  assert.equal(connectionPort({ provides: [{ type: 'mqtt', scope: 'user' }], ports }), 27016);
  assert.equal(connectionPort({ ports: [ports[0]] }), undefined);
  assert.equal(connectionPort({}), undefined);
});

// ─── The real converted setup files (Market plan4) ────────

const MARKET = path.join(root, 'tests/fixtures/market-setup');

function marketApp(id: string): AppManifest {
  const dir = path.join(MARKET, id);
  const setups: Record<string, string> = {};
  if (existsSync(path.join(dir, 'setup'))) {
    for (const name of readdirSync(path.join(dir, 'setup'))) setups[`setup/${name}`] = readFileSync(path.join(dir, 'setup', name), 'utf8');
  }
  return loadApp({ manifest: readFileSync(path.join(dir, 'youeye-app.yaml'), 'utf8'), setups });
}

/** A scripted fake of the apps' APIs: just enough for each file's reads. */
const scriptedApps: Responder = (call) => {
  const route = `${call.method} ${call.path.split('?')[0]}`;
  switch (route) {
    case 'POST /login': return { body: { user: { token: 'abs-token' } } };
    case 'POST /api/auth/login': return { body: { accessToken: 'immich-token' } };
    case 'GET /api/system-config': return { body: { oauth: { enabled: false, clientId: 'youeye-app-demo', buttonText: 'x' }, ffmpeg: { crf: 23 } } };
    case 'POST /Users/AuthenticateByName': return { body: { AccessToken: 'jf-token' } };
    case 'GET /Repositories': return { body: [] };
    case 'POST /api/v1/auth/signin': return { body: { accessToken: 'memos-token' } };
    case 'GET /api/v1/identity-providers': return { body: { identityProviders: [
      { name: 'identity-providers/1', type: 'OAUTH2', title: 'YouEye ID' },
      { name: 'identity-providers/2', type: 'OAUTH2', title: 'Other' },
    ] } };
    case 'GET /api/v1/applications': return { body: [{ id: 7, name: 'Sonarr' }, { id: 8, name: 'Radarr' }] };
    case 'GET /api/v3/downloadclient': return { body: [{ id: 3, name: 'qBittorrent' }] };
    default: return { status: call.method === 'POST' ? 201 : 200, body: {} };
  }
};

const SUPPORTED = new Set(['wait', 'http', 'file', 'exec', 'restart', 'sleep']);

test('every real converted setup file runs against a scripted fake app', async () => {
  const peers: Record<string, AppManifest> = { prowlarr: marketApp('prowlarr'), qbittorrent: marketApp('qbittorrent') };
  const files: string[] = [];
  for (const id of readdirSync(MARKET).sort()) {
    const manifest = marketApp(id);
    for (const file of manifest.setups) {
      for (const step of [...file.steps, ...(file.remove ?? [])]) assert.ok(SUPPORTED.has(Object.keys(step)[0]));
      for (const remove of file.remove ? [false, true] : [false]) {
        const transport = fakeTransport(scriptedApps);
        const connected = file.for.startsWith('connect:') ? file.for.slice('connect:'.length) : undefined;
        const peerManifest = connected ? peers[connected] : undefined;
        const ctx: SetupRunContext = {
          appId: id,
          containers: Object.fromEntries(manifest.containers.map((spec) => [spec.name, manifest.containers.length > 1 ? `app-${id}-${spec.name}` : `app-${id}`])),
          variables: {
            ...VARIABLES,
            app: { ...VARIABLES.app!, id, fqdn: `${id}.box.test` },
            secret: Object.fromEntries(manifest.secrets.map((secret) => [secret.name, `${secret.name}-value`])),
            ...(connected ? {
              peer: { id: connected, host: '10.20.0.2', url: 'http://10.20.0.2:9696', api_key: 'peer-key' },
              self: { host: '10.10.0.2', url: 'http://10.10.0.2:8989', api_key: 'self-key' },
            } : {}),
          },
          peer: connected && peerManifest ? { appId: connected, container: 'app-peer', port: peerManifest.containers[0].port! } : undefined,
          remove,
          transport,
        };
        assert.equal(await runSetup(manifest, file.for as SetupPurpose, ctx), true, `${id} ${file.name}`);
        files.push(`${id}/${file.name}${remove ? ' (remove)' : ''}`);

        // Spot checks of what each file did.
        if (id === 'immich' && !remove) {
          const put = transport.http.find((call) => call.method === 'PUT')!;
          const body = JSON.parse(put.body!);
          assert.equal(body.oauth.enabled, true);
          assert.equal(body.oauth.clientId, 'youeye-app-demo');
          assert.deepEqual(body.ffmpeg, { crf: 23 });
          assert.equal(put.headers.Authorization, 'Bearer immich-token');
        }
        if (id === 'immich' && remove) {
          assert.equal(JSON.parse(transport.http.find((call) => call.method === 'PUT')!.body!).oauth.enabled, false);
        }
        if (id === 'memos') {
          // steps: every OAUTH2 provider; remove: only YouEye ID's.
          assert.deepEqual(transport.http.filter((call) => call.method === 'DELETE').map((call) => call.path),
            remove ? ['/api/v1/identity-providers/1'] : ['/api/v1/identity-providers/1', '/api/v1/identity-providers/2']);
        }
        if (id === 'nextcloud' && file.for === 'url-change') {
          assert.deepEqual(transport.execs.at(-1), { container: 'app-nextcloud-valkey', argv: ['valkey-cli', 'FLUSHALL'], timeoutMs: SETUP_LIMITS.execMs });
          assert.ok(transport.execs.some((call) => call.argv.includes('--value=nextcloud.box.test')));
        }
        if (connected === 'prowlarr') {
          const deleted = transport.http.filter((call) => call.method === 'DELETE');
          assert.equal(deleted.length, 1);
          assert.equal(deleted[0].url, `http://10.20.0.2:9696/api/v1/applications/${id === 'sonarr' ? 7 : 8}`);
          assert.ok(transport.http.every((call) => call.host === '10.20.0.2'));
        }
        if (connected === 'qbittorrent') {
          assert.ok(transport.http.every((call) => call.host !== '10.20.0.2'), 'qBittorrent wiring only calls the consumer');
          assert.deepEqual(transport.http.filter((call) => call.method === 'DELETE').map((call) => call.path), ['/api/v3/downloadclient/3']);
        }
      }
    }
  }
  assert.deepEqual(files, [
    'audiobookshelf/setup/sso.yaml', 'audiobookshelf/setup/sso.yaml (remove)',
    'immich/setup/sso.yaml', 'immich/setup/sso.yaml (remove)',
    'jellyfin/setup/sso.yaml', 'jellyfin/setup/sso.yaml (remove)',
    'memos/setup/sso.yaml', 'memos/setup/sso.yaml (remove)',
    'nextcloud/setup/sso.yaml', 'nextcloud/setup/sso.yaml (remove)', 'nextcloud/setup/url-change.yaml',
    'qbittorrent/setup/install.yaml',
    'radarr/setup/connect-prowlarr.yaml', 'radarr/setup/connect-qbittorrent.yaml',
    'sonarr/setup/connect-prowlarr.yaml', 'sonarr/setup/connect-qbittorrent.yaml',
  ]);
});

test('unwiring a connect file without remove: steps does nothing and looks up no addresses', async () => {
  const { deps: withRemove, transport } = wiringFixture(true);
  const deps: WiringDeps = {
    ...withRemove,
    readManifest: async (appId) => {
      const manifest = await withRemove.readManifest(appId);
      return { ...manifest, setups: manifest.setups.map((file) => ({ ...file, remove: undefined })) };
    },
  };
  let lookups = 0;
  const address = transport.address.bind(transport);
  transport.address = async (...args: Parameters<typeof address>) => { lookups++; return address(...args); };
  assert.deepEqual(await runConnectionWiring('demo', 'peer', deps, { remove: true }), { ran: false });
  assert.equal(lookups, 0);
  assert.equal(transport.http.length, 0);
});

// ─── Which setup files an install runs ────────────────────

/** An app like Memos: POST /api/users makes the first account, and is refused once the app has one. */
function firstAccountApp(hasData: boolean): { manifest: Pick<AppManifest, 'setups' | 'containers'>; respond: Responder } {
  let users = hasData ? 1 : 0;
  const files: SetupFile[] = [
    { name: 'setup/install.yaml', for: 'install', steps: [
      { http: { method: 'POST', path: '/api/users', body: { username: 'admin', password: '${secret.admin_password}' } } },
    ] as SetupStep[] },
    { name: 'setup/sso.yaml', for: 'sso', steps: [
      { http: { method: 'POST', path: '/api/auth/signin', body: { username: 'admin', password: '${secret.admin_password}' }, save: { token: 'accessToken' } } },
      { http: { method: 'POST', path: '/api/identity-providers', headers: { Authorization: 'Bearer ${vars.token}' },
        body: { clientId: '${sso.client_id}', clientSecret: '${sso.client_secret}' } } },
    ] as SetupStep[] },
  ];
  return {
    manifest: { setups: files, containers: [container('main', 8080)] },
    respond: (call) => {
      if (call.path === '/api/users') return users++ === 0 ? { status: 200, body: {} } : { status: 403 };
      if (call.path === '/api/auth/signin') return users > 0 ? { body: { accessToken: 'token' } } : { status: 401 };
      return { body: {} };
    },
  };
}

test('a first install runs setup/install.yaml and then setup/sso.yaml, and both must succeed', async () => {
  const { manifest, respond } = firstAccountApp(false);
  const plan = installSetupPlan(manifest, { ssoEnabled: true, dataCameBack: false });
  assert.deepEqual(plan.map(step => [step.file.name, step.run, step.mustSucceed]),
    [['setup/install.yaml', true, true], ['setup/sso.yaml', true, true]]);
  const fake = fakeTransport(respond);
  for (const step of plan) await runSetup(manifest, step.purpose, context(fake, { containers: { main: 'app-demo' } }));
  assert.deepEqual(fake.http.map(call => call.path), ['/api/users', '/api/auth/signin', '/api/identity-providers']);
  // Sign-in off: only the install file.
  assert.deepEqual(installSetupPlan(manifest, { ssoEnabled: false, dataCameBack: false }).map(step => step.purpose), ['install']);
});

test('an install whose data came back does not run setup/install.yaml; sso runs and its failure is not fatal', async () => {
  const { manifest, respond } = firstAccountApp(true);
  // What every restore of such an app did before: the app refuses to make its first account twice.
  await assert.rejects(runSetup(manifest, 'install', context(fakeTransport(respond), { containers: { main: 'app-demo' } })),
    /setup\/install\.yaml step 1 \(http\): POST \/api\/users returned HTTP 403/);

  const plan = installSetupPlan(manifest, { ssoEnabled: true, dataCameBack: true });
  assert.deepEqual(plan.map(step => [step.file.name, step.run, step.mustSucceed]),
    [['setup/install.yaml', false, true], ['setup/sso.yaml', true, false]]);
  const fake = fakeTransport(respond);
  for (const step of plan) {
    if (step.run) await runSetup(manifest, step.purpose, context(fake, { containers: { main: 'app-demo' } }));
  }
  // The new YouEye ID client is written into the restored app; its first account is left alone.
  assert.deepEqual(fake.http.map(call => call.path), ['/api/auth/signin', '/api/identity-providers']);
  assert.match(fake.http[1].body ?? '', /"clientSecret":"cs"/);
  assert.deepEqual(installSetupPlan(manifest, { ssoEnabled: false, dataCameBack: true }).map(step => [step.purpose, step.run]),
    [['install', false]]);
  assert.deepEqual(installSetupPlan({ setups: [] }, { ssoEnabled: true, dataCameBack: true }), []);
});

test('a restore with its own database dump leaves sso.yaml to the restore, after the dump is loaded', () => {
  const { manifest } = firstAccountApp(true);
  const plan = installSetupPlan(manifest, { ssoEnabled: true, dataCameBack: true, ssoAfterDatabase: true });
  assert.deepEqual(plan.map(step => [step.file.name, step.run, step.afterDatabase ?? false]),
    [['setup/install.yaml', false, false], ['setup/sso.yaml', false, true]]);
  // Only data that came back can wait for its database: a first install always runs it.
  assert.deepEqual(installSetupPlan(manifest, { ssoEnabled: true, dataCameBack: false, ssoAfterDatabase: true })
    .map(step => [step.purpose, step.run]), [['install', true], ['sso', true]]);
});

test('the installer follows installSetupPlan: data that came back skips install, and a failing sso is reported', () => {
  const engine = readFileSync(path.join(root, 'src/lib/market/engine.ts'), 'utf8');
  assert.match(engine, /installSetupPlan\(manifest, \{\s*ssoEnabled, dataCameBack: Boolean\(restoreOptions\), ssoAfterDatabase: restoreOptions\?\.ssoSetupAfterDatabase,\s*\}\)/);
  assert.match(engine, /if \(!run\) \{\s*emit\(onEvent, step, totalSteps, 'skipped', afterDatabase\s*\? `\$\{file\.name\} runs after the database is restored`/);
  assert.match(engine, /if \(!mustSucceed\) \{[\s\S]{0,400}'warning'[\s\S]{0,200}continue;/);
  // No setup file runs outside the plan.
  assert.doesNotMatch(engine, /for \(const purpose of \['install', 'sso'\]/);
});

// ─── The GPU setup file ───────────────────────────────────

test('the gpu file reads ${gpu.*}: the app is set for the GPU it uses (or none) and restarted', async () => {
  const { gpuVariables } = await import('../src/lib/market/gpu');
  const steps = [
    { http: { method: 'GET', path: '/System/Configuration/encoding', save: { encoding: '$' } } },
    { http: { method: 'POST', path: '/System/Configuration/encoding', body_from: 'encoding',
      set: { HardwareAccelerationType: '${gpu.vendor}', VaapiDevice: '${gpu.render}', Enabled: '${gpu.on}' } } },
    { restart: 'main' },
  ];
  const respond: Responder = (call) => call.method === 'GET' ? { body: { HardwareAccelerationType: 'none', EncoderAppPath: '/usr/lib/ffmpeg' } } : undefined;
  for (const [vendor, expected] of [['intel', { HardwareAccelerationType: 'intel', VaapiDevice: '/dev/dri/renderD128', Enabled: 'true' }],
    [null, { HardwareAccelerationType: 'none', VaapiDevice: '/dev/dri/renderD128', Enabled: 'false' }]] as const) {
    const { fake, ran } = await run(steps, respond, {
      for: 'gpu', context: { variables: { ...VARIABLES, gpu: gpuVariables(vendor) } },
    });
    assert.equal(ran, true);
    const post = fake.http.find((call) => call.method === 'POST')!;
    assert.deepEqual(JSON.parse(post.body!), { EncoderAppPath: '/usr/lib/ffmpeg', ...expected });
    assert.deepEqual(fake.restarts, ['app-demo-main']);
  }
  // Another purpose does not run it.
  const fake = fakeTransport(respond);
  assert.equal(await runSetup(manifestWith(steps, { for: 'gpu' }), 'sso', context(fake)), false);
});

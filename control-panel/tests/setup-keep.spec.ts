// `keep` steps and an exec step's `save:` in the setup runner (docs/app-manifest.md, "App keys"): a value is kept only
// when its if: holds and the whole run succeeded, a person's run that keeps no key fails, and a value saved to be kept
// is redacted from what a later step printed.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { SetupStep } from '../src/lib/market/app-format/schema';
import {
  commandOutput, runSetup, SetupStepError, type SetupHttpRequest, type SetupKept, type SetupPurpose, type SetupTransport,
} from '../src/lib/market/setup-runner';
import type { ContainerSpec, SetupFile } from '../src/lib/market/types';

const PERSON = { sub: '6f1c2a4e-1b2c-4d5e-8f90-0a1b2c3d4e5f', username: 'ana', email: 'ana@example.test', name: 'Ana' };

interface Fake extends SetupTransport { requests: { path: string; headers: Record<string, string> }[]; commands: string[][] }

function fake(options: {
  respond?: (path: string, headers: Record<string, string>) => { status?: number; body?: unknown };
  stdout?: (argv: string[]) => string;
  exitCode?: number;
} = {}): Fake {
  const transport: Fake = {
    requests: [], commands: [],
    async address() { return '10.10.0.2'; },
    async fetch(url: string, request: SetupHttpRequest) {
      const parsed = new URL(url);
      const path = `${parsed.pathname}${parsed.search}`;
      transport.requests.push({ path, headers: { ...request.headers } });
      const reply = options.respond?.(path, request.headers) ?? {};
      return { status: reply.status ?? 200, body: reply.body === undefined ? '' : typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body) };
    },
    async exec(_container, argv) {
      transport.commands.push(argv);
      return { exitCode: options.exitCode ?? 0, stdout: options.stdout?.(argv) ?? '', stderr: '' };
    },
    async writeFile() {},
    async restart() {},
    async sleep() {},
  };
  return transport;
}

function container(name: string, port?: number): ContainerSpec {
  return { name, type: 'oci', primary: name === 'main', image: 'x', port, environment: {}, volumes: [], network: 'isolated' };
}

async function run(steps: unknown[], transport: Fake, purpose: SetupPurpose = 'api-user') {
  const kept: SetupKept[] = [];
  const file: SetupFile = { name: `setup/${purpose}.yaml`, for: purpose, steps: steps as SetupStep[] };
  await runSetup({ setups: [file], containers: [container('main', 8080)] }, purpose, {
    appId: 'demo',
    containers: { main: 'app-demo-main' },
    variables: { app: { id: 'demo' }, secret: {}, ...(purpose === 'api-user' ? { person: PERSON, vault: {} } : {}) } as never,
    transport,
    onKept: async (values) => { kept.push(values); },
  });
  return kept;
}

async function fails(steps: unknown[], transport: Fake, pattern: RegExp, purpose: SetupPurpose = 'api-user') {
  await assert.rejects(run(steps, transport, purpose), (error: unknown) => {
    assert.match(String(error instanceof Error ? error.message : error), pattern);
    return true;
  });
}

const makeKey = { exec: { run: ['make-key', '${person.sub}'], save: { made: '$' } } };
const ownerOf = { http: { path: '/api/users/me', headers: { Authorization: 'Bearer ${vars.made}' }, save: { owner: 'oauthId' } } };
const keepIfOwner = { keep: { into: 'vault', name: 'key', value: '${vars.made}', if: { equals: ['${vars.owner}', '${person.sub}'] } } };

test('an exec step saves what it printed; a keep step keeps it when the made key belongs to the person', async () => {
  const transport = fake({
    stdout: () => 'Creating token…\nk-0123456789abcdef\n',
    respond: (path, headers) => (path === '/api/users/me' && headers.Authorization === 'Bearer k-0123456789abcdef'
      ? { body: { oauthId: PERSON.sub } } : { status: 401 }),
  });
  const kept = await run([makeKey, ownerOf, keepIfOwner], transport);
  assert.deepEqual(transport.commands, [['make-key', PERSON.sub]]);
  assert.deepEqual(kept, [{ secret: {}, vault: { key: 'k-0123456789abcdef' } }]);
});

test('what a command printed: JSON objects and strings parse, a key of digits stays text, logs before JSON are skipped', () => {
  assert.deepEqual(commandOutput('{"id": 7, "key": "abc"}\n'), { id: 7, key: 'abc' });
  assert.deepEqual(commandOutput('warning: something\n{"key": "abc"}'), { key: 'abc' });
  assert.equal(commandOutput('  "quoted"  '), 'quoted');
  assert.equal(commandOutput('123456789012345678901234567890\n'), '123456789012345678901234567890');
  assert.equal(commandOutput('12e45'), '12e45');
  assert.equal(commandOutput('plain-key\n'), 'plain-key');
  assert.equal(commandOutput('Creating token…\n  k-0123  \n\n'), 'k-0123');
  assert.equal(commandOutput('  \n '), undefined);
});

test('a key whose owner is someone else is not kept, and a person\'s run that keeps no key fails', async () => {
  const transport = fake({ stdout: () => 'k-someone-elses\n', respond: () => ({ body: { oauthId: 'another-person' } }) });
  await fails([makeKey, ownerOf, keepIfOwner], transport, /kept no key for the person/);
});

test('keep values: one line of text, into the vault only in a person\'s run, never kept from a failed run', async () => {
  await fails([{ keep: { into: 'vault', name: 'key', value: '${vars.missing}' } }], fake(), /vars\.missing|missing/);
  await fails([{ exec: { run: ['x'], save: { made: 'key' } } }, { keep: { into: 'vault', name: 'key', value: '${vars.made}' } }],
    fake({ stdout: () => '{"key": "a\\nb"}' }), /line break|not a string/);
  await fails([{ exec: { run: ['x'], save: { made: '$' } } }], fake({ stdout: () => '' }), /printed nothing/);
  await fails([{ keep: { into: 'vault', name: 'key', value: 'literal-key' } }], fake(), /only for a for: api-user file/, 'install');
  // A step after the keep fails: nothing reaches onKept.
  const transport = fake({ respond: () => ({ status: 500 }) });
  const kept: SetupKept[] = [];
  const file: SetupFile = { name: 'setup/api-user.yaml', for: 'api-user', steps: [{ keep: { into: 'vault', name: 'key', value: 'k-literal' } }, { http: { path: '/x' } }] as SetupStep[] };
  await assert.rejects(runSetup({ setups: [file], containers: [container('main', 8080)] }, 'api-user', {
    appId: 'demo', containers: { main: 'app-demo-main' }, transport,
    variables: { app: { id: 'demo' }, secret: {}, person: PERSON, vault: {} } as never,
    onKept: async (values) => { kept.push(values); },
  }), SetupStepError);
  assert.equal(kept.length, 0);
});

test('a value saved to be kept is redacted from what a later failing step printed', async () => {
  const transport = fake({
    stdout: () => 'tok-0123456789\n',
    respond: () => ({ status: 500, body: 'could not check tok-0123456789 for this user' }),
  });
  await assert.rejects(run([{ exec: { run: ['x'], save: { made: '$' } } }, { http: { path: '/check' } },
    { keep: { into: 'vault', name: 'key', value: '${vars.made}' } }], transport), (error: unknown) => {
    assert.ok(error instanceof SetupStepError);
    assert.doesNotMatch(`${error.message}\n${error.output ?? ''}`, /tok-0123456789/);
    return true;
  });
});

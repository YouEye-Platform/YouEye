import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import * as identityName from '../src/lib/identity/name';
import * as siteName from '../src/lib/ui/site-name';
import * as domainName from '../src/lib/domain-name';

// YouEye ID's name after setup: Title Studio saves it through the reconfigure path, the one way to change it.

const root = process.env.CONTROL_PANEL_ROOT || join(import.meta.dirname, '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');

/** One source file with its imports replaced (an unexpected import throws). */
function load(path: string, dependencies: Record<string, unknown>) {
  const output = ts.transpileModule(read(path), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: path,
  }).outputText;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a module's exports, loaded without its types
  const exports: Record<string, any> = {};
  new Function('require', 'exports', 'console', output)((name: string) => {
    if (!(name in dependencies)) throw new Error(`Unexpected test dependency: ${name}`);
    return dependencies[name];
  }, exports, { error() {}, log() {} });
  return exports;
}

/** The reconfigure route; `applied` lists the requests reconfigure() was given. */
function reconfigureRoute() {
  const applied: Record<string, unknown>[] = [];
  const route = load('src/app/api/setup/reconfigure/route.ts', {
    '@/lib/market/update-admission': { withUserOperationLockWait: (run: () => unknown) => run() },
    '@/lib/auth': { getSession: async () => ({ isAdmin: true }), verifyCSRFToken: async () => true },
    '@/lib/auth/setup-names': { isReservedSetupDomain: () => false, RESERVED_SETUP_DOMAIN_ERROR: 'reserved' },
    '@/lib/reconfigure': { reconfigure: async (request: Record<string, unknown>) => { applied.push(request); return { newUrl: 'https://example.test' }; } },
    '@/lib/ui/site-name': siteName,
    '@/lib/identity/name': identityName,
    '@/lib/domain-name': domainName,
  });
  const post = (body: unknown) => route.POST({ headers: new Headers({ 'X-CSRF-Token': 'csrf' }), json: async () => body }) as Promise<Response>;
  return { post, applied };
}

test('the name YouEye ID shows: its own, else "<server name> ID"', () => {
  const { effectiveIdentityName } = identityName;
  assert.equal(effectiveIdentityName('  Family ID ', 'Cabin'), 'Family ID');
  assert.equal(effectiveIdentityName('', 'Cabin'), 'Cabin ID');
  assert.equal(effectiveIdentityName('   ', 'Cabin'), 'Cabin ID');
  assert.equal(effectiveIdentityName(undefined, 'Cabin'), 'Cabin ID');
  assert.equal(effectiveIdentityName(42, ''), 'YouEye ID');
});

test('a name is 1 to 67 characters after trimming (the longest server name and " ID"), counted in code points', () => {
  const { identityNameProblem } = identityName;
  for (const name of ['x', ' Test ID ', 'x'.repeat(67), '😀'.repeat(67), ` ${'x'.repeat(67)} `]) {
    assert.equal(identityNameProblem(name), null, `${[...name].length}`);
  }
  for (const name of ['', '   ', '\t\n', 'x'.repeat(68), '😀'.repeat(68)]) {
    assert.equal(identityNameProblem(name), "YouEye ID's name must be 1 to 67 characters", JSON.stringify(name).slice(0, 12));
  }
});

test('the identity block goes back whole with the new name', () => {
  const { identityWithName } = identityName;
  assert.deepEqual(identityWithName({ provider: 'youeye-id', name: 'Old ID', extra: 1 }, ' Test ID '),
    { provider: 'youeye-id', name: 'Test ID', extra: 1 });
  assert.deepEqual(identityWithName(undefined, 'Test ID'), { provider: 'youeye-id', name: 'Test ID' });
  assert.deepEqual(identityWithName(['x'], 'Test ID'), { provider: 'youeye-id', name: 'Test ID' });
});

test('reconfigure: a name is saved trimmed; an empty or too long one is refused with 400 before anything runs', async () => {
  const route = reconfigureRoute();
  for (const body of [{ identity_name: '' }, { identity_name: '   ' }, { identity_name: 'x'.repeat(68) },
    { identity_name: '', domain: 'example.test' }]) {
    const response = await route.post(body);
    assert.equal(response.status, 400, JSON.stringify(body).slice(0, 40));
    assert.deepEqual(await response.json(), { error: "YouEye ID's name must be 1 to 67 characters" });
  }
  assert.deepEqual(route.applied, [], 'nothing applied');
  const response = await route.post({ identity_name: '  Test ID ' });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /"complete":true/);
  assert.deepEqual(route.applied.map(request => request.identity_name), ['Test ID']);
});

test('reconfigure writes the identity block, and YouEye ID reads the saved name', async () => {
  const reconfigure = read('src/lib/reconfigure/index.ts');
  assert.match(reconfigure, /if \(req\.identity_name\?\.trim\(\)\) patchData\.identity = identityWithName\(currentConfig\.identity, req\.identity_name\);/);
  assert.ok(reconfigure.indexOf('patchData.identity = identityWithName') < reconfigure.indexOf('await settingsService.setRaw(patchData)'));

  // A youeye.yaml as reconfigure leaves it: YouEye ID's sign-in pages take the name from it.
  const { identityWithName } = identityName;
  const yaml: Record<string, unknown> = { site_name: 'Cabin', identity: { provider: 'youeye-id', name: 'Cabin ID' } };
  yaml.identity = identityWithName(yaml.identity, ' Test ID ');
  const provider = load('src/lib/identity/provider.ts', {
    crypto: { randomBytes: () => Buffer.alloc(0) },
    './config': { getIdentityConfig: async () => ({ externalUrl: 'https://id.example.test', internalUrl: 'http://x', issuer: 'i' }) },
    './name': identityName,
    './store': {}, './standalone': { identityStandalone: () => false }, './clients': {}, '@/lib/caddy/client': {}, '@/lib/console-access': {},
    '@/lib/settings': { settingsService: { getRaw: async () => yaml } },
  });
  assert.equal((await provider.getIdentityProviderConfig()).name, 'Test ID');
});

test('one way to change the name: the old settings endpoint is gone, Title Studio uses reconfigure', () => {
  assert.equal(existsSync(join(root, 'src/app/api/settings/identity-provider/route.ts')), false);
  const studio = read('src/components/settings-shell/title-studio-client.tsx');
  assert.match(studio, /fetch\("\/api\/setup\/reconfigure", \{[\s\S]*?body: JSON\.stringify\(\{ identity_name: next \}\)/);
  assert.match(studio, /const suggestedIdentityName = `\$\{savedServerName\} ID`;/);
  assert.match(studio, /identityName !== suggestedIdentityName && \(/);
});

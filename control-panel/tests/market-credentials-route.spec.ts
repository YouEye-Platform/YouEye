import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { passwordReachesConnections, signInPrompt } from '../src/lib/market/app-format/sign-in';

// The credentials route returns apps' generated admin passwords: only administrators may read them.
const hermes = { label: 'Dashboard', username: 'admin', passwordSecret: 'admin_password', id: 'signin',
  choose: { username: 'name', password: true, change: 'restart', minLength: 8 } };
const fixed = { label: 'Owner', username: 'owner', passwordSecret: 'owner_password', id: 'owner',
  choose: { password: true, change: 'none', minLength: 8 } };
const apps: Record<string, Record<string, unknown>> = {
  demo: { credentials: [{ label: 'Admin', username: 'admin', passwordSecret: 'admin_password' }] },
  arr: { credentials: [{ label: 'Admin', username: 'admin', passwordSecret: 'admin_password' }],
    gateBypass: [{ paths: ['/api/*'], methods: ['GET'], why: 'key' }] },
  hermes: { credentials: [hermes, fixed] },
  late: { credentials: [hermes], lateSecrets: ['admin_password'] },
  missing: { credentials: [hermes] },
  // Only the user name may be chosen: Change needs no password file.
  nameonly: { credentials: [{ ...hermes, choose: { username: 'name', change: 'restart', minLength: 8 } }] },
  // The password is the app's API key: a change sets its connections up again.
  keyed: { credentials: [{ ...hermes, choose: { password: true, change: 'restart', minLength: 8 } }] },
};
// The installed manifests: only `keyed` hands its password to connected apps.
const manifests: Record<string, Record<string, unknown>> = { keyed: { apiKey: { secret: 'admin_password' }, setups: [] } };

function fixture(administrator: boolean) {
  const source = readFileSync(path.join(process.env.CONTROL_PANEL_ROOT || process.cwd(),
    'src/app/api/market/credentials/route.ts'), 'utf8');
  const exports: { GET?: (request: { nextUrl: URL }) => Promise<Response> } = {};
  const reads: string[] = [];
  const mocks: Record<string, unknown> = {
    'next/server': { NextResponse: { json: Response.json } },
    '@/lib/auth/rbac': { requireAdmin: async () => administrator
      ? { session: { isAdmin: true } } : { error: Response.json({ error: 'Denied' }, { status: 403 }) } },
    '@/lib/market/metadata': { readInstallMetadata: async (appId: string) => apps[appId] ?? null },
    '@/lib/market/public-access': { youeyeSignInOn: (record: { gateBypass?: unknown[]; youeyeSignIn?: boolean } | null) =>
      Boolean(record?.gateBypass?.length) && record?.youeyeSignIn !== false },
    '@/lib/infrastructure/secrets': {
      isAppSecretName: (name: string) => /^[a-z0-9_]+$/.test(name),
      readAppSecret: async (appId: string, name: string) => { reads.push(`${appId}/${name}`); return appId === 'missing' || appId === 'nameonly' ? null : 'generated-fixture'; },
    },
    '@/lib/market/app-format/sign-in': { passwordReachesConnections, signInPrompt },
    '@/lib/market/frozen-manifest': { readInstalledAppManifest: async (appId: string) => {
      reads.push(`manifest:${appId}`);
      return manifests[appId] ?? { setups: [] };
    } },
    // The chosen user name is kept in the app's sign-in store; only an entry whose user name may be chosen reads it.
    '@/lib/market/app-sign-in': { signInUsername: async (_appId: string, entry: { id?: string; username: string; choose?: { username?: string } }) =>
      entry.id && entry.choose?.username ? 'maria' : entry.username },
  };
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText, { exports, Response, URL, require(name: string) {
    if (name in mocks) return mocks[name];
    throw new Error(`unexpected import ${name}`);
  } });
  return { GET: exports.GET!, reads };
}

const request = (query: string) => ({ nextUrl: new URL(`http://cp.test/api/market/credentials${query}`) });

test('a standard user cannot read app credentials, and no secret is read', async () => {
  const { GET, reads } = fixture(false);
  assert.equal((await GET(request('?app=demo'))).status, 403);
  assert.deepEqual(reads, []);
});

test('an administrator gets the credential list for ?app=', async () => {
  const { GET } = fixture(true);
  const response = await GET(request('?app=demo'));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    credentials: [{ label: 'Admin', username: 'admin', password: 'generated-fixture' }],
  });
  assert.equal((await GET(request(''))).status, 400);
  assert.equal((await GET(request('?app=nothing'))).status, 404);
});

test('an app that signs in with YouEye only shows no login of its own, and its password is not read', async () => {
  const { GET, reads } = fixture(true);
  const response = await GET(request('?app=arr'));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { credentials: [] });
  assert.deepEqual(reads, []);
});

test('a sign-in the owner may choose: the user name chosen, what may be chosen, and Change only for an entry the app renders again', async () => {
  const { GET } = fixture(true);
  const body = await (await GET(request('?app=hermes'))).json();
  assert.deepEqual(body.credentials, [
    { label: 'Dashboard', username: 'maria', password: 'generated-fixture', id: 'signin', choose: hermes.choose, canChange: true },
    { label: 'Owner', username: 'owner', password: 'generated-fixture', id: 'owner', choose: fixed.choose, canChange: false },
  ]);
  // Never set up on this box (an update generated the password late), or the password cannot be read: no Change.
  const late = (await (await GET(request('?app=late'))).json()).credentials[0];
  assert.equal(late.notSetUp, true);
  assert.equal(late.canChange, false);
  assert.equal(late.password, '');
  assert.equal((await (await GET(request('?app=missing'))).json()).credentials[0].canChange, false);
  assert.equal((await (await GET(request('?app=nameonly'))).json()).credentials[0].canChange, true);
  // The Change form says before Save that connected apps are set up again: only for a password that reaches them.
  assert.equal((await (await GET(request('?app=keyed'))).json()).credentials[0].rewires, true);
  assert.equal(body.credentials[0].rewires, undefined);
});

test('the installed manifest is read only for an app with a sign-in that can be changed', async () => {
  const { GET, reads } = fixture(true);
  await GET(request('?app=demo'));
  await GET(request('?app=hermes'));
  assert.deepEqual(reads.filter((read) => read.startsWith('manifest:')), ['manifest:hermes']);
});

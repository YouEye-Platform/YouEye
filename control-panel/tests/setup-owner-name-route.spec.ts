import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

// The route and the setup session check as they are, over a stand-in session and identity store.
const root = path.join(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
function load(file: string, dependencies: Record<string, unknown>): Record<string, any> {
  const output = ts.transpileModule(readFileSync(path.join(root, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }, fileName: file,
  }).outputText;
  const exports = {};
  new Function('require', 'exports', output)((name: string) => {
    if (name in dependencies) return dependencies[name];
    if (name === 'next/server') return require(name);
    throw new Error(`Unexpected dependency ${name}`);
  }, exports);
  return exports;
}

type Session = { isAdmin: boolean; authMethod: string; setupOwnerId?: string; setupSessionId?: string } | null;
const ownerSession: Session = { isAdmin: true, authMethod: 'setup', setupOwnerId: 'owner', setupSessionId: 'session' };

function route(state: { session: Session; owner?: string; readFails?: boolean }) {
  const asked: string[] = [];
  const store = {
    setupOwnerIsCurrent: async (id: string) => id === (state.owner ?? 'owner'),
    getUserById: async (id: string) => {
      asked.push(id);
      if (state.readFails) throw new Error('fixture: no answer');
      return { id, username: 'sam', first_name: 'Sam', last_name: 'Rivera' };
    },
  };
  const session = load('src/lib/setup/session.ts', {
    '@/lib/auth': { getSession: async () => state.session, verifyCSRFToken: async () => false, clearSessionCookies: async () => {} },
    '@/lib/identity/store': store,
  });
  const { GET } = load('src/app/api/setup/owner-name/route.ts', {
    '@/lib/setup/session': session, '@/lib/identity/store': store,
    '@/lib/identity/unavailable': { identityUnavailableResponse: () => null },
  });
  return { asked, get: async () => { const answer = await GET(new Request('http://192.0.2.5/api/setup/owner-name')); return { status: answer.status, body: await answer.json(), cache: answer.headers.get('cache-control') }; } };
}

test('the claimed owner\'s setup session reads its own last name, and nothing else', async () => {
  const box = route({ session: ownerSession });
  assert.deepEqual(await box.get(), { status: 200, body: { lastName: 'Rivera' }, cache: 'no-store' });
  assert.deepEqual(box.asked, ['owner']);
});

test('nobody else reads it: 403 and no lookup', async () => {
  for (const [who, session, owner] of [
    ['no session', null, undefined],
    ['a signed-in admin', { isAdmin: true, authMethod: 'oidc' }, undefined],
    ['a signed-in admin with an owner id', { isAdmin: true, authMethod: 'oidc', setupOwnerId: 'owner', setupSessionId: 'session' }, undefined],
    ['a setup session from before a reset', ownerSession, 'someone-else'],
  ] as Array<[string, Session, string | undefined]>) {
    const box = route({ session, owner });
    const answer = await box.get();
    assert.equal(answer.status, 403, who);
    assert.ok(!JSON.stringify(answer.body).includes('Rivera'), who);
    assert.deepEqual(box.asked, [], who);
  }
});

test('an identity store that does not answer is an error, never an empty name', async (t) => {
  t.mock.method(console, 'error', () => {});
  assert.equal((await route({ session: ownerSession, readFails: true }).get()).status, 500);
});

test('what is told before a sign-in never holds the owner\'s name', () => {
  const claim = readFileSync(path.join(root, 'src/app/api/appliance/claim/route.ts'), 'utf8');
  const get = claim.slice(claim.indexOf('export async function GET'), claim.indexOf('export async function POST'));
  assert.ok(get.length > 0);
  assert.doesNotMatch(get, /last_?name|first_?name/i);
});

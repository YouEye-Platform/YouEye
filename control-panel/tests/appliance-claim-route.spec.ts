// Run: node --import tsx --test tests/appliance-claim-route.spec.ts
// The claim route on a box whose setup is not finished: anyone on the home network can read it, so it never says who
// the admin is; a new claim writes that setup is unfinished, which the box's own screen reads.
import assert from 'node:assert/strict';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { NextRequest, NextResponse } from 'next/server';
import ts from 'typescript';
import { validateIdentityPassword } from '../src/lib/identity/password-policy';
import { validateIdentityUsername } from '../src/lib/identity/username-policy';

const source = (file: string) => readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
const code = ts.transpileModule(source('app/api/appliance/claim/route.ts'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText;
const BOX = 'http://192.0.2.10';
const OWNER = { id: 'owner-id', username: 'ada', password: 'correct horse battery' };

function box(options: { claimed: boolean; spineFails?: boolean }) {
  const effects = { patches: [] as unknown[], sessions: [] as string[], logged: [] as string[] };
  let claimed = options.claimed;
  const modules: Record<string, unknown> = {
    crypto: { randomBytes, timingSafeEqual },
    'next/server': { NextRequest, NextResponse },
    '@/lib/auth': {
      createSetupSession: async ({ username }: { username: string }) => { effects.sessions.push(username); return 'session'; },
      generateCSRFToken: () => 'csrf', setSessionCookies: async () => undefined,
    },
    '@/lib/auth/client-address': { requestClientAddress: async () => '192.0.2.20' },
    '@/lib/identity/sign-in-limit': {
      beginSignInAttempt: () => ({ allowed: true, remaining: 4 }), signInNotCounted: () => undefined,
      signInRetryAfterSeconds: () => 0, signInSucceeded: () => undefined,
    },
    '@/lib/auth/mode': { isLocalSetupHost: () => true, secureCookieFor: () => false },
    '@/lib/identity/store': {
      // Even a store that knew the name would not make the route say it by accident: the type has no such field.
      getApplianceClaimStatus: async () => ({ claimed, setupCompleted: false, operationActive: false }),
      claimApplianceOwner: async (input: { username: string }) => { claimed = true; return { id: OWNER.id, username: input.username }; },
      reconcileApplianceSetupComplete: async () => undefined,
      verifyApplianceOwner: async (name: string, password: string) => name === OWNER.username && password === OWNER.password ? OWNER : null,
    },
    '@/lib/identity/password-policy': { validateIdentityPassword },
    '@/lib/identity/username-policy': { validateIdentityUsername },
    '@/lib/settings': { settingsService: { getRaw: async () => ({ setup_completed: false }) } },
    '@/lib/pointer/app-providers': { requestAppProviderReconcile: () => undefined },
    '@/lib/spine/client': { spineClient: { patchConfig: async (patch: unknown) => {
      if (options.spineFails) throw new Error('spine is away');
      effects.patches.push(patch);
    } } },
  };
  const api: { GET?: (request: NextRequest) => Promise<Response>; POST?: (request: NextRequest) => Promise<Response> } = {};
  runInNewContext(code, {
    exports: api, Buffer, Error,
    console: { error: (...words: unknown[]) => effects.logged.push(words.join(' ')) },
    require: (id: string) => modules[id] ?? assert.fail(`Unexpected dependency: ${id}`),
  });
  const get = () => api.GET!(new NextRequest(`${BOX}/api/appliance/claim`, { headers: { host: '192.0.2.10' } }));
  const post = (body: unknown) => api.POST!(new NextRequest(`${BOX}/api/appliance/claim`, {
    method: 'POST', body: JSON.stringify(body),
    headers: { host: '192.0.2.10', origin: BOX, 'x-csrf-token': 'token', cookie: 'ye-claim-csrf=token' },
  }));
  return { get, post, effects };
}

const ACCOUNT = {
  action: 'claim', username: OWNER.username, password: OWNER.password, repeatPassword: OWNER.password,
  firstName: 'Ada', email: 'ada@example.test',
};

test('a claimed box whose setup is unfinished says that it has an admin, never who', async () => {
  const answer = await (await box({ claimed: true }).get()).json();
  assert.deepEqual(Object.keys(answer).sort(), ['claimed', 'csrfToken', 'operationActive', 'setupCompleted']);
  assert.equal(answer.claimed, true);
  const store = source('lib/identity/store.ts');
  const query = store.slice(store.indexOf('async function getApplianceClaimStatusHere'), store.indexOf('export async function claimApplianceOwner'));
  assert.doesNotMatch(query, /username|identity_users/, 'the name is not even read');
  assert.doesNotMatch(source('components/auth/appliance-claim.tsx'), /ownerUsername|defaultValue/, 'the field starts empty');
});

test('the admin goes on with setup there with the right name and password, and only so', async () => {
  const { post, effects } = box({ claimed: true });
  const resumed = await post({ action: 'resume', username: OWNER.username, password: OWNER.password });
  assert.equal(resumed.status, 200);
  assert.equal((await resumed.json()).next, '/setup');
  const refused = await post({ action: 'resume', username: 'someone', password: OWNER.password });
  assert.equal(refused.status, 401);
  assert.doesNotMatch(await refused.text(), /ada/);
  assert.deepEqual(effects.sessions, [OWNER.username]);
  assert.deepEqual(effects.patches, [], 'only a new claim writes the value');
});

test('a new claim writes that setup is unfinished; a write that fails is logged and stops nothing', async () => {
  const claimed = box({ claimed: false });
  assert.equal((await claimed.post(ACCOUNT)).status, 200);
  assert.equal(JSON.stringify(claimed.effects.patches), JSON.stringify([{ setup_completed: false }]));
  const failing = box({ claimed: false, spineFails: true });
  assert.equal((await failing.post(ACCOUNT)).status, 200);
  assert.deepEqual(failing.effects.sessions, [OWNER.username]);
  assert.match(failing.effects.logged.join('\n'), /spine is away/);
  // A second claim changes nothing.
  assert.equal((await claimed.post(ACCOUNT)).status, 409);
  assert.equal(claimed.effects.patches.length, 1);
});

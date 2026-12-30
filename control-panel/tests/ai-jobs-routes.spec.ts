// Run: node --import tsx --test tests/ai-jobs-routes.spec.ts
// The two routes the screens read an app's AI jobs from: a person's model groups, and an app's own AI settings with the
// action that gives it more jobs. The real routes against fakes.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import * as modelJobs from '../src/lib/pointer/model-jobs';
import * as refusals from '../src/lib/market/managed-ai-refusal';

const nodeRequire = createRequire(import.meta.url);
class NextResponse extends Response { static json(body: unknown, init?: ResponseInit) { return Response.json(body, init); } }

function load(file: string, mocks: Record<string, unknown>) {
  const exports: Record<string, (...args: any[]) => Promise<Response>> = {};
  const all: Record<string, unknown> = {
    'next/server': { NextResponse },
    '@/lib/auth/rbac': { requireAdmin: async () => ({ session: { username: 'anna' } }) },
    '@/lib/auth/session': { verifyCSRFToken: async (token: string) => token === 'good' },
    '@/lib/identity/store': { getUserByUsername: async () => ({ id: 'u1', name: 'Anna', username: 'anna', is_admin: true }) },
    '@/lib/identity/unavailable': { identityUnavailableResponse: () => null },
    '@/lib/http/lifecycle-busy': { lifecycleBusyResponse: () => null },
    '@/lib/market/update-admission': { withUserOperationLockWait: (work: () => unknown) => work() },
    '@/lib/market/install-tracker': { logOperationFailure() {} },
    '@/lib/market/managed-ai-refusal': refusals,
    '@/lib/pointer/model-jobs': modelJobs,
    zod: nodeRequire('zod'),
    ...mocks,
  };
  runInNewContext(ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, {
    exports, Response, Promise, Error,
    require(name: string) { if (name in all) return all[name]; throw new Error(`Unexpected module ${name}`); },
  });
  return exports;
}

const image = { model: 'gpt-image-2', name: 'GPT Image 2', provider: 'OpenAI' };
const group = (jobs?: unknown) => ({ id: 'g1', name: 'Everyday', isDefault: true, enabledModelCount: 2, unavailableRouteCount: 0, status: 'available', ...(jobs === undefined ? {} : { jobs }) });

test('the groups carry their jobs and the kinds YouEye AI serves; an older one, or one that does not say, gives null', async () => {
  const answer = async (jobs: unknown, kinds: () => Promise<unknown>) => (await load('src/app/api/market/ai/groups/route.ts', {
    '@/lib/pointer/managed-apps': { listPointerActorGroups: async () => [group(jobs)], readPointerModelKinds: kinds },
  }).GET()).json();
  const now = await answer([{ kind: 'hologram', models: [image] }, { kind: 'image', models: [image] }], async () => ['chat', 'image']);
  assert.deepEqual(now, { groups: [group([{ kind: 'image', models: [image] }])], modelKinds: ['chat', 'image'], defaultGroupId: 'g1' });
  const older = await answer(undefined, async () => null);
  assert.deepEqual([older.groups[0].jobs, older.modelKinds], [null, null]);
  // The kinds could not be read: the groups still come.
  assert.equal((await answer([], async () => { throw new Error('down'); })).modelKinds, null);
});

function appRoute(give: (...args: unknown[]) => Promise<unknown>) {
  const other = async () => { throw new Error('not asked for'); };
  const route = load('src/app/api/market/app/[appId]/ai/route.ts', { '@/lib/market/managed-ai': {
    giveManagedAIJobs: give, enableManagedAI: other, disableManagedAI: other, changeManagedAIGroup: other, takeOverManagedAI: other,
    getManagedAIStatus: other, installedAppSupportsManagedAI: async () => true } });
  return (body: unknown, token = 'good') => route.PUT({ headers: new Headers({ 'X-CSRF-Token': token }), json: async () => body },
    { params: Promise.resolve({ appId: 'studio' }) });
}

test('giving an app jobs: as the person who asks, with the embedding model they were shown', async () => {
  const given: unknown[][] = [];
  const put = appRoute(async (...args) => { given.push(args); return { state: 'active' }; });
  const answer = await put({ action: 'use_jobs', jobs: ['image', 'embedding'], embeddingModel: 'nomic' });
  assert.deepEqual([answer.status, await answer.json()], [200, { connection: { state: 'active' } }]);
  assert.deepEqual(JSON.parse(JSON.stringify(given)), [['studio', { id: 'u1', name: 'Anna', isAdmin: true }, ['image', 'embedding'], 'nomic']]);
  // Refused before anything is asked of the app.
  for (const body of [{ action: 'use_jobs', jobs: [] }, { action: 'use_jobs', jobs: ['hologram'] }, { action: 'use_jobs' }, { action: 'use_jobs', jobs: ['image'], groupId: 'g2' }]) {
    assert.equal((await put(body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await put({ action: 'use_jobs', jobs: ['image'] }, 'bad')).status, 403);
  assert.equal(given.length, 1);
});

test('a refusal keeps its words, and its code when it has one', async () => {
  const plain = await appRoute(async () => { throw new Error('The model group has no model for this any more'); })({ action: 'use_jobs', jobs: ['image'] });
  assert.deepEqual([plain.status, await plain.json()], [409, { error: 'The model group has no model for this any more' }]);
  const coded = await appRoute(async () => { throw new refusals.ManagedAIRefusalError('ai-no-model', 'connect'); })({ action: 'use_jobs', jobs: ['image'] });
  assert.equal((await coded.json()).code, 'ai-no-model');
});

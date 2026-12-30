/**
 * What an app was given from YouEye AI goes with it: an install over kept data, a restored backup and a new address
 * for the box. Run from the sources: the install's own AI check (engine.ts `preflightManagedAISelection`), and the
 * address change as rename-render.spec.ts runs it.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import * as aiJobs from '../src/lib/market/ai-jobs';
import { ManagedAIRefusalError } from '../src/lib/market/managed-ai-refusal';
import { groupHasChatModel } from '../src/lib/pointer/model-jobs';
import { group, OWNER, studio } from './fixtures/managed-ai-world';
import { box, type Case } from './fixtures/rename-box';

const source = (file: string) => readFileSync(path.join(process.env.CONTROL_PANEL_ROOT || path.join(import.meta.dirname, '..'), 'src/lib', file), 'utf8');

/** The engine's check over these groups; the settings it leaves the install with. */
async function preflight(groups: object[], options: object, aiSettings: object = { enabled: true, ownerUserId: OWNER.id }) {
  const engine = source('market/engine.ts');
  const from = engine.indexOf('function usesManagedAI(');
  const code = engine.slice(from, engine.indexOf('/**', engine.indexOf('async function preflightManagedAISelection(')));
  assert.ok(from > 0 && code.length > 500);
  const deps = {
    getUserById: async (id: string) => ({ id, username: 'owner', is_admin: true }), listPointerActorGroups: async () => groups,
    randomUUID: () => 'new', groupHasChatModel, ManagedAIRefusalError, ...aiJobs,
  };
  const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const run = new Function(...Object.keys(deps), `${js}\nreturn preflightManagedAISelection;`)(...Object.values(deps));
  const config: { aiModels?: unknown; aiSettings: object } = { aiSettings };
  await run(studio(), config, options);
  return config.aiModels;
}

const everything = { chat: ['gpt'], image: ['flux'], embedding: ['bge'] };

test('an install gets what the group has; over kept data the embedding model stays the one its search was built with', async () => {
  const groups = [group('home', everything)];
  assert.deepEqual(await preflight(groups, {}), { image: 'default', embedding: 'bge' });
  assert.deepEqual(await preflight(groups, { keptAIModels: { image: 'default', embedding: 'e5' } }), { image: 'default', embedding: 'e5' });
  // The group has no image model now: nothing to give, whatever the kept data's app had.
  assert.deepEqual(await preflight([group('home', { chat: ['gpt'] })], { keptAIModels: { image: 'default', embedding: 'e5' } }), { embedding: 'e5' });
});

test('installed over kept data with AI off, only the embedding model is remembered, for the day AI is turned on', async () => {
  assert.deepEqual(await preflight([], { keptAIModels: { image: 'default', embedding: 'e5' } }, { enabled: false }), { embedding: 'e5' });
  assert.deepEqual(await preflight([], {}, { enabled: false }), {});
});

test('a restored backup has what the app had: no new job, none taken away, and no chat model asked for', async () => {
  const restoring = (keptAIModels: unknown, kinds: Record<string, string[]>) => preflight([group('home', kinds)], { restoring: true, keptAIModels });
  assert.deepEqual(await restoring({ embedding: 'e5' }, everything), { embedding: 'e5' });
  assert.deepEqual(await restoring({ image: 'default' }, { chat: ['gpt'] }), { image: 'default' });
  assert.deepEqual(await restoring({ image: 'default' }, { image: ['flux'] }), { image: 'default' });
  // A backup from an older YouEye, or a damaged record.
  assert.deepEqual(await restoring(undefined, everything), {});
  assert.deepEqual(await restoring({ image: 7, other: 'x' }, everything), {});
  await assert.rejects(preflight([group('home', { image: ['flux'] })], {}), { name: 'ManagedAIRefusalError', code: 'ai-no-model' });
});

test('both hand the engine the record they read, and the engine writes what it decided into the new one', () => {
  assert.match(source('admission/retained-data.ts'), /keptAIModels: metadata\.aiModels,/);
  assert.match(source('backup/app-restore.ts'), /keptAIModels: backedUpInstallMeta\?\.aiModels,/);
  assert.match(source('market/engine.ts'), /\{ restoring: restoringBackup, keptAIModels: restoreOptions\?\.keptAIModels \}/);
  assert.equal(source('market/engine.ts').match(/\.\.\.aiModelsField\(config\.aiModels\),/g)?.length, 2, 'the unfinished record and the finished one');
});

test('a new address leaves an app every AI value it had, in its settings and its files', async () => {
  const c: Case = { oldDomain: 'first.test', newDomain: 'next.test', oldSite: 'Home', newSite: 'Family', password: 'pw', username: 'owner',
    sso: 'none', native: false, subdomain: 'demo', aiModels: { image: 'default', embedding: 'e5' },
    ai: { AI_KEY: '${ai.api_key}', AI_IMAGES: '${ai.image_model}', AI_SEARCH: '${ai.embedding_model}', AI_SPEECH: '${ai.tts_model}' },
    file: ['search_model: "${ai.embedding_model}"', 'speech_model: "${ai.tts_model}"'] };
  const b = box(c);
  await b.install();
  const values = () => {
    const { AI_KEY, AI_IMAGES, AI_SEARCH, AI_SPEECH } = b.state().env.main;
    return [AI_KEY, AI_IMAGES, AI_SEARCH, AI_SPEECH ?? ''];
  };
  assert.deepEqual(values(), ['ptr_key', 'default', 'e5', '']);
  await b.rename(c.oldDomain, c.newDomain, c.newSite);
  assert.equal(b.meta.domain, c.newDomain);
  assert.deepEqual(values(), ['ptr_key', 'default', 'e5', '']);
  assert.match(b.state().file, /^search_model: "e5"$/m);
  assert.match(b.state().file, /^speech_model: ""$/m);
});

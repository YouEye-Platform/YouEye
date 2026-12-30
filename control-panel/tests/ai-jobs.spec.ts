// Which YouEye AI jobs an app can use, what a model group gives it, and what an older YouEye AI's answer means.
// Run: node --import tsx --test tests/ai-jobs.spec.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  aiModelValues, aiModelsField, aiModelsFromGroup, appAIJobs, appAIJobStatus, containerAITemplates, isAIJobVariable, leftoverAINames, readAIModels,
} from '../src/lib/market/ai-jobs';
import { groupHasChatModel, readAIJobs, readAIModelKinds } from '../src/lib/pointer/model-jobs';
import { group, jobs, oci, studio } from './fixtures/managed-ai-world';

const app = studio() as any;

test('a group\'s jobs are read in the screens\' order; unknown kinds and unusable names are left out', () => {
  const read = readAIJobs([{ kind: 'embedding', models: [{ model: 'bge', name: 'BGE', provider: 'LocalAI' }] }, { kind: 'smell', models: [{ model: 'x' }] },
    { kind: 'image', models: [{ model: 'bad\nname' }, null, { model: 7 }, { model: 'flux' }] }, { kind: 'video', models: [] }, null, { kind: 'chat' }]);
  assert.deepEqual(read, [{ kind: 'image', models: [{ model: 'flux', name: 'flux', provider: '' }] },
    { kind: 'embedding', models: [{ model: 'bge', name: 'BGE', provider: 'LocalAI' }] }]);
  assert.deepEqual(readAIJobs([]), []);
  for (const older of [undefined, null, 'x', {}]) assert.equal(readAIJobs(older), null);
});

test('the kinds YouEye AI serves come from its capabilities; an older one does not say', () => {
  assert.deepEqual(readAIModelKinds({ protocols: { modelKinds: ['tts', 'chat', 'smell'] } }), ['chat', 'tts']);
  for (const older of [null, {}, { protocols: {} }, { protocols: { modelKinds: '1' } }]) assert.equal(readAIModelKinds(older), null);
});

test('a group chats by its jobs; with an older YouEye AI by its count of models', () => {
  assert.equal(groupHasChatModel(group('g', { chat: ['gpt'] })), true);
  assert.equal(groupHasChatModel(group('g', { image: ['flux'] })), false);
  // Its chat model's server is stopped: YouEye AI doesn't list it, and says that something can't answer.
  assert.equal(groupHasChatModel(group('g', { image: ['flux'] }, { unavailableRouteCount: 1 })), true);
  assert.equal(groupHasChatModel(group('g')), true);
  assert.equal(groupHasChatModel(group('g', undefined, { enabledModelCount: 0 })), false);
  assert.equal(groupHasChatModel(group('g', { chat: ['gpt'] }, { status: 'empty' })), false);
  assert.equal(groupHasChatModel(undefined), false);
});

test('an app can use the jobs its environment, a sidecar, a file or a command names; chat always counts', () => {
  assert.deepEqual(appAIJobs(app), ['chat', 'image', 'embedding']);
  assert.deepEqual(appAIJobs({ ...app, env_mapping: { A: '${ai.api_key}' } }), ['chat']);
  assert.deepEqual(appAIJobs({ ...app, env_mapping: {}, containers: [oci('main', true), oci('voice', false, { S: 'x/${ ai.stt_model }' })],
    configFiles: [{ container: 'main', path: '/data/a', permission: '', directoryPermission: '', template: 'voice = "${ai.tts_voice}"' }] } as any),
  ['chat', 'speech', 'tts']);
  assert.deepEqual(appAIJobs({ ...app, containers: [{ ...oci('main', true), command: 'run --rank ${ai.rerank_model} ${ai.decision_model} ${ai.video_model}' }] } as any),
    ['chat', 'image', 'video', 'embedding', 'rerank', 'decision']);
  assert.deepEqual(appAIJobs({ ...app, capabilities: {} }), []);
});

test('an app gets the jobs its group has a model for, as "default"; an embedding model by its own name, and that one stays', () => {
  const all = group('g', { chat: ['gpt'], image: ['flux'], embedding: ['bge', 'e5'], video: ['sora'] });
  assert.deepEqual(aiModelsFromGroup(app, all), { image: 'default', embedding: 'bge' });
  assert.deepEqual(aiModelsFromGroup(app, all, { embedding: 'e5-old' }), { image: 'default', embedding: 'e5-old' });
  assert.deepEqual(aiModelsFromGroup(app, group('g', { chat: ['gpt'] }), { image: 'default', embedding: 'bge' }), { embedding: 'bge' });
  assert.deepEqual(aiModelsFromGroup(app, group('g')), {}, 'an older YouEye AI: chat only');
  assert.deepEqual(aiModelsField({}), {});
  assert.deepEqual(aiModelsField(undefined), {});
});

test('the values: "default" or the embedding model for what was given, else empty; a record from anywhere is read safely', () => {
  const none = { image_model: '', video_model: '', stt_model: '', tts_model: '', tts_voice: '', embedding_model: '', rerank_model: '', decision_model: '' };
  assert.deepEqual(aiModelValues(undefined), none);
  assert.deepEqual(aiModelValues({ tts: 'default', embedding: 'bge', chat: 'x', smell: 'y', image: 'a\nb' }),
    { ...none, tts_model: 'default', tts_voice: 'default', embedding_model: 'bge' });
  for (const odd of [null, [], 'x', 3]) assert.deepEqual(readAIModels(odd), {});
  assert.ok(isAIJobVariable('ai.tts_voice'));
  for (const never of ['ai.api_key', 'ai.default_model', 'ai.utility_model', 'ai.openai_base_url', 'sso.image_model']) assert.ok(!isAIJobVariable(never), never);
});

test('each container\'s own AI lines: main\'s from the app\'s environment, a sidecar\'s from its own', () => {
  const two = { ...app, containers: [oci('main', true), oci('worker', false, { WORKER_KEY: '${ai.api_key}', IMAGES: 'none', MODE: 'x' }), oci('nginx')] };
  assert.deepEqual(Object.keys(containerAITemplates(two, 'main')), ['KEY', 'IMAGES', 'SEARCH']);
  assert.deepEqual(containerAITemplates(two, 'worker'), { WORKER_KEY: '${ai.api_key}' });
  assert.deepEqual(containerAITemplates(two, 'nginx'), {});
  assert.deepEqual(leftoverAINames(two, 'nginx'), ['KEY', 'IMAGES', 'SEARCH']);
  assert.deepEqual(leftoverAINames(two, 'worker'), ['KEY', 'SEARCH'], 'a name it sets itself is its own');
  assert.deepEqual(leftoverAINames(two, 'main'), []);
});

test('how each job stands: on, off, new, lost, another search model, or not known', () => {
  const kinds = ['chat', 'image', 'embedding'] as const;
  const states = (given: unknown, kindsOf?: Record<string, string[]>) =>
    Object.fromEntries(appAIJobStatus(kinds, given, kindsOf ? readAIJobs(jobs(kindsOf)) : null).map((job) => [job.kind, job.state]));
  assert.deepEqual(states({ image: 'default', embedding: 'e5' }, { chat: ['gpt'], image: ['flux'], embedding: ['bge', 'e5'] }), { chat: 'on', image: 'on', embedding: 'on' });
  assert.deepEqual(states({}, { chat: ['gpt'] }), { chat: 'on', image: 'off', embedding: 'off' });
  assert.deepEqual(states({}, { chat: ['gpt'], image: ['flux'], embedding: ['bge'] }), { chat: 'on', image: 'new', embedding: 'new' });
  assert.deepEqual(states({ image: 'default', embedding: 'e5' }, { embedding: ['bge'] }), { chat: 'lost', image: 'lost', embedding: 'replaced' });
  assert.deepEqual(states({ image: 'default', embedding: 'e5' }), { chat: 'on', image: 'unknown', embedding: 'on' }, 'an older YouEye AI');
  const replaced = appAIJobStatus(['embedding'], { embedding: 'e5' }, readAIJobs(jobs({ embedding: ['bge'] })))[0];
  assert.deepEqual([replaced.model?.name, replaced.other?.model], ['e5', 'bge']);
  assert.equal(appAIJobStatus(['embedding'], { embedding: 'e5' }, [])[0].other, undefined);
});

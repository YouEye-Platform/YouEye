import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aiSettingsOn, assertAIValues, updateConfigurationContext, updateEnvironment, resolveUpdateTemplate } from '../src/lib/market/update-configuration';
import { aiModelValues, withAIModels } from '../src/lib/market/ai-jobs';
import type { AppManifest } from '../src/lib/market/types';

const old = {
  containers: [{ name: 'main', primary: true, environment: { DATABASE_URL: '${database.url}' } }],
  env_mapping: { OIDC_SECRET: '${sso.client_secret}', TOKEN: '${youeye.app_token}' },
} as unknown as AppManifest;

test('changed config resolves installed credentials without minting or replacing them', () => {
  const context = updateConfigurationContext(old, { main: {
    DATABASE_URL: 'postgresql://app:fixture-secret@db/app',
    OIDC_SECRET: 'installed-oidc', TOKEN: 'installed-token',
  } }, { database: { url: '' }, sso: { client_secret: '' } } as never);
  assert.equal(resolveUpdateTemplate('db=${database.url}', context), 'db=postgresql://app:fixture-secret@db/app');
  assert.equal(resolveUpdateTemplate('sso=${sso.client_secret}', context), 'sso=installed-oidc');
  const next = updateEnvironment({ TOKEN: '${youeye.app_token}', SETTING: 'old', REMOVED: 'gone' },
    { TOKEN: '${youeye.app_token}', SETTING: 'new' },
    { TOKEN: 'installed-token', SETTING: 'old', REMOVED: 'gone', PLATFORM_CA: '/ca.pem' }, context);
  assert.deepEqual(next, { TOKEN: 'installed-token', SETTING: 'new', PLATFORM_CA: '/ca.pem' });
});

test('an unchanged credential the install never set stays unset; inconsistent or empty new ones fail safely', () => {
  // AI Settings off at install: the ai.* keys were never written. An update keeps them off and mints nothing.
  assert.deepEqual(updateEnvironment({ TOKEN: '${youeye.app_token}', OPENAI_API_KEY: '${ai.api_key}' },
    { TOKEN: '${youeye.app_token}', OPENAI_API_KEY: '${ai.api_key}', PLAIN: 'x' }, { TOKEN: 't' }, {}), { TOKEN: 't', PLAIN: 'x' });
  assert.throws(() => resolveUpdateTemplate('${database.password}', { database: { password: '' } } as never), /unavailable/);
  assert.throws(() => updateConfigurationContext({ ...old,
    containers: [{ name: 'a', environment: { OIDC_SECRET: '${sso.client_secret}' } },
      { name: 'b', environment: { OIDC_SECRET: '${sso.client_secret}' } }],
  } as AppManifest, { a: { OIDC_SECRET: 'a' }, b: { OIDC_SECRET: 'b' } }, {}), /inconsistent/);
});

test('unchanged optional empty mappings remain empty and input context stays unmodified', () => {
  const context = { sso: { client_secret: '' } };
  const hydrated = updateConfigurationContext(old, { main: { OIDC_SECRET: 'existing' } }, context as never);
  assert.equal(context.sso.client_secret, '');
  assert.equal(hydrated.sso?.client_secret, 'existing');
  assert.deepEqual(updateEnvironment({ OPTIONAL: '${sso.client_secret}' },
    { OPTIONAL: '${sso.client_secret}' }, { OPTIONAL: '' }, context as never), { OPTIONAL: '' });
});

test('declaration cannot traverse object prototypes', () => {
  const manifest = { ...old, env_mapping: { UNSAFE: '${database.__proto__.x}' } };
  assert.throws(() => updateConfigurationContext(manifest, { main: { UNSAFE: 'bad' } }, {}), /Invalid/);
  assert.equal(({} as Record<string, string>).x, undefined);
});

test('a release that adds a variable from ${ai.*} updates an app with AI Settings off, and still refuses one with them on', () => {
  // Open WebUI 0.13.5 → 0.14.0: TASK_MODEL_EXTERNAL became SYSTEM_MODEL_EXTERNAL. Installed with AI Settings off,
  // no ai.* key was ever written (Incus drops empty ones), and an update's canonical context has every ai.* empty.
  const aiOff = { ai: { openai_base_url: '', anthropic_base_url: '', google_base_url: '', api_key: '', default_model: '', utility_model: '' } };
  const webui = {
    containers: [{ name: 'main', primary: true, environment: {} }],
    env_mapping: { OPENAI_API_KEY: '${ai.api_key}', DEFAULT_MODELS: '${ai.default_model}', TASK_MODEL_EXTERNAL: '${ai.utility_model}' },
  } as unknown as AppManifest;
  const target = { OPENAI_API_KEY: '${ai.api_key}', DEFAULT_MODELS: '${ai.default_model}', SYSTEM_MODEL_EXTERNAL: '${ai.utility_model}' };
  const off = updateConfigurationContext(webui, { main: { WEBUI_URL: 'https://chat' } }, aiOff as never);
  assert.deepEqual(updateEnvironment(webui.env_mapping, target, { WEBUI_URL: 'https://chat' }, off),
    { WEBUI_URL: 'https://chat', SYSTEM_MODEL_EXTERNAL: '' });
  // A release that adds `ai:` itself: off too, the owner turns AI Settings on later.
  assert.deepEqual(updateEnvironment({}, { OPENAI_API_KEY: '${ai.api_key}' }, {}, structuredClone(aiOff) as never), { OPENAI_API_KEY: '' });
  // With AI Settings on the installed values carry over, and the new variable takes the old one's value.
  const installed = { OPENAI_API_KEY: 'pointer-key', DEFAULT_MODELS: 'default', TASK_MODEL_EXTERNAL: 'utility' };
  const on = updateConfigurationContext(webui, { main: installed }, aiOff as never);
  assert.deepEqual(updateEnvironment(webui.env_mapping, target, installed, on),
    { OPENAI_API_KEY: 'pointer-key', DEFAULT_MODELS: 'default', SYSTEM_MODEL_EXTERNAL: 'utility' });
  // On, but a value the new release needs was never installed: still refused, never minted.
  const partial = updateConfigurationContext(webui, { main: { OPENAI_API_KEY: 'pointer-key' } }, aiOff as never);
  assert.throws(() => updateEnvironment(webui.env_mapping, target, { OPENAI_API_KEY: 'pointer-key' }, partial), /unavailable/);
  // On with only a composite mapping (nothing taken back into the context): a new variable is still refused.
  const composite = { ...webui, env_mapping: { AUTH: 'Bearer ${ai.api_key}' } } as unknown as AppManifest;
  const compositeOn = updateConfigurationContext(composite, { main: { AUTH: 'Bearer pointer-key' } }, structuredClone(aiOff) as never);
  assert.throws(() => updateEnvironment(composite.env_mapping, { AUTH: 'Bearer ${ai.api_key}', OPENAI_API_KEY: '${ai.api_key}' },
    { AUTH: 'Bearer pointer-key' }, structuredClone(compositeOn)), /unavailable/);
  const compositeOff = updateConfigurationContext(composite, { main: {} }, structuredClone(aiOff) as never);
  assert.deepEqual(updateEnvironment(composite.env_mapping, { AUTH: 'Bearer ${ai.api_key}', OPENAI_API_KEY: '${ai.api_key}' },
    {}, compositeOff), { OPENAI_API_KEY: '' });
  // Other protected values are never empty by design: an empty one is still refused with AI Settings off.
  assert.throws(() => resolveUpdateTemplate('${sso.client_secret} ${ai.api_key}', { ...aiOff, sso: { client_secret: '' } } as never), /unavailable/);
  assert.equal(resolveUpdateTemplate('key=${ ai.api_key }', aiOff as never), 'key=');
});

// YouEye AI's jobs (images, search by meaning …): the values come from the install record, and one may be empty.
const aiValues = (given: Record<string, string> = {}, connected = true) => withAIModels({ ai: { openai_base_url: 'http://gw:3003/v1', anthropic_base_url: '',
  google_base_url: '', api_key: '', default_model: '', utility_model: '', ...aiModelValues(undefined) } } as never,
{ aiModels: given, ...(connected ? { aiConnection: {} } : {}) } as never);
const chatApp = { containers: [{ name: 'main', primary: true, environment: {} }],
  env_mapping: { KEY: '${ai.api_key}', MODEL: '${ai.default_model}' } } as unknown as AppManifest;
const chatOn = { KEY: 'ptr_key', MODEL: 'default' };
const jobVariables = Object.keys(aiModelValues(undefined));

test('a release that adds a YouEye AI job updates an app with AI on: what it was given, else empty', () => {
  for (const name of jobVariables) {
    const target = { ...chatApp.env_mapping, NEW: `\${ai.${name}}` };
    const none = updateConfigurationContext(chatApp, { main: chatOn }, aiValues());
    assert.deepEqual(updateEnvironment(chatApp.env_mapping, target, chatOn, none), { ...chatOn, NEW: '' }, name);
  }
  const given = updateConfigurationContext(chatApp, { main: chatOn }, aiValues({ image: 'default', embedding: 'bge' }));
  assert.deepEqual(updateEnvironment(chatApp.env_mapping, { ...chatApp.env_mapping, IMAGES: '${ai.image_model}', SEARCH: 'ollama/${ai.embedding_model}' }, chatOn, given),
    { ...chatOn, IMAGES: 'default', SEARCH: 'ollama/bge' });
});

test('with AI off every job is empty, also for an app that was given some', () => {
  const off = updateConfigurationContext(chatApp, { main: {} }, aiValues({ image: 'default' }, false));
  assert.deepEqual(updateEnvironment(chatApp.env_mapping, { ...chatApp.env_mapping, IMAGES: '${ai.image_model}' }, {}, off), { IMAGES: '' });
});

test('a release that renames the line of the search model keeps the model', () => {
  const from = { ...chatApp.env_mapping, SEARCH: '${ai.embedding_model}' };
  const installed = { ...chatOn, SEARCH: 'bge' };
  const context = updateConfigurationContext({ ...chatApp, env_mapping: from }, { main: installed }, aiValues({ embedding: 'bge' }));
  assert.deepEqual(updateEnvironment(from, { ...chatApp.env_mapping, RAG_MODEL: '${ai.embedding_model}' }, installed, context), { ...chatOn, RAG_MODEL: 'bge' });
  // A connection's value in the container is never taken for the record's.
  const other = updateConfigurationContext({ ...chatApp, env_mapping: from }, { main: { ...installed, SEARCH: 'other' } }, aiValues({ embedding: 'bge' }));
  assert.equal(resolveUpdateTemplate('${ai.embedding_model}', other), 'bge');
});

test('the address, the key and the chat names are never empty while AI is on', () => {
  const context = updateConfigurationContext({ ...chatApp, env_mapping: { MODEL: '${ai.default_model}' } }, { main: { MODEL: 'default' } }, aiValues());
  for (const name of ['api_key', 'utility_model', 'anthropic_base_url']) assert.throws(() => resolveUpdateTemplate(`\${ai.${name}}`, context), /unavailable/);
});

// Collabora Office for Web gives YouEye AI on one line with its own options, so the line is never empty.
const LINE = '--o:ssl.enable=false --o:ssl.termination=true --o:ai.enabled=true --o:ai.allow_user_settings=false '
  + '--o:ai.api_url=${ai.anthropic_base_url} --o:ai.api_key=${ai.api_key} --o:ai.model=${ai.default_model}';
const line = (url: string, key: string, model: string) => LINE.replace('${ai.anthropic_base_url}', url)
  .replace('${ai.api_key}', key).replace('${ai.default_model}', model);
const office = (extra_params: string) => ({ containers: [{ name: 'main', primary: true, environment: {} }],
  env_mapping: { server_name: '${app.fqdn}', extra_params } }) as unknown as AppManifest;
const AI_OFF = { openai_base_url: '', anthropic_base_url: '', google_base_url: '', api_key: '', default_model: '', utility_model: '' };
const AI_ON = { ...AI_OFF, anthropic_base_url: 'http://10.0.0.1:3003', api_key: 'stored-key', default_model: 'default', utility_model: 'utility' };
const connected = { aiConnection: { state: 'active' } } as never;

test('an AI value beside fixed text: a changed line updates with AI Settings off, and with the stored key when on', () => {
  const old = office(LINE), target = office(`${LINE} --o:net.proto=IPv4`);
  const update = (installed: string, ai: typeof AI_OFF, on: boolean | undefined) => {
    const env = { server_name: 'office.box.test', extra_params: installed };
    const ctx = updateConfigurationContext(old, { main: env }, { app: { fqdn: 'office.box.test' }, ai } as never, undefined, on);
    assertAIValues(old, target, ctx);
    return updateEnvironment(old.env_mapping, target.env_mapping, env, ctx).extra_params;
  };
  const off = line('', '', ''), on = line('http://10.0.0.1:3003', 'stored-key', 'default');
  assert.equal(update(off, AI_OFF, aiSettingsOn({})), `${off} --o:net.proto=IPv4`);
  assert.equal(update(on, AI_ON, aiSettingsOn(connected)), `${on} --o:net.proto=IPv4`);
  // Turned off later: the app keeps its connection, key and values.
  assert.equal(update(on, AI_ON, aiSettingsOn({ aiConnection: { state: 'disabled' } } as never)), `${on} --o:net.proto=IPv4`);
  // On, and the stored key cannot be read: refused, before anything is written.
  assert.throws(() => update(on, AI_OFF, true), /unavailable/);
  assert.throws(() => update(off, AI_OFF, true), /unavailable/);
  // A connection was being made: the line itself tells.
  assert.equal(aiSettingsOn({ aiConnectionPending: { externalInstallationId: 'x', ownerUserId: 'y' } }), undefined);
  assert.equal(update(off, AI_OFF, undefined), `${off} --o:net.proto=IPv4`);
  assert.throws(() => update(on, AI_OFF, undefined), /unavailable/);
});

test('only what stands in the AI places tells that AI Settings are on, never another part that changed', () => {
  const template = '--host=${app.fqdn} --key=${ai.api_key} --site=${platform.site_name} (x+)';
  const reads = (installed: string) => {
    const ctx = updateConfigurationContext(office(template), { main: { extra_params: installed } }, { ai: AI_OFF } as never);
    try { return resolveUpdateTemplate('${ai.api_key}', ctx) === '' ? 'off' : 'value'; } catch { return 'on'; }
  };
  assert.equal(reads('--host=old.test --key= --site=Our home (x+)'), 'off');
  assert.equal(reads('--host=old.test --key=k --site=Our home (x+)'), 'on');
  assert.equal(reads(''), 'off');
});

test('an update that needs no AI value goes on without the stored key; one with a new file or command that does is refused', () => {
  const old = office(LINE), env = { extra_params: line('http://10.0.0.1:3003', 'k', 'default') };
  const ctx = updateConfigurationContext(old, { main: env }, { ai: AI_OFF } as never, undefined, true);
  assert.doesNotThrow(() => assertAIValues(old, office(LINE), ctx));
  assert.throws(() => assertAIValues(old, { ...office(LINE), configFiles: [{ template: 'key: ${ai.api_key}' }] } as never, ctx), /unavailable/);
  const command = office(LINE);
  command.containers[0].command = 'serve --key ${ai.api_key}' as never;
  assert.throws(() => assertAIValues(old, command, ctx), /unavailable/);
  // Open WebUI: its key stands alone in the environment, so it is known without the store.
  const webui = office('${ai.api_key}');
  const known = updateConfigurationContext(webui, { main: { extra_params: 'k' } }, { ai: AI_OFF } as never, undefined, true);
  assert.doesNotThrow(() => assertAIValues(webui, office('Bearer ${ai.api_key}'), known));
});

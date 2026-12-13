import { test } from 'node:test';
import assert from 'node:assert/strict';
import { updateConfigurationContext, updateEnvironment, resolveUpdateTemplate } from '../src/lib/market/update-configuration';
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

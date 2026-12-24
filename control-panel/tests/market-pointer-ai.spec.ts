import { englishInterfaceSource } from "./helpers/localized-source.mjs";
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { loadApp } from '../src/lib/market/app-format/compile';

const root = process.env.CONTROL_PANEL_ROOT || path.join(import.meta.dirname, '..');
const read = (filename: string) => englishInterfaceSource(readFileSync(path.join(root, filename), 'utf8'));

test('Market AI provisioning is actor-routed, one-time delivered, and rollback-safe', () => {
  const engine = read('src/lib/market/engine.ts');
  const pointer = read('src/lib/pointer/managed-apps.ts');
  const tracker = read('src/lib/market/install-tracker.ts');
  assert.match(pointer, /routingOwner: 'actor'/);
  assert.match(engine, /writeAppSecret\(manifest\.metadata\.id, 'pointer_api_key'/);
  assert.match(engine, /protectedReadBack !== delivery\.credential/);
  assert.match(engine, /acknowledgePointerCredential/);
  assert.match(engine, /readPointerManagedApp\(externalInstallationId, actor\)/);
  assert.match(engine, /archivePointerManagedApp\(ctx\.aiExternalInstallationId\)/);
  assert.match(engine, /deleteAllAppSecrets\(ctx\.appId\)/);
  assert.match(engine, /removeSystemProxyDevices/);
  assert.doesNotMatch(engine, /credential:\s*delivery\.credential/);
  assert.match(pointer, /setExpirationTime|createPointerLifecycleAssertion/);
  assert.match(tracker, /sanitise|sensitivity/i);
});

test('AI app networks expose inference only and reject direct Pointer access', () => {
  const network = read('src/lib/incus/app-network.ts');
  assert.match(network, /containerName: 'youeye-pointer',[\s\S]*port: 4002,[\s\S]*listenPort: 3003/);
  assert.doesNotMatch(
    network.slice(network.indexOf('// Inference only.'), network.indexOf('return services;', network.indexOf('// Inference only.'))),
    /4001/,
  );
  assert.match(network, /block direct Pointer access/i);
  assert.match(network, /needsAI/);
  const acl = network.slice(network.indexOf('export function appEgressRuleList'), network.indexOf('export async function prepareAppEgressAcl'));
  assert.doesNotMatch(acl, /action: 'allow'[^\n]*destination_port: '4002'/);
  assert.match(acl, /action: 'reject'[^\n]*block direct Pointer access/);
});

test('app AI controls require an administrator, CSRF, explicit takeover, and identity cleanup', () => {
  const route = read('src/app/api/market/app/[appId]/ai/route.ts');
  const settings = read('src/components/settings-shell/apps-client.tsx');
  const provider = read('src/lib/identity/provider.ts');
  const identityStore = read('src/lib/identity/store.ts');
  const identityTokens = read('src/lib/identity/tokens.ts');
  assert.match(route, /requireAdmin/);
  assert.match(route, /verifyCSRFToken/);
  assert.match(route, /installedAppSupportsManagedAI/);
  assert.match(route, /supported: true[\s\S]*status: 503/);
  assert.match(route, /z\.discriminatedUnion\('action'/);
  assert.match(settings, /Take over AI connection/);
  assert.match(settings, /fetchCSRFToken/);
  assert.match(settings, /const said = typeof ai\?\.body\?\.supported === "boolean";[^]*if \(said && read\.counts\(\)\) setAISupported\(ai\.body\.supported\);/);
  assert.match(provider, /setPointerManagedActorState\(current\.id, 'disabled'\)/);
  assert.match(provider, /await deleteIdentityUser\(id, async current =>[\s\S]*setPointerManagedActorState\(current\.id, 'disabled'\)/);
  const deletion = identityStore.slice(identityStore.indexOf('export async function deleteIdentityUser('),
    identityStore.indexOf('async function deleteIdentityUserUnderLifecycle('));
  assert.match(deletion, /return withIdentityLifecycle/);
  assert.match(deletion, /await assertIdentityDisposition\(id, 'delete'\)/);
  assert.match(deletion, /await beforeDelete\(current\)/);
  assert.match(provider, /input\.is_active === true[\s\S]*setPointerManagedActorState\(id, 'active'\)/);
  assert.match(identityStore, /is_active boolean NOT NULL DEFAULT true/);
  // Inactive users are refused (after the same scrypt as a wrong password).
  assert.match(identityStore, /!verifyPassword\(password, user\.password_hash\) \|\| !user\.is_active/);
  assert.match(identityTokens, /return user\?\.is_active \? user : null/);
});

test('OpenWebUI declares the exact Pointer, OIDC, persistence, and pinned-image contract', (t) => {
  const manifestPath = path.join(process.env.MARKET_ROOT || path.resolve(root, '../../YE-AppMarket'), 'apps/open-webui/youeye-app.yaml');
  if (!existsSync(manifestPath)) {
    t.skip('YE-AppMarket repo not checked out beside YouEye (set MARKET_ROOT)');
    return;
  }
  const manifest = loadApp({ manifest: readFileSync(manifestPath, 'utf8') });
  assert.equal(manifest.metadata.id, 'open-webui');
  assert.equal(manifest.capabilities?.ai_api, true);
  assert.equal(manifest.sso?.callback_path, '/oauth/oidc/callback');
  assert.match(manifest.containers[0].image, /^ghcr\.io\/open-webui\/open-webui@sha256:[0-9a-f]{64}$/);
  assert.equal(manifest.env_mapping.OPENAI_API_BASE_URL, '${ai.openai_base_url}');
  assert.equal(manifest.env_mapping.OPENAI_API_KEY, '${ai.api_key}');
  assert.equal(manifest.env_mapping.DEFAULT_MODELS, '${ai.default_model}');
  // Published catalogs use the default model; catalogs that opt into the
  // separate utility model use the same supported Pointer credential contract.
  // Open WebUI 0.14 calls it the system model; older catalogs map the task model it was before.
  const systemModel = manifest.env_mapping.SYSTEM_MODEL_EXTERNAL ?? manifest.env_mapping.TASK_MODEL_EXTERNAL;
  assert.ok(['${ai.default_model}', '${ai.utility_model}'].includes(systemModel), `the system model is ${systemModel}`);
  assert.equal(manifest.env_mapping.OPENID_PROVIDER_URL, '${sso.discovery_url}');
  assert.equal(manifest.env_mapping.ENABLE_OLLAMA_API, 'false');
});

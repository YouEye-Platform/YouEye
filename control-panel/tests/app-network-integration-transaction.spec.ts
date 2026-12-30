import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

test('explicit integration lifecycle is locked, sensitivity-safe, and read-back verified', async () => {
  const [manager, environment, store, caddy, network] = await Promise.all([
    readFile(path.join(process.cwd(), 'src/lib/bridges/manager.ts'), 'utf8'),
    readFile(path.join(process.cwd(), 'src/lib/bridges/environment.ts'), 'utf8'),
    readFile(path.join(process.cwd(), 'src/lib/bridges/store.ts'), 'utf8'),
    readFile(path.join(process.cwd(), 'src/lib/caddy/client.ts'), 'utf8'),
    readFile(path.join(process.cwd(), 'src/lib/incus/app-network.ts'), 'utf8'),
  ]);

  assert.match(manager, /withBridgeAdmission\(bridgeId, 'bridge-activate', \{ bridge: null, restarted: \[\] as string\[\] \},\s*\(\) => activateBridgeLocked\(bridgeId\)\)/);
  assert.match(manager, /withBridgeAppLocks\(bridge\.from, bridge\.to, \(\) => withBridgeLifecycleLock/);
  // Every activation runs the connect file; deactivation and deletion run its remove: steps first.
  assert.match(manager, /export async function activateBridge[\s\S]*?runConnectionWiring\(bridge\.from, bridge\.to\)/);
  // ...under the connection's admission, so a busy lock never leaves it unwired but recorded active.
  assert.match(manager, /export async function deactivateBridge\(bridgeId: string\)[^{]*\{[\s\S]*?withBridgeAdmission[^\n]*'bridge-deactivate'[^\n]*async \(\) => \{\s*await unwireBridge\(bridgeId\);/);
  // An uninstall has already run the remove: steps (unwireAppConnections, before the app stops): `unwired` skips them.
  assert.match(manager, /export async function deleteBridge\(bridgeId: string, options: \{ unwired\?: boolean \} = \{\}\)[^{]*\{\s*return afterDeferredWiring\(bridgeId, \(\) => withBridgeAdmission\(bridgeId, 'bridge-delete', false, async \(\) => \{\s*if \(!options\.unwired\) await unwireBridge\(bridgeId\);/);
  assert.match(manager, /export async function unwireAppConnections[\s\S]*?withBridgeAdmission\(bridge\.id, 'bridge-unwire'/);
  // Each waits for the connection's deferred wiring first, so that wiring never lands after them.
  for (const name of ['deactivateBridge', 'deleteBridge', 'unwireAppConnections']) {
    assert.match(manager, new RegExp(`export async function ${name}\\([\\s\\S]*?afterDeferredWiring\\(`));
  }
  assert.match(manager, /runConnectionWiring\(bridge\.from, bridge\.to, undefined, \{ remove: true, leaving \}\)/);
  assert.match(manager, /withAppLifecycle\(appIds\[index\]/);
  assert.match(manager, /const readToken = \(\) => readConnectionAppToken\(fromContainer, oci\)/);
  assert.match(manager, /await prepareConnectionEnvironment\(fromContainer, oci, bridge\.envMappings\);\s*if \(environment\) \{\s*await environment\.apply\(\);/);
  // Both runtime kinds send values through the Incus API and check what was actually stored.
  assert.match(environment, /file: await incusDownloadFile\(container, envPath\(container\)\)/);
  assert.match(environment, /await incusUploadFile\(container, envPath\(container\), file,.*\);\s*if \(file\.equals\(await incusDownloadFile\(container, envPath\(container\)\)\)\) return;/);
  assert.match(environment, /incusRequest\('PATCH', instancePath\(container\), \{ config: changes \}\)/);
  assert.match(environment, /await waitForIncusOperation\(response, 30, 'Connection environment write'\);\s*const current = await readEnvironment\(container, true\);/);
  assert.match(environment, /Object\.entries\(changes\)\.every\(\(\[key, value\]\) => \(current\.config\[key\] \?\? ''\) === value\)/);
  assert.match(manager, /rollbackErrors\.push\('environment'\)/);
  assert.doesNotMatch(manager + environment, /YOUEYE_ENV_PAYLOAD|awk -F=/);
  assert.match(store, /withAppNetworkOperationLock\('bridge-store'/);
  assert.match(store, /Bridge store is corrupt or insecure/);
  assert.match(caddy, /Scoped app grant did not read back after creation/);
  assert.match(caddy, /Scoped app grant remains after removal/);
  assert.match(network, /return egress\.map\(\(rule\) => \(\{ state: 'enabled', \.\.\.rule \}\)\)/);
  assert.match(network, /\/1\.0\/networks'[\s\S]*NETWORK_INVENTORY_CONCURRENCY/);
  assert.doesNotMatch(network, /\/1\.0\/networks\?recursion=1/);
  assert.match(network, /Read Incus network \$\{url\}/);
  assert.match(network, /YOUEYE_TEST_NETWORK_SNAPSHOT_TTL_MS/);
  assert.match(network, /export function clearAppNetworkTestSnapshot/);
  assert.match(network, /testNetworkSnapshotRequest = fetchIncusNetworks\(\)/);
  assert.match(network, /Read app bridge .* before activation/);
  assert.match(network, /const state = await readIpamState\(\{ config, allowInitialize: false \}\)/);
  assert.match(network, /waitForIncusOperation\(\w+, 300, `Create app bridge /);
  assert.match(network, /waitForIncusOperation\(\w+, 180, `Create app ACL /);
  assert.match(network, /Integration ACL .* still exists after revocation/);
});

test('waiting connections are activated only after the install commits its network lease, never inside rollback scope', async () => {
  const engine = await readFile(path.join(process.cwd(), 'src/lib/market/engine.ts'), 'utf8');
  const active = engine.indexOf('await markAppNetworkActive(appId);');
  const rollback = engine.lastIndexOf('await rollbackInstall(rollbackCtx, onEvent, totalSteps);');
  const activation = engine.indexOf('await activatePendingBridges(');
  const call = engine.lastIndexOf('await activateWaitingConnections();');
  assert.ok(active > 0 && activation > 0 && call > rollback && rollback > active);
  // The activation itself is guarded: a failure is logged and does not fail the install.
  assert.match(engine, /async function activateWaitingConnections\(\)[\s\S]*?try \{[\s\S]*?activatePendingBridges[\s\S]*?\} catch \(error\) \{\s*logOperationFailure/);
});

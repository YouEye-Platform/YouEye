import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = process.env.CONTROL_PANEL_ROOT || path.resolve(import.meta.dirname, '..');
const reconciler = fs.readFileSync(path.join(root, 'src/lib/market/reconciler.ts'), 'utf8');
const caddy = fs.readFileSync(path.join(root, 'src/lib/caddy/client.ts'), 'utf8');
const uninstaller = fs.readFileSync(path.join(root, 'src/lib/market/uninstaller.ts'), 'utf8');

test('reconcile recreates and verifies missing Caddy routes', () => {
  assert.match(reconciler, /repair: \(\) => recreateRoutes\(meta\)/);
  assert.match(reconciler, /Caddy route did not persist after reconcile/);
  assert.match(reconciler, /await addRoute\(/);
});

test('app routes are removed by exact hostname or recorded upstream, never by an app-id prefix', () => {
  assert.doesNotMatch(caddy, /removeAppRoutes|addAppRoutes/);
  for (const source of [reconciler, uninstaller]) {
    assert.doesNotMatch(source, /startsWith\(`app-/);
    assert.doesNotMatch(source, /removeAppRoutes/);
  }
  assert.match(reconciler, /deleteOwnedInstance\(name, owner\)/);
  assert.match(uninstaller, /deleteOwnedInstance\(c\.containerName, owner\)/);
});

test('scan cleanup covers runtime, routes, metadata, app state, UI, database, and storage with verification', () => {
  for (const marker of ['instance:', 'routes:', 'network:', 'bridges:', 'installed-apps:', 'metadata:', 'ui-drawer:', 'database:', 'storage:']) {
    assert.match(reconciler, new RegExp(marker));
  }
  assert.match(reconciler, /verify-instance:/);
  assert.match(reconciler, /verify-routes:/);
  assert.match(reconciler, /verify-ui-drawer:/);
  assert.match(uninstaller, /cleanupAppByScan\(\s*appId,\s*\{/);
});

test('UI bridge operations refuse to downgrade to unauthenticated requests', () => {
  assert.match(reconciler, /refusing an unauthenticated UI request/);
  assert.doesNotMatch(reconciler, /bridgeToken \? \{ 'X-UI-Bridge-Token'/);
});

test('reconcile database operations do not pass SQL through a shell parser', () => {
  assert.match(reconciler, /execCommand/);
  assert.doesNotMatch(reconciler, /execShell/);
  assert.match(reconciler, /\/usr\/local\/bin\/psql/);
  assert.match(uninstaller, /import \{ execCommand \} from '\.\.\/incus\/server'/);
  assert.match(uninstaller, /\/usr\/local\/bin\/pg_isready/);
});

// An app's other web addresses (manifest `routes:`, app-routes.ts) are in every place keyed on the app's host.
test('other web addresses: install, rollback, reconciler and uninstaller handle every host of the app', () => {
  const engine = fs.readFileSync(path.join(root, 'src/lib/market/engine.ts'), 'utf8');
  // The install writes each with the app's gate and holds each address for the app, and records them.
  assert.match(engine, /for \(const route of routeRecords\(manifest, appId\)\) \{\n\s+await writeAppRoute\(\{[^}]+forwardAuth: forwardAuthConfig \}\)/);
  assert.match(engine, /\.\.\.\(rollbackCtx\.routeHosts \?\? \[\]\)\.map\(\(host\) => \(\{ host \}\)\)/);
  assert.match(engine, /routes: routeRecordsOf\(manifest, appId\)/);
  // Its preflight checks every host (label length, other apps' records, Caddy, DNS); its rollback removes them all.
  assert.match(engine, /routeLabelProblem\(config\.subdomain, manifest\.routes\)/);
  assert.match(engine, /const hostnames = \[`\$\{ctx\.subdomain\}\.\$\{ctx\.domain\}`, \.\.\.\(ctx\.routeHosts \?\? \[\]\)\]/);
  // The reconciler writes a missing one, its address held first.
  assert.match(reconciler, /return present\.has\(hostname\) && routeHosts\(meta\)\.every\(\(host\) => present\.has\(host\)\)/);
  assert.match(reconciler, /ensureAppAdmission\(\{ appId: meta\.appId, routes: \[\{ host \}\], installed: true \}\);\n\s+await writeAppRoute\(/);
  // The uninstaller removes and verifies every host.
  assert.match(uninstaller, /const hostnames = new Set\(\[hostname, \.\.\.routeHosts\(metadata\)\]\)/);
});

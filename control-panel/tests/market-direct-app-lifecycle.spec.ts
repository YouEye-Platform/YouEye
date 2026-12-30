import { englishInterfaceSource } from "./helpers/localized-source.mjs";
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

async function source(path: string) {
  const text = await readFile(join(process.cwd(), path), 'utf8');
  return path.endsWith('.tsx') ? englishInterfaceSource(text) : text;
}

test('direct manifests become instance-local Market entries and open the normal detail page', async () => {
  const validator = await source('src/app/api/market/validate-url/route.ts');
  const dialog = await source('src/components/market/install-from-url-dialog.tsx');
  const catalog = await source('src/app/api/market/catalog/route.ts');
  const detail = await source('src/app/api/market/app/[appId]/route.ts');
  const marketPage = await source('src/app/market/page.tsx');

  assert.match(validator, /requireAdmin\(\)/);
  assert.match(validator, /resolveAppManifestUrl\(manifestUrl, scope\)/);
  assert.match(await source('src/lib/market/url-app.ts'), /repository\.origin.*raw\/branch\/main\/youeye-app\.yaml/);
  assert.doesNotMatch(validator, /api\/v1\/repos/);
  assert.match(validator, /saveDirectMarketApp/);
  assert.match(dialog, /router\.push\(data\.href\)/);
  assert.match(dialog, /addToMarket: true/);
  assert.match(await source('src/components/market/install-dialog.tsx'), /I trust this source and want to install it/);
  assert.match(catalog, /listDirectMarketAppViews/);
  assert.match(detail, /getDirectMarketApp/);
  assert.match(marketPage, /const added = apps\.filter\(\(app\) => app\.sourceId\?\.startsWith\('direct:'\) \|\| app\.sourceId\?\.startsWith\('file:'\)\)/);
  assert.match(marketPage, /\(category === 'added' \? added : unique\)/);
});

test('direct entries install through the normal engine and remain removable only when uninstalled', async () => {
  // The install route checks and queues; the job (install-jobs.ts) reads the entry again at its turn
  // (install-source.ts) and installs it.
  const install = await source('src/lib/market/install-jobs.ts');
  const remove = await source('src/app/api/market/direct/[sourceId]/route.ts');
  const detailPage = await source('src/app/market/[appId]/page.tsx');

  const version = await source('src/lib/market/install-source.ts');
  assert.match(install, /resolveInstallVersion/);
  assert.match(version, /getDirectMarketApp/);
  assert.match(version, /directAppRefusal\(/);
  assert.match(install, /updateInstalledAppSource\(config\.appId, 'url'/);
  assert.match(remove, /Uninstall this app before removing it from Market/);
  assert.match(detailPage, /Remove from Market/);
  assert.match(await source('src/app/api/market/app/[appId]/source/route.ts'), /getDirectMarketApp/);
  assert.doesNotMatch(detailPage, /app\.integration === 'native' \? 'YouEye \(official\)'/);
});

test('Market preflight precedes app-network mutation and core LXD keeps mandatory digest checks', async () => {
  const engine = await source('src/lib/market/engine.ts');
  const deployer = await source('src/lib/infrastructure/lxd-deployer.ts');
  const stage = engine.indexOf('stageMarketNativeArtifacts(manifest, config,');
  const mutate = engine.indexOf('createAppNetwork(appId');
  assert.ok(stage >= 0 && mutate > stage, 'native artifact staging must happen before app network creation');
  assert.match(deployer, /export async function deployMarketLXDContainer/);
  // The staged package is checked again, then its sha256 inside the container before it is unpacked.
  assert.match(deployer, /await verifyStagedMarketNativeArtifact\(marketArtifact\)/);
  assert.match(deployer, /test "\$\(sha256sum \/tmp\/app\.tar \| awk '\{print \$1\}'\)" = \$\{shellQuote\(marketArtifact\.artifactSHA256\)\}/);
  assert.doesNotMatch(deployer, /skipVerification/);
  // Next exits 143 on SIGTERM; a native app's unit counts that as a clean stop.
  assert.match(deployer, /Restart=always\nRestartSec=5\nSuccessExitStatus=143\n/);
});

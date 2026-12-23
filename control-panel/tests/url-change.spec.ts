import { englishInterfaceSource } from "./helpers/localized-source.mjs";
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

// Source-regression checks for the server URL change mechanic (0407-urlchange).
// Run: pnpm exec node --import tsx --test tests/url-change.spec.ts
//
// Live coverage happens on a test box (example.test → urlchange.test →
// names-bundle round trip); these specs pin the engine's propagation contract
// so it cannot silently regress to the pre-0.5.6 behavior that left native app
// env files and Nextcloud trusted_domains on the old domain.

const controlPanelRoot = process.env.CONTROL_PANEL_ROOT || join(import.meta.dirname, '..');
const repoRoot = join(controlPanelRoot, '..');

function read(relativePath: string): string {
  return relativePath.endsWith(".tsx") ? englishInterfaceSource(readFileSync(join(controlPanelRoot, relativePath), "utf8")) : readFileSync(join(controlPanelRoot, relativePath), "utf8");
}

const engine = read('src/lib/reconfigure/index.ts');

test('reconfigure engine renders each app again for the new names, as an app update does', () => {
  // The installed manifest's templates with the box's current context and the app's stored values.
  assert.match(engine, /async function renameRender\(/);
  assert.match(engine, /await buildCanonicalContext\(manifest,\s+\{ appId, subdomain: meta\.subdomain, domain: newDomain,/);
  assert.match(engine, /updateConfigurationContext\(manifest, environments, \{ \.\.\.canonical, secret \},/);
  // Every template for a rename (a language change picks only what uses the language: applyLanguageToApp).
  assert.match(engine, /templateRenders\(manifest, meta, ctx, options\.uses \?\? \(\(\) => true\)\)/);
  assert.match(engine, /await renameRender\(meta, manifest, newDomain, identityOrigins\?\.\[1\]\)/);
  assert.match(engine, /await rename\.writer\.writeContainer\(render\)/);
  assert.match(engine, /await writeAllConfigFiles\(render\.files, name, render\.containerName, rename\.ctx, render\.volumes\)/);
  assert.match(engine, /readFrozenUpdateManifest/);
  assert.doesNotMatch(engine, /fetchManifestFromSource|fetchManifest\(/);
  // No reverse matching of installed text: the old matcher is gone.
  assert.doesNotMatch(engine, /rewriteAppUrls|matchAppUrlChange|renderAppUrlChange/);
  // Only an app whose installed manifest is gone gets the old domain replaced (both container models).
  assert.match(engine, /updateContainerEnvFile/);
  assert.match(engine, /\/etc\/\$\{containerName\}\.env/);
  assert.match(engine, /updateContainerEnvConfig/);
  assert.match(engine, /key\.startsWith\('environment\.'\)/);
  assert.match(engine, /function replaceAll\(/);
  assert.doesNotMatch(engine, /template\.includes\('\$\{install\./);
});

test('reconfigure engine applies an explicit TLS target for the new name', () => {
  assert.match(engine, /applyTlsTarget/);
  // Self-signed: external cert is removed so the internal CA re-issues.
  assert.match(engine, /removeExternalCert/);
  assert.match(engine, /revertToInternal/);
  // Names bundle: cert loaded + lease resumed + broker DNS repointed.
  assert.match(engine, /claimName\(bundle\.name/);
  assert.match(engine, /updateIp\(bundle\.name/);
  // Subdomain-only changes must NOT drop an existing external cert.
  assert.match(engine, /stored\.mode === 'acme' \|\| stored\.mode === 'manual'/);
  // A same-domain credential repair must still reinstall bundle authority.
  assert.match(engine, /!domainChanged[\s\S]*!subdomainsChanged[\s\S]*tlsTarget === 'names-bundle'[\s\S]*applyTlsTarget\(tlsTarget/);
});

test('reconfigure engine restarts YouEye ID and defers the CP restart to last', () => {
  // youeye-id has no shell: Spine restarts it.
  assert.match(engine, /await spineClient\.restartIdentity\(\)/);
  const identityIdx = engine.indexOf("step: 'identity', status: 'running'");
  const cpEnvIdx = engine.indexOf("step: 'cp_env', status: 'running'");
  assert.ok(identityIdx > 0 && cpEnvIdx > identityIdx, 'youeye-id restart must precede the final cp_env step');
});

test('reconfigure refreshes Pointer issuer and routing after persisting the new domain', () => {
  const yamlIdx = engine.indexOf("step: 'yaml', status: 'done'");
  // In the change itself (restoreInterruptedRename, above it, starts YouEye AI on the old name).
  const pointerIdx = engine.indexOf('await configurePointerForPlatform(undefined', engine.indexOf('async function reconfigureLocked'));
  assert.ok(yamlIdx > 0 && pointerIdx > yamlIdx, 'Pointer must read the newly persisted platform identity');
  assert.match(engine, /reconcileManagedRoutes\(activeConfig\.domain\)/);
});

test('reconfigure engine honors intentionally-stopped apps', () => {
  assert.match(engine, /desiredState === 'stopped'/);
  assert.match(engine, /restartContainerAndWait/);
  const restartIdx = engine.indexOf('await restartContainerAndWait');
  const enforceIdx = engine.indexOf('await enforceConfigFilePermissions', restartIdx);
  assert.ok(restartIdx > 0 && enforceIdx > restartIdx, 'OCI permissions must be reasserted after restart');
});

test('a stopped app gets its url-change setup at its next start', () => {
  assert.match(engine, /if \(intentionallyStopped && manifest[\s\S]*?meta\.urlChangeSetupPending = true;/);
  // Recorded before the metadata save that follows.
  assert.ok(engine.indexOf('meta.urlChangeSetupPending = true') < engine.indexOf('meta.domain = newDomain;'));
  assert.match(engine, /export async function runPendingUrlChangeSetup[\s\S]*?runSetup\(manifest, purpose[\s\S]*?finally \{\s*delete meta\.urlChangeSetupPending;/);
  const lifecycle = read('src/lib/apps/lifecycle.ts');
  assert.match(lifecycle, /meta\.urlChangeSetupPending && meta\.lifecycleOperation\?\.state === 'completed'[\s\S]*?runPendingUrlChangeSetup\(meta\)/);
});

test('reconfigure route sanitizes wire input — bundle targets are programmatic only', () => {
  const route = read('src/app/api/setup/reconfigure/route.ts');
  assert.match(route, /WIRE_TLS_TARGETS/);
  assert.doesNotMatch(route, /raw\.namesBundle|raw\.byoBundle/);
});

test('post-setup apply endpoints exist for names and domain bundles', () => {
  // The bundle's identity and certificate are installed by lib/youeye-names/apply.ts (shared with the box finishing
  // an unfinished change by itself).
  const namesApply = read('src/app/api/tls/youeye-names/apply/route.ts') + read('src/lib/youeye-names/change-stream.ts') + read('src/lib/youeye-names/apply.ts');
  assert.match(namesApply, /applyBundleIdentity/);
  assert.match(namesApply, /parseNamesBundle/);
  assert.match(namesApply, /validateCertificateMaterial/);
  assert.match(namesApply, /tls: 'names-bundle'/);

  const domainApply = read('src/app/api/tls/domain/apply/route.ts');
  assert.match(domainApply, /isByoDomainBundle/);
  assert.match(domainApply, /tls: 'byo-bundle'/);
  // Expired cert without a token must fail loudly up front.
  assert.match(domainApply, /dnsToken\.included/);
});

test('Settings network panel drives the FULL reconfigure, not the shallow /api/domain', () => {
  const panel = read('src/components/settings-shell/network-client.tsx');
  assert.match(panel, /\/api\/setup\/reconfigure/);
  assert.doesNotMatch(panel, /fetch\("\/api\/domain",\s*\{\s*method:\s*"POST"/);
  // Bundle import routes to the live apply endpoints.
  assert.match(panel, /\/api\/tls\/youeye-names\/apply/);
  assert.match(panel, /\/api\/tls\/domain\/apply/);
  // The flow warns before acting and streams step progress.
  assert.match(panel, /Everyone is signed out/);
  assert.match(panel, /stepLabel/);
});

test('Spine CLI: domain set runs the full reconfigure post-setup; imports switch live', () => {
  const spineCmd = join(repoRoot, 'spine', 'internal', 'cmd');
  const domainGo = readFileSync(join(spineCmd, 'domain.go'), 'utf8');
  const namesGo = readFileSync(join(spineCmd, 'names.go'), 'utf8');
  const urlchangeGo = readFileSync(join(spineCmd, 'urlchange.go'), 'utf8');

  assert.match(domainGo, /streamURLChange\("\/api\/setup\/reconfigure"/);
  assert.match(domainGo, /streamURLChange\("\/api\/tls\/domain\/apply"/);
  assert.match(namesGo, /streamURLChange\("\/api\/tls\/youeye-names\/apply"/);
  // Pre-setup staging behavior is preserved for both bundles.
  assert.match(domainGo, /Staged BYO domain bundle/);
  assert.match(namesGo, /Staged YouEye Names recovery bundle/);
  // Confirmation guard with --yes bypass.
  assert.match(urlchangeGo, /confirmURLChange/);
  assert.match(domainGo, /"yes", "y"/);
});

test('Nextcloud manifest keeps trusted_domains on the platform domain through supported reconfigure commands', () => {
  // The Market repo is a sibling clone on dev machines; tolerate either name.
  const candidates = [join(repoRoot, '..', 'YE-AppMarket'), join(repoRoot, '..', 'Market')];
  const marketRoot = candidates.find((p) => existsSync(join(p, 'apps', 'nextcloud', 'youeye-app.yaml')));
  if (!marketRoot) {
    // Not cloned next to the monorepo — covered by live appliance testing.
    return;
  }
  const manifest = readFileSync(join(marketRoot, 'apps', 'nextcloud', 'youeye-app.yaml'), 'utf8');
  const urlChange = readFileSync(join(marketRoot, 'apps', 'nextcloud', 'setup', 'url-change.yaml'), 'utf8');
  assert.match(manifest, /^\s*OVERWRITEHOST:\s*["']?\$\{app\.fqdn\}["']?\s*$/m);
  assert.match(urlChange, /^for: url-change$/m);
  assert.match(urlChange, /'config:system:set', trusted_domains, '1', '--value=\$\{app\.fqdn\}'/);
  assert.match(urlChange, /'config:system:set', overwritehost, '--value=\$\{app\.fqdn\}'/);
  assert.match(urlChange, /overwrite\.cli\.url\s*\n\s*- --value=https:\/\/\$\{app\.fqdn\}/);
  assert.doesNotMatch(manifest + urlChange, /zz-youeye\.config\.php/);
});

// ─── Connect files that use another app's address (`${peer.public_url}`) ───

test('after the app pass, connect files that use ${peer.public_url} are set up again (links and connections)', () => {
  const loop = engine.indexOf('await updateInstalledApp(app, oldDomain, newDomain');
  const failures = engine.indexOf('App URL updates failed', loop);
  const connections = engine.indexOf('await markConnectionsForAddressChange()', failures);
  const links = engine.indexOf('await markLinksForAddressChange()', failures);
  assert.ok(loop > 0 && failures > loop && connections > failures && links > failures,
    'marked once every app record holds the new domain');
});

test('a domain change re-runs a link file that uses ${peer.public_url} with the new address, not one without it', async () => {
  const { markLinksForAddressChange, reconcileLinks, runPendingLinks, startLinkPass } = await import('../src/lib/bridges/link-manager');
  const { consumer, pageProvider, world } = await import('./fixtures/link-world');
  const w = world([consumer(), consumer({ id: 'board', address: false }), pageProvider('zigbee')]);
  await reconcileLinks([], w.deps);
  await runPendingLinks(w.deps);
  assert.equal(JSON.parse(w.files.get('/data/home/pages/zigbee.json')!).url, 'https://zigbee.box.example');
  w.runs.length = 0;
  w.setDomain('new.example');
  assert.deepEqual(await markLinksForAddressChange(w.readManifest, w.deps), ['link-home-to-zigbee']);
  await startLinkPass(w.deps);
  assert.deepEqual(w.runs, ['wire home -> zigbee']);
  assert.equal(JSON.parse(w.files.get('/data/home/pages/zigbee.json')!).url, 'https://zigbee.new.example');
  // A stopped consumer runs it at its start.
  w.running.delete('home');
  w.setDomain('third.example');
  assert.deepEqual(await markLinksForAddressChange(w.readManifest, w.deps), ['link-home-to-zigbee']);
  await startLinkPass(w.deps);
  assert.equal(JSON.parse(w.files.get('/data/home/pages/zigbee.json')!).url, 'https://zigbee.new.example');
  assert.equal(w.stored().find((link) => link.from === 'home')?.pending, 'wire');
  w.running.add('home');
  await runPendingLinks(w.deps);
  assert.equal(JSON.parse(w.files.get('/data/home/pages/zigbee.json')!).url, 'https://zigbee.third.example');
});

test('a domain change re-runs a network connection\'s file that uses ${peer.public_url}, once both apps run', async () => {
  const { load } = await import('./fixtures/market-world');
  const { appFixture } = await import('./fixtures/app-format');
  const connectPeer = await import('../src/lib/market/connect-peer');
  const manifests: Record<string, any> = {
    // A download client that registers each video manager with its address, and a dashboard whose file does not use it.
    sabnzbd: appFixture({ id: 'sabnzbd', connects: [{ type: 'pvr', name: 'Video managers', scope: 'service', setup: 'setup/connect-pvr.yaml' }] }, {
      'setup/connect-pvr.yaml': { schema: 'youeye.setup.v1', for: 'connect-type:pvr', steps: [{ http: { method: 'POST', path: '/api/clients', target: 'peer', body: { open: '${peer.public_url}' } } }] },
    }),
    board: appFixture({ id: 'board', connects: [{ app: 'sonarr', name: 'Sonarr', scope: 'service', setup: 'setup/connect-sonarr.yaml' }] }, {
      'setup/connect-sonarr.yaml': { schema: 'youeye.setup.v1', for: 'connect:sonarr', steps: [{ http: { method: 'POST', path: '/api/widgets', target: 'peer' } }] },
    }),
    sonarr: appFixture({ id: 'sonarr', port: 8989, provides: [{ type: 'pvr' }] }),
  };
  const record = (from: string, to: string) => ({ id: `${from}-to-${to}`, from, to, direction: 'one-way', approved: true, active: true,
    envMappings: [], approvedBy: 'admin', approvedAt: '2026-12-07T00:00:00Z', accessMode: 'network' });
  let bridges: any[] = [record('sabnzbd', 'sonarr'), record('board', 'sonarr')];
  const running = new Set(['app-sonarr', 'app-board']);
  const wired: string[] = [];
  const store = {
    loadBridges: async () => structuredClone(bridges),
    getBridgesForApp: async (appId: string) => structuredClone(bridges.filter((b) => b.from === appId || b.to === appId)),
    getBridge: async (id: string) => structuredClone(bridges.find((b) => b.id === id) ?? null),
    updateBridge: async (id: string, updates: any) => { bridges = bridges.map((b) => (b.id === id ? { ...b, ...updates } : b)); return bridges.find((b) => b.id === id); },
    updateBridgeIf: async (id: string, decide: (current: any) => any) => {
      const updates = decide(structuredClone(bridges.find((b) => b.id === id)));
      if (!updates) return null;
      bridges = bridges.map((b) => (b.id === id ? { ...b, ...updates } : b));
      return bridges.find((b) => b.id === id);
    },
  };
  const manager = load('src/lib/bridges/manager.ts', {
    './store': store,
    '../market/frozen-manifest': { readInstalledAppManifest: async (appId: string) => manifests[appId] },
    '../market/connect-peer': connectPeer,
    '../market/metadata': { readInstallMetadata: async (appId: string) => ({ appId, containers: [{ name: 'main', containerName: `app-${appId}` }] }) },
    '../market/update-admission': { isAppHeld: () => false, outsideOperation: (work: () => unknown) => work(), withAppLifecycle: async (_id: string, work: () => unknown) => work() },
    '../incus/app-network': { withAppNetworkOperationLock: async (_lock: string, _op: string, work: () => unknown) => work() },
    '../incus/server': {
      incusRequest: async (_method: string, route: string) => {
        const state = /^\/1\.0\/instances\/([^/]+)\/state$/.exec(route);
        if (state) return { type: 'sync', metadata: { status: running.has(decodeURIComponent(state[1])) ? 'Running' : 'Stopped' } };
        return { type: 'sync', metadata: [...running].map((name) => ({ name, status: 'Running' })) };
      },
    },
    '../market/wire-runner': { runConnectionWiring: async (from: string, to: string) => { wired.push(`${from} -> ${to}`); return { ran: true }; } },
    '../market/install-tracker': { describeErrorChainForLog: (error: Error) => error.message },
  });
  // sabnzbd is stopped: its connection is marked and waits; board's file does not use the address.
  assert.deepEqual(await manager.markConnectionsForAddressChange(), ['sabnzbd-to-sonarr']);
  await manager.startRewirePass();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(wired, []);
  assert.equal(bridges.find((b) => b.id === 'sabnzbd-to-sonarr').rewirePending, true);
  assert.equal(bridges.find((b) => b.id === 'board-to-sonarr').rewirePending, undefined);
  // sabnzbd starts: its file runs whole, with the new address, and the marks go.
  running.add('app-sabnzbd');
  await manager.startRewirePass();
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(wired, ['sabnzbd -> sonarr']);
  assert.equal(bridges.find((b) => b.id === 'sabnzbd-to-sonarr').rewirePending, undefined);
});

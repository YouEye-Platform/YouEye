/**
 * A reinstall of an app that signs in with YouEye only starts at "Only me" like an install and an update, and the
 * first start of that release puts the same rule on what earlier reinstalls kept (the rule itself runs against a
 * real PostgreSQL in admission-gate-bypass.test.ts).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { narrowYouEyeSignInAtStart, startYouEyeSignInPass, type YouEyeSignInStartDeps } from '../src/lib/market/youeye-sign-in-start';

const root = process.env.CONTROL_PANEL_ROOT ?? path.resolve(__dirname, '..');
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');
const API = [{ paths: ['/api/*'], methods: ['GET' as const], why: 'x' }];

function deps(over: Partial<YouEyeSignInStartDeps> = {}) {
  const calls: Array<{ appIds: string[]; release: string }> = [];
  const applied: string[][] = [];
  const use: YouEyeSignInStartDeps = {
    apps: async () => [
      { appId: 'prowlarr', gateBypass: API },
      { appId: 'sonarr', gateBypass: API, youeyeSignIn: true },
      { appId: 'radarr', gateBypass: API, youeyeSignIn: false },
      { appId: 'notes' },
      { appId: 'mqtt', gateBypass: API, noWebAddress: true },
    ],
    release: async () => '0.10.0',
    narrow: async (input) => { calls.push(input); return ['prowlarr']; },
    applied: async (appIds) => { applied.push(appIds); },
    ...over,
  };
  return { use, calls, applied };
}

test('the start pass gives YouEye ID the apps with YouEye sign-in on, with the release, and applies what changed', async () => {
  const { use, calls, applied } = deps();
  assert.deepEqual(await narrowYouEyeSignInAtStart(use), ['prowlarr']);
  assert.deepEqual(calls, [{ appIds: ['prowlarr', 'sonarr'], release: '0.10.0' }]);
  assert.deepEqual(applied, [['prowlarr']]);
  // Already run (YouEye ID says null) or nothing changed: nothing to apply.
  const done = deps({ narrow: async () => null });
  assert.deepEqual(await narrowYouEyeSignInAtStart(done.use), []);
  assert.deepEqual(done.applied, []);
  // No release known yet: not run, so it is tried again.
  await assert.rejects(() => narrowYouEyeSignInAtStart(deps({ release: async () => null }).use), /release is not known/);
});

test('a projection that fails after the pass is applied on the retry, without running the pass again', async () => {
  let failing = true;
  const { use, calls, applied } = deps({ applied: async (appIds) => { if (failing) throw new Error('dashboard busy'); applied.push(appIds); } });
  const state: { toApply?: string[] } = {};
  await assert.rejects(() => narrowYouEyeSignInAtStart(use, state), /dashboard busy/);
  failing = false;
  assert.deepEqual(await narrowYouEyeSignInAtStart(use, state), ['prowlarr']);
  assert.equal(calls.length, 1, 'the pass ran once');
  assert.deepEqual(applied, [['prowlarr']]);
  assert.equal(state.toApply, undefined);
});

test('the start pass is tried again while YouEye ID does not answer, then stops', async () => {
  let attempts = 0;
  const { use } = deps({ narrow: async () => { attempts += 1; if (attempts < 3) throw new Error('YouEye ID is starting'); return []; } });
  startYouEyeSignInPass(use, 5, 5);
  for (let wait = 0; wait < 100 && attempts < 3; wait += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(attempts, 3);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(attempts, 3, 'no more tries once it finished');
  assert.match(read('src/instrumentation.ts'), /startYouEyeSignInPass\(\);/);
});

test('install and reinstall: both calls close with "Only me" unless the install asked for everyone, only with YouEye sign-in on', () => {
  const engine = read('src/lib/market/engine.ts');
  const calls = engine.match(/if \(!manifest\.noWebAddress && config\.youeyeSignIn === true\) \{\n\s+const \{ closeGateForYouEyeSignIn \}[^]*?onlyMeUnlessChosen: config\.accessMode !== 'all_users' \}\);/g) ?? [];
  assert.equal(calls.length, 2, 'before the containers and at the end');
  assert.match(engine, /Only its owner may open it for now; Access settings add others/);
  // "Everyone" chosen at an install with YouEye sign-in is recorded, so a later reinstall keeps it.
  assert.match(engine, /chosen: config\.youeyeSignIn === true && config\.accessMode === 'all_users',/);
  // The dialog: a kept "everyone" nobody chose says "Only me"; chosen people by name, with the admin line.
  const dialog = read('src/components/market/install-dialog.tsx');
  assert.match(dialog, /const keptOnlyMe = youeyeSignInOnly && existingAccess\?\.onlyMeAtInstall === true;/);
  assert.match(dialog, /install\.keptPeople/);
  for (const lang of ['en', 'ru', 'es', 'de', 'fr']) {
    const install = JSON.parse(read(`messages/${lang}.json`)).marketStore.install;
    assert.match(install.keptOnlyMe, /\{app\}/, lang);
    assert.match(install.keptPeople, /\{people\}.*\{app\}/, lang);
  }
});

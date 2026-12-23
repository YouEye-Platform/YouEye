/**
 * The language change over every catalog app (every app folder of a Market checkout): install each app in English as
 * an install renders it, running, change the language to German, and check that the app equals what an install in
 * German renders with the same stored values, that only the containers whose values or files changed were restarted
 * (once), that the same language again changes and restarts nothing, and that English again gives exactly the
 * installed state. An app that does not use the language is neither written nor restarted.
 * Run from control-panel: HOST_IP=192.0.2.10 node --import tsx ../tests/saved/app-language/catalog.mts <the Market's apps folder>
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { box, type Case } from '../../../control-panel/tests/fixtures/rename-box';
import { loadApp } from '../../../control-panel/src/lib/market/app-format/compile';

const dir = process.argv[2];
const results: Array<{ app: string; case: string; ok: boolean; error?: string }> = [];
let usesLanguage = 0;

for (const app of readdirSync(dir).sort()) {
  const manifestText = readFileSync(join(dir, app, 'youeye-app.yaml'), 'utf8');
  const setupDir = join(dir, app, 'setup');
  const setups = existsSync(setupDir) ? Object.fromEntries(readdirSync(setupDir).filter(name => name.endsWith('.yaml'))
    .map(name => [`setup/${name}`, readFileSync(join(setupDir, name), 'utf8')])) : {};
  let manifest;
  try {
    manifest = loadApp({ manifest: manifestText, setups });
  } catch (error) {
    results.push({ app, case: 'load', ok: false, error: `load: ${(error as Error).message}` });
    continue;
  }
  // What the app renders from the language (its compiled manifest, not its text: a comment or a setup step that
  // mentions it renders nothing): an env value of any container, an OCI container's command, a config file.
  const LOCALE = /\$\{\s*platform\.locale\s*\}/;
  const uses = LOCALE.test(JSON.stringify([manifest.env_mapping, manifest.containers.map(spec => [spec.environment,
    spec.type === 'oci' ? spec.command : undefined]), (manifest.configFiles ?? []).map(file => file.template)]));
  if (uses) usesLanguage += 1;
  for (const sso of manifest.sso ? (['on', 'off'] as const) : (['none'] as const)) {
    const c: Case = {
      oldDomain: 'first.test', newDomain: 'first.test', oldSite: 'Home', newSite: 'Home', password: 'pw-first.test',
      username: 'owner@first.test', sso, native: manifest.containers.every(spec => spec.type === 'lxd'), subdomain: app.slice(0, 20),
      appToken: 'gateway-token',
    };
    const label = `sign-in ${sso}`;
    try {
      const b = box(c, structuredClone(manifest));
      await b.install();
      b.meta.desiredState = 'running';
      for (const { containerName } of b.meta.containers) b.incus.instances.get(containerName)!.status = 'Running';
      const installed = b.state();
      const changed = await b.language('de');
      assert.equal(changed, uses, uses ? 'written' : 'not written');
      const expected = await b.installRender();
      assert.deepEqual(b.state().env, expected.env, 'env as an install in German');
      assert.deepEqual(b.state().files, expected.files, 'config files as an install in German');
      for (const { containerName, name } of b.meta.containers) {
        const differs = JSON.stringify(installed.env[name]) !== JSON.stringify(expected.env[name])
          || Object.keys(expected.files).some(key => key.startsWith(`${containerName}:`) && installed.files[key] !== expected.files[key]);
        assert.deepEqual(b.restarts.filter(line => line.endsWith(`:${containerName}`)),
          differs ? [`stop:${containerName}`, `start:${containerName}`] : [], `${containerName}: restarted once only when it changed`);
      }
      b.restarts.length = 0;
      const german = b.state();
      assert.equal(await b.language('de'), false, 'the same language again: nothing to do');
      assert.deepEqual(b.restarts, []);
      assert.deepEqual(b.state(), german);
      await b.language('en');
      assert.deepEqual(b.state(), installed, 'English again: exactly as installed');
      results.push({ app, case: label, ok: true });
    } catch (error) {
      results.push({ app, case: label, ok: false, error: String((error as Error).message ?? error).slice(0, 1500) });
    }
  }
}
const failed = results.filter(result => !result.ok);
const apps = new Set(results.map(result => result.app));
console.log(`catalog language: ${apps.size} apps (${usesLanguage} use the language), ${results.length} cases, ${failed.length} failed`);
for (const result of failed.slice(0, 40)) console.log(`FAIL ${result.app} [${result.case}]: ${result.error?.split('\n')[0]}`);
process.exit(failed.length ? 1 : 0);

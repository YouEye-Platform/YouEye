/**
 * The address change (re-render) over every catalog app (every app folder of a Market checkout):
 * install each app as an install renders it, rename the box (an interrupted env write, an interrupted file write, a
 * retry), and check that the app equals what an install on the new names renders with the same stored values, that a
 * second run changes nothing, and that the rename back gives exactly the installed state.
 * Run from control-panel: HOST_IP=192.0.2.10 node --import tsx ../tests/saved/<plan>/catalog.mts <the Market's apps folder>
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { box, type Case } from '../../../control-panel/tests/fixtures/rename-box';
import { loadApp } from '../../../control-panel/src/lib/market/app-format/compile';

const dir = process.argv[2];
const DOMAINS: Array<[string, string]> = [['first.test', 'next.test'], ['first.test', 'new.first.test'], ['new.first.test', 'first.test']];
const results: Array<{ app: string; case: string; ok: boolean; error?: string }> = [];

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
  const modes = manifest.sso ? (['on', 'off'] as const) : (['none'] as const);
  for (const [oldDomain, newDomain] of DOMAINS) {
    for (const sso of modes) {
      const c: Case = {
        oldDomain, newDomain, oldSite: 'Home', newSite: "Alice's Home: {x} = #1 $y 家 ✓", password: `pw-${oldDomain}-${newDomain}`,
        username: `owner@${oldDomain}`, sso, native: manifest.containers.every(spec => spec.type === 'lxd'), subdomain: app.slice(0, 20),
        appToken: 'gateway-token',
      };
      const label = `${oldDomain} → ${newDomain}, sign-in ${sso}`;
      try {
        const b = box(c, structuredClone(manifest));
        await b.install();
        const installed = b.state();
        const expectInstall = await b.installRender();
        assert.deepEqual(installed.env, expectInstall.env, 'installed env');
        // Interrupted: the primary's env write refused, then its file write refused (either may change nothing).
        b.refuse.envOf = b.primary();
        await b.rename(oldDomain, newDomain, c.newSite).catch(error => assert.match(String(error), /test (env|file) write refused/));
        b.refuse.envOf = '';
        b.refuse.fileOf = b.primary();
        await b.rename(oldDomain, newDomain, c.newSite).catch(error => assert.match(String(error), /test file write refused/));
        b.refuse.fileOf = '';
        await b.rename(oldDomain, newDomain, c.newSite);
        const renamed = b.state();
        const expected = await b.installRender();
        assert.deepEqual(renamed.env, expected.env, 'env as an install on the new names');
        assert.deepEqual(renamed.files, expected.files, 'config files as an install on the new names');
        assert.deepEqual(renamed.client, expected.client, 'OAuth client as an install on the new names');
        if (!newDomain.endsWith(`.${oldDomain}`)) {
          const credentials = [b.store.password!, b.store.username, ...manifest.secrets.map(spec => `${spec.name}-${oldDomain}-K3y`),
            `db_password-${oldDomain}-K3y`];
          const texts = [...Object.values(renamed.files), ...Object.values(renamed.env).flatMap(env => Object.values(env)),
            ...(renamed.client ? [...renamed.client.redirect_uris.filter(uri => uri.startsWith('http')), ...renamed.client.post_logout_redirect_uris] : [])];
          for (let text of texts) {
            for (const value of credentials) text = text.split(value).join('');
            assert.ok(!new RegExp(`(^|[/.@])${oldDomain.replace(/\./g, '\\.')}`).test(text), `old domain left in ${JSON.stringify(text.slice(0, 200))}`);
          }
        }
        await b.rename(oldDomain, newDomain, c.newSite);
        assert.deepEqual(b.state(), renamed, 'a second run changes nothing');
        await b.rename(newDomain, oldDomain, c.oldSite);
        assert.deepEqual(b.state(), installed, 'put back exactly as installed');
        results.push({ app, case: label, ok: true });
      } catch (error) {
        results.push({ app, case: label, ok: false, error: String((error as Error).message ?? error).slice(0, 1500) });
      }
    }
  }
}
const failed = results.filter(result => !result.ok);

const apps = new Set(results.map(result => result.app));
const failedApps = new Set(failed.map(result => result.app));
console.log(`catalog rename: ${apps.size} apps, ${results.length} cases, ${failed.length} failed cases in ${failedApps.size} apps`);
for (const result of failed.slice(0, 40)) console.log(`FAIL ${result.app} [${result.case}]: ${result.error?.split('\n')[0]}`);
process.exit(failed.length ? 1 : 0);

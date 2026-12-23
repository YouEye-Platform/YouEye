/**
 * A rename renders every app again, as an app update does (reconfigure/index.ts `renameRender`). These tests install an
 * app with the install's own context, rename the box (once interrupted in an env write and once in a file write, then
 * retried), and put the old names back, through the real context builder, render, env and file writers. After each:
 * - the stored credentials, the containers' environments and the config files hold the same password and user name;
 * - the app holds exactly what an install on the box's current names renders with the same stored values, so every
 *   URL, callback and logout address is on the current host (also checked on its own);
 * - its OAuth client holds the callbacks and logout addresses that same render gives.
 * Passwords and user names hold the old or the new domain; site names hold = # { } $ ' : and unicode.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { box, holdsCurrentNames, type Case } from './fixtures/rename-box';

const DOMAINS: Array<[string, string]> = [['first.test', 'next.test'], ['first.test', 'new.first.test'], ['new.first.test', 'first.test']];
const SITES = ["Alice's Home", 'a = b # {c} $d: e', '家 Ünïcode ✓ Домашний', '${platform.domain}: {x} = #1'];
const cases: Case[] = [];
for (const [index, [oldDomain, newDomain]] of DOMAINS.entries()) {
  const passwords = [`my-${oldDomain}`, oldDomain, `https://demo.${oldDomain}/x`, newDomain, `https://new.${newDomain}`,
    `p@ss:{x}#$'= ${oldDomain} ${newDomain}`];
  for (const [n, password] of passwords.entries()) {
    cases.push({
      oldDomain, newDomain, password, username: n % 2 ? `owner@${oldDomain}` : `owner@${newDomain}`,
      oldSite: n % 3 ? 'Home' : oldDomain, newSite: SITES[(n + index) % SITES.length],
      sso: (['on', 'off', 'none'] as const)[(n + index) % 3], native: n === 2 || n === 5,
      subdomain: index === 2 && n === 0 ? 'new' : 'demo',
    });
  }
}

for (const c of cases) {
  test(`rename ${c.oldDomain} → ${c.newDomain}, sign-in ${c.sso}${c.native ? ', native' : ''}, site ${JSON.stringify(c.newSite)}, `
    + `password ${JSON.stringify(c.password)}: interrupted, retried and put back`, async () => {
    const b = box(c);
    await b.install();
    const installed = b.state();
    await holdsCurrentNames(b, c, c.oldDomain, 'installed');

    // Interrupted in an env write (a sidecar written, the primary refused), then in a file write, then finished.
    b.refuse.envOf = c.native ? '' : b.primary();
    b.refuse.fileOf = c.native ? b.primary() : '';
    await assert.rejects(b.rename(c.oldDomain, c.newDomain, c.newSite), /test (env|file) write refused/);
    assert.equal(b.meta.domain, c.oldDomain, 'not finished');
    if (!c.native) {
      assert.deepEqual(b.state().env.main, installed.env.main, 'the refused container is as it was');
      assert.notDeepEqual(b.state().env.worker, installed.env.worker, 'the sidecar before it was written');
      b.refuse.envOf = '';
      b.refuse.fileOf = b.primary();
      await assert.rejects(b.rename(c.oldDomain, c.newDomain, c.newSite), /test file write refused/);
    }
    b.refuse.envOf = b.refuse.fileOf = '';
    await b.rename(c.oldDomain, c.newDomain, c.newSite);
    assert.equal(b.meta.domain, c.newDomain);
    await holdsCurrentNames(b, c, c.newDomain, 'renamed');

    // A later app failing the whole rename runs a finished app again: nothing changes.
    const renamed = b.state();
    await b.rename(c.oldDomain, c.newDomain, c.newSite);
    assert.deepEqual(b.state(), renamed, 'a second run changes nothing');

    // Put back: the old names, and exactly what was installed.
    await b.rename(c.newDomain, c.oldDomain, c.oldSite);
    await holdsCurrentNames(b, c, c.oldDomain, 'put back');
    assert.deepEqual(b.state(), installed, 'put back exactly as installed');
    assert.equal(b.store.password, c.password, 'the stored password never changes');
  });
}

test('an owner edit to a templated file is replaced on rename, as on every update', async () => {
  const c: Case = { oldDomain: 'first.test', newDomain: 'next.test', oldSite: 'Home', newSite: 'Family', password: 'pw',
    username: 'owner', sso: 'on', native: false, subdomain: 'demo' };
  const b = box(c);
  await b.install();
  const path = `${b.primary()}:/config/app.yaml`;
  b.files.set(path, `${b.files.get(path)}extra: https://demo.first.test/owner\n`);
  await b.rename(c.oldDomain, c.newDomain, c.newSite);
  await holdsCurrentNames(b, c, c.newDomain, 'renamed');
});

test('a context that is not the new one, or a stored secret that cannot be read, refuses the app before any write', async () => {
  const c: Case = { oldDomain: 'first.test', newDomain: 'next.test', oldSite: 'Home', newSite: 'Family', password: 'pw',
    username: 'owner', sso: 'on', native: false, subdomain: 'demo' };
  const b = box(c);
  await b.install();
  const installed = b.state();
  await assert.rejects(b.rename(c.oldDomain, c.newDomain, c.newSite, { settingsMoved: false }), /do not hold the new address yet/);
  assert.deepEqual(b.state(), installed);
  b.store.password = null;
  await assert.rejects(b.rename(c.oldDomain, c.newDomain, c.newSite), /the box cannot read a secret it uses, password/);
  assert.deepEqual(b.state(), installed);
  assert.equal(b.meta.domain, c.oldDomain);
});

test('a composed gateway token renders from its store; a value for a feature the app has off stays off', async () => {
  const c: Case = { oldDomain: 'first.test', newDomain: 'next.test', oldSite: 'Home', newSite: 'Family', password: 'pw',
    username: 'owner', sso: 'none', native: false, subdomain: 'demo', appToken: 'gateway-token',
    env: { TOKEN: 'Bearer ${youeye.app_token}', LINK: '${app.url}/api?token=${youeye.app_token}' }, ai: { AI_KEY: '${ai.api_key}' } };
  const b = box(c);
  await b.install();
  // YouEye AI was turned off after the install: its key is gone from the containers.
  assert.equal(b.state().env.main.AI_KEY, '', 'installed with AI Settings off');
  delete b.incus.instances.get('app-demo-main')!.config['environment.AI_KEY'];
  await b.rename(c.oldDomain, c.newDomain, c.newSite);
  for (const env of Object.values(b.state().env)) {
    assert.equal(env.TOKEN, 'Bearer gateway-token');
    assert.equal(env.LINK, 'https://demo.next.test/api?token=gateway-token');
    assert.equal(Object.hasOwn(env, 'AI_KEY'), false, 'still off');
    assert.equal(env.PASS, 'pw');
  }
});

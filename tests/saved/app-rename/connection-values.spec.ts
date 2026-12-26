/**
 * An address change and a value a connection sets (control-panel/src/lib/bridges/environment-base.ts): the app keeps
 * using the connection's value, its own value under it moves to the new address, and a disconnect gives it that one.
 * cases.md beside this file names what each test holds.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { EnvMapping } from '../../../control-panel/src/lib/bridges/store';
import { loadSource } from '../../../control-panel/tests/fixtures/update-provider-harness';
import { box, type Case } from '../../../control-panel/tests/fixtures/rename-box';

const c: Case = { oldDomain: 'old.example', newDomain: 'new.example', oldSite: 'Home', newSite: 'Home', password: 'pw-unrelated',
  username: 'owner@example.com', sso: 'off', native: false, subdomain: 'app', env: { KEY: '${app.url}/x' } };
const CONNECTED = 'http://10.20.2.2:8080/api';
const mappings: EnvMapping[] = [{ container: 'main', key: 'KEY', template: 'x', resolved: CONNECTED }];
const BASE = 'user.youeye.bridge-env-base.KEY';

/** The app installed on the old address, with a connection that sets KEY; `disconnect` ends it as the manager does. */
async function connected() {
  const b = box(c);
  await b.install();
  const container = b.primary();
  const environment = loadSource('lib/bridges/environment.ts', (name) => name === '../incus/server' ? { incusRequest: b.incus.incusRequest } : {});
  await (await environment.prepareConnectionEnvironment(container, true, mappings)).apply();
  const config = () => b.incus.instances.get(container)!.config;
  assert.equal(config()['environment.KEY'], CONNECTED);
  assert.equal(config()[BASE], '"https://app.old.example/x"');
  return { b, container, config,
    disconnect: async () => (await environment.prepareConnectionEnvironment(container, true, mappings, new Map())).apply() };
}

test('an address change keeps the connection\'s value; the disconnect after it gives the app its own on the new address', async () => {
  const f = await connected();
  await f.b.rename(c.oldDomain, c.newDomain, c.newSite);
  assert.equal(f.config()['environment.KEY'], CONNECTED);
  assert.equal(f.config()['environment.APP_URL'], 'https://app.new.example', 'its other values follow as before');
  await f.disconnect();
  assert.equal(f.config()['environment.KEY'], 'https://app.new.example/x');
  assert.ok(!f.config()[BASE]);
});

test('the same for an app whose installed manifest is gone', async () => {
  const f = await connected();
  // Its credentials' templates are not there either: an app with a chosen sign-in refuses the change instead.
  f.b.meta.credentials = [];
  await f.b.rename(c.oldDomain, c.newDomain, c.newSite, { manifestGone: true });
  assert.equal(f.config()['environment.KEY'], CONNECTED);
  assert.equal(f.config()['environment.APP_URL'], 'https://app.new.example');
  await f.disconnect();
  assert.equal(f.config()['environment.KEY'], 'https://app.new.example/x');
});

test('every settings write goes under a connection\'s value, and counts as held there', async () => {
  const f = await connected();
  const propagation = loadSource('lib/market/propagation.ts', (name) => name === '@/lib/incus/server' ? { incusRequest: f.b.incus.incusRequest } : {});
  const own = { 'environment.KEY': 'https://app.new.example/x', 'environment.SITE': 'Cabin' };
  assert.equal(await propagation.writeContainerEnvironment(f.container, own), true);
  assert.equal(f.config()['environment.KEY'], CONNECTED);
  assert.equal(f.config()[BASE], '"https://app.new.example/x"');
  assert.equal(f.config()['environment.SITE'], 'Cabin');
  assert.equal(await propagation.writeContainerEnvironment(f.container, own), false, 'the second write finds it held');
  await f.disconnect();
  assert.equal(f.config()['environment.KEY'], 'https://app.new.example/x');
});

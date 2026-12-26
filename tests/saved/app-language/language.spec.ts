/**
 * A language change in Settings reaches every app value that uses the box language (control-panel/src/lib/reconfigure/
 * index.ts `applyLanguageToApp`, run by lib/language/service.ts): a config file (SearXNG's settings.yml
 * `default_lang`), values that mix it with the app's own (`${app.url}/?lang=…`, a secret), sidecars and native apps,
 * rendered whole as the address change renders them, each changed container restarted once. cases.md beside this
 * file names what each test holds.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { box, holdsCurrentNames, type Case } from '../../../control-panel/tests/fixtures/rename-box';

const PENDING = 'user.youeye.env-restart-pending';
const base: Case = { oldDomain: 'first.test', newDomain: 'next.test', oldSite: 'Home', newSite: 'Home', password: 'pw-unrelated',
  username: 'owner@example.com', sso: 'on', native: false, subdomain: 'demo' };
/** SearXNG's shape: the language in a setup file beside a secret, and values that mix it with the app's own. */
const withLanguage: Case = { ...base,
  env: { LANG_MIX: '${app.url}/?lang=${platform.locale}', SECRET_LANG: '${secret.password}:${platform.locale}', LANG_ONLY: '${platform.locale}' },
  file: ['search:', '  default_lang: "${platform.locale}"'] };

/** Installed with English; `running`: the owner runs it (every container Running). */
async function installed(c: Case, running = true) {
  const b = box(c);
  await b.install();
  if (running) {
    b.meta.desiredState = 'running';
    for (const { containerName } of b.meta.containers) b.incus.instances.get(containerName)!.status = 'Running';
  }
  return b;
}

const envOf = (b: ReturnType<typeof box>, containerName: string) => {
  const native = b.meta.containers.find(container => container.containerName === containerName)!.type === 'lxd';
  if (!native) return b.incus.instances.get(containerName)!.config;
  return Object.fromEntries((b.files.get(`${containerName}:/etc/${containerName}.env`) ?? '').split('\n').filter(Boolean)
    .map(line => [`environment.${line.slice(0, line.indexOf('='))}`, line.slice(line.indexOf('=') + 1)]));
};
const owesRestart = (b: ReturnType<typeof box>) => b.meta.containers
  .filter(({ containerName }) => b.incus.instances.get(containerName)!.config[PENDING] === '1').map(({ containerName }) => containerName);

test('a language change reaches a setup file and values that mix it with the app\'s own, the rest of them unchanged', async () => {
  for (const native of [false, true]) {
    const c = { ...withLanguage, native };
    const b = await installed(c);
    const before = b.state();
    assert.equal(await b.language('de'), true);
    await holdsCurrentNames(b, c, c.oldDomain, `de (${native ? 'native' : 'OCI'})`);
    for (const { containerName } of b.meta.containers) {
      const env = envOf(b, containerName);
      assert.equal(env['environment.LANG_MIX'], 'https://demo.first.test/?lang=de', `${containerName}: the address part stays`);
      assert.equal(env['environment.SECRET_LANG'], 'pw-unrelated:de', `${containerName}: the secret part stays`);
      assert.equal(env['environment.LANG_ONLY'], 'de');
    }
    const file = b.state().file;
    assert.match(file, /^ {2}default_lang: "de"$/m, 'the setup file holds the new language');
    assert.equal(file.replace('default_lang: "de"', 'default_lang: "en"'), before.file, 'nothing else in the file changed');
    // Every other value as installed.
    for (const [name, env] of Object.entries(b.state().env)) {
      for (const [key, value] of Object.entries(before.env[name])) {
        if (!key.startsWith('LANG_') && key !== 'SECRET_LANG') assert.equal(env[key], value, `${name}: ${key} unchanged`);
      }
    }
    // Each container restarted once, none left owing a restart.
    for (const { containerName } of b.meta.containers) {
      assert.deepEqual(b.restarts.filter(line => line.endsWith(`:${containerName}`)), [`stop:${containerName}`, `start:${containerName}`]);
    }
    assert.deepEqual(owesRestart(b), []);

    // The same language again: nothing written, nothing restarted.
    b.restarts.length = 0;
    const de = b.state();
    assert.equal(await b.language('de'), false);
    assert.deepEqual(b.restarts, []);
    assert.deepEqual(b.state(), de);

    // And back: exactly as installed.
    assert.equal(await b.language('en'), true);
    assert.deepEqual(b.state(), before, 'back to English: as installed');
  }
});

test('a value a connection sets: the app keeps it, its own under it follows the language, and the same language again does nothing', async () => {
  const b = await installed(withLanguage);
  const config = b.incus.instances.get(b.primary())!.config;
  config['user.youeye.bridge-env-base.LANG_MIX'] = JSON.stringify(config['environment.LANG_MIX']);
  config['environment.LANG_MIX'] = 'http://10.20.2.2:8080';
  assert.equal(await b.language('de'), true);
  const now = () => b.incus.instances.get(b.primary())!.config;
  assert.equal(now()['environment.LANG_MIX'], 'http://10.20.2.2:8080');
  assert.equal(now()['user.youeye.bridge-env-base.LANG_MIX'], '"https://demo.first.test/?lang=de"');
  b.restarts.length = 0;
  assert.equal(await b.language('de'), false);
  assert.deepEqual(b.restarts, []);
});

test('only the containers whose values or files changed are restarted', async () => {
  // The language only in the app's own container's setup file: its worker keeps running.
  const c = { ...base, file: ['default_lang: "${platform.locale}"'] };
  const b = await installed(c);
  assert.equal(await b.language('fr'), true);
  assert.deepEqual(b.restarts, [`stop:${b.primary()}`, `start:${b.primary()}`]);
  assert.match(b.state().file, /^default_lang: "fr"$/m);
  assert.equal(b.modes.get(`${b.primary()}:/config/app.yaml`), '0644', 'the file\'s mode checked after the start, as an update does');
  await holdsCurrentNames(b, c, c.oldDomain, 'fr');
});

test('the platform\'s YOUEYE_LOCALE rides on a container that is restarted anyway, never one that owes nothing; a manifest\'s own value stays', async () => {
  // The language only in the primary's file: the primary is restarted, the worker is not.
  const c = { ...base, file: ['default_lang: "${platform.locale}"'] };
  const b = await installed(c);
  for (const { containerName } of b.meta.containers) b.incus.instances.get(containerName)!.config['environment.YOUEYE_LOCALE'] = 'en';
  const worker = b.meta.containers.find(({ containerName }) => containerName !== b.primary())!.containerName;
  assert.equal(await b.language('fr'), true);
  assert.equal(envOf(b, b.primary())['environment.YOUEYE_LOCALE'], 'fr');
  assert.equal(envOf(b, worker)['environment.YOUEYE_LOCALE'], 'en', 'the worker is not restarted for it alone');
  assert.deepEqual(b.restarts, [`stop:${b.primary()}`, `start:${b.primary()}`]);
  assert.deepEqual(owesRestart(b), []);

  // A native app holds the platform variables in its instance config, not its env file: neither is written for it.
  const n = await installed({ ...withLanguage, native: true });
  n.incus.instances.get(n.primary())!.config['environment.YOUEYE_LOCALE'] = 'en';
  assert.equal(await n.language('de'), true);
  assert.equal(n.incus.instances.get(n.primary())!.config['environment.YOUEYE_LOCALE'], 'en');
  assert.doesNotMatch(n.files.get(`${n.primary()}:/etc/${n.primary()}.env`)!, /YOUEYE_LOCALE/);

  // An app that declares YOUEYE_LOCALE itself keeps its own value.
  const own = { ...withLanguage, env: { ...withLanguage.env, YOUEYE_LOCALE: 'app-own' } };
  const o = await installed(own);
  assert.equal(envOf(o, o.primary())['environment.YOUEYE_LOCALE'], 'app-own');
  assert.equal(await o.language('de'), true);
  assert.equal(envOf(o, o.primary())['environment.YOUEYE_LOCALE'], 'app-own');
});

test('an app that does not use the language is neither written nor restarted', async () => {
  const b = await installed(base);
  const before = b.state();
  const writes = b.incus.log.length;
  assert.equal(await b.language('de'), false);
  assert.deepEqual(b.restarts, []);
  assert.deepEqual(b.state(), before);
  assert.equal(b.incus.log.length, writes);
});

test('a stopped app gets the new language for its next start, with no restart owed', async () => {
  const b = await installed(withLanguage, false);
  assert.equal(await b.language('es'), true);
  assert.deepEqual(b.restarts, []);
  assert.equal(b.modes.size, 0, 'no mode check in a container that does not run');
  assert.deepEqual(owesRestart(b), []);
  assert.equal(envOf(b, b.primary())['environment.LANG_MIX'], 'https://demo.first.test/?lang=es');
  assert.match(b.state().file, /default_lang: "es"/);
});

test('a write that failed is finished by the retry: the values it wrote still owe their restart', async () => {
  const b = await installed(withLanguage);
  b.refuse.fileOf = b.primary();
  await assert.rejects(b.language('de'), /test file write refused/);
  assert.deepEqual(b.restarts, [], 'nothing restarted on half a change');
  b.refuse.fileOf = '';
  assert.equal(await b.language('de'), true);
  await holdsCurrentNames(b, withLanguage, withLanguage.oldDomain, 'retried');
  assert.deepEqual(owesRestart(b), []);
  for (const { containerName } of b.meta.containers) {
    assert.deepEqual(b.restarts.filter(line => line.endsWith(`:${containerName}`)), [`stop:${containerName}`, `start:${containerName}`]);
  }
});

test('a restart that failed halfway starts again what it stopped, and the retry finishes it: never taken for done while down', async () => {
  const b = await installed(withLanguage);
  b.refuse.startOnceOf = b.primary();
  await assert.rejects(b.language('de'), /test start of app-demo-main refused/);
  for (const { containerName } of b.meta.containers) {
    assert.equal(b.incus.instances.get(containerName)!.status, 'Running', `${containerName} runs again after the failure`);
  }
  assert.ok(owesRestart(b).includes(b.primary()), 'the container whose start failed still owes its restart');
  b.restarts.length = 0;
  assert.equal(await b.language('de'), true);
  for (const containerName of owesRestart(b)) assert.fail(`${containerName} still owes a restart`);
  assert.ok(b.restarts.includes(`start:${b.primary()}`), 'restarted by the retry');
  await holdsCurrentNames(b, withLanguage, withLanguage.oldDomain, 'restart retried');
});

test('a restart whose later start failed owes it again for every container: the retry checks the files of one that started', async () => {
  const b = await installed(withLanguage);
  // Find the start order, then refuse the last start: the ones before it started (their marks cleared at the start).
  const order = await (async () => {
    const probe = await installed(withLanguage);
    await probe.language('de');
    return probe.restarts.filter(line => line.startsWith('start:')).map(line => line.slice('start:'.length));
  })();
  assert.equal(order.length, 2);
  b.refuse.startOnceOf = order[1];
  await assert.rejects(b.language('de'), new RegExp(`test start of ${order[1]} refused`));
  assert.deepEqual(owesRestart(b).sort(), [...order].sort(), 'both owe it again');
  b.modes.clear();
  b.restarts.length = 0;
  assert.equal(await b.language('de'), true);
  assert.deepEqual(owesRestart(b), []);
  assert.equal(b.modes.get(`${b.primary()}:/config/app.yaml`), '0644', 'the primary\'s file checked by the retry');
});

test('a container that could not be started again is reported, not taken for done while it is down', async () => {
  const b = await installed(withLanguage);
  b.refuse.startOf = b.primary();
  await assert.rejects(b.language('de'), new RegExp(`${b.primary()} could not be started again`));
  assert.equal(b.incus.instances.get(b.primary())!.status, 'Stopped');
  // The retry: everything written already; the primary is down and owes its restart: reported, its mark kept.
  await assert.rejects(b.language('de'), new RegExp(`${b.primary()} is stopped \\(an earlier restart could not start it again\\)`));
  assert.ok(owesRestart(b).includes(b.primary()));
  assert.ok(!b.restarts.some(line => line === `start:${b.primary()}`), 'never started by the language change');

  // The owner starts the app (its restart marks cleared): the same language again finds nothing owed. Later a repair
  // stops the primary while the app runs, and a new language reaches it: done, not reported down from before.
  b.refuse.startOf = '';
  b.incus.instances.get(b.primary())!.status = 'Running';
  for (const { containerName } of b.meta.containers) delete b.incus.instances.get(containerName)!.config[PENDING];
  assert.equal(await b.language('de'), false);
  b.incus.instances.get(b.primary())!.status = 'Stopped';
  assert.equal(await b.language('fr'), true);
  assert.equal(b.incus.instances.get(b.primary())!.status, 'Stopped');
  assert.equal(envOf(b, b.primary())['environment.LANG_ONLY'], 'fr');
});

test('a container stopped by something else while a write failed is not reported down by the retry', async () => {
  // Stopped by a repair while the app runs; the first try writes it, then a file write fails before the restart.
  const b = await installed(withLanguage);
  const sidecar = b.meta.containers.find(({ containerName }) => containerName !== b.primary())!.containerName;
  b.incus.instances.get(sidecar)!.status = 'Stopped';
  b.refuse.fileOf = b.primary();
  await assert.rejects(b.language('de'), /test file write refused/);
  b.refuse.fileOf = '';
  assert.equal(await b.language('de'), true, 'done: the stopped sidecar reads it at its next start');
  assert.equal(b.incus.instances.get(sidecar)!.status, 'Stopped');
  assert.deepEqual(owesRestart(b), []);
});

test('a stopped container of an app that runs is never started by a language change: it reads the values at its next start', async () => {
  // Stopped by something else (a repair, a rollback, the box's own network check): not the language change's to start.
  const b = await installed(withLanguage);
  const sidecar = b.meta.containers.find(({ containerName }) => containerName !== b.primary())!.containerName;
  b.incus.instances.get(sidecar)!.status = 'Stopped';
  assert.equal(await b.language('de'), true);
  assert.equal(b.incus.instances.get(sidecar)!.status, 'Stopped', 'left stopped');
  assert.ok(!b.restarts.some(line => line.endsWith(`:${sidecar}`)), 'neither stopped nor started');
  assert.deepEqual(b.restarts, [`stop:${b.primary()}`, `start:${b.primary()}`]);
  assert.equal(envOf(b, sidecar)['environment.LANG_ONLY'], 'de', 'its values written for its next start');
  assert.deepEqual(owesRestart(b), []);
  // Nothing to write and nothing running that owes a restart: nothing done.
  b.restarts.length = 0;
  assert.equal(await b.language('de'), false);
  assert.deepEqual(b.restarts, []);
});

test('the language the change was given is rendered, also before the box\'s settings hold it', async () => {
  const b = await installed(withLanguage);
  assert.equal(b.settings.language, 'en');
  assert.equal(await b.language('de', { saved: false }), true);
  assert.equal(b.settings.language, 'en', 'the settings left as they were');
  assert.match(b.state().file, /^ {2}default_lang: "de"$/m);
  assert.equal(envOf(b, b.primary())['environment.LANG_MIX'], 'https://demo.first.test/?lang=de');
});

test('a file whose mode check failed after the start owes its restart again: the retry checks it once more', async () => {
  const b = await installed(withLanguage);
  b.refuse.modeOf = b.primary();
  await assert.rejects(b.language('de'), /permissions could not be applied/);
  assert.deepEqual(owesRestart(b), [b.primary()], 'the check is owed again');
  b.refuse.modeOf = '';
  b.restarts.length = 0;
  assert.equal(await b.language('de'), true, 'the retry is not taken for done');
  assert.deepEqual(b.restarts, [`stop:${b.primary()}`, `start:${b.primary()}`]);
  assert.equal(b.modes.get(`${b.primary()}:/config/app.yaml`), '0644');
  assert.deepEqual(owesRestart(b), []);
});

test('a native app whose environment file cannot be read is refused, never written as if it were empty', async () => {
  const c = { ...withLanguage, native: true };
  const b = await installed(c);
  const env = `${b.primary()}:/etc/${b.primary()}.env`;
  const before = b.files.get(env)!;
  b.files.delete(env);
  await assert.rejects(b.language('de'), /its environment file could not be read/);
  assert.equal(b.files.get(env), undefined, 'nothing written over it');
  assert.deepEqual(b.restarts, []);
  b.files.set(env, before);
  assert.equal(await b.language('de'), true);
  await holdsCurrentNames(b, c, c.oldDomain, 'native, read again');
});

test('an address change after a language change keeps the language, and the language change after it the address', async () => {
  const b = await installed(withLanguage, false);
  await b.language('de');
  await b.rename(base.oldDomain, base.newDomain, base.newSite);
  await holdsCurrentNames(b, withLanguage, base.newDomain, 'renamed in German');
  assert.equal(envOf(b, b.primary())['environment.LANG_MIX'], 'https://demo.next.test/?lang=de');
  await b.language('fr');
  await holdsCurrentNames(b, withLanguage, base.newDomain, 'French after the rename');
});

test('an app an address change has not reached yet is refused, not rendered on the old address', async () => {
  const b = await installed(withLanguage, false);
  b.settings.domain = base.newDomain; // The box's settings moved; the app's record still holds the old address.
  const before = b.state();
  await assert.rejects(b.language('de'), /an address change has not reached this app yet/);
  assert.deepEqual(b.state(), before);
});

test('0.11 range review: an app whose install stopped is named as not finished, never as still being installed', async () => {
  const b = await installed(withLanguage, false);
  const before = b.state();
  // An interrupted restore keeps its `installing` record; no install runs.
  b.meta.lifecycleState = 'installing';
  await assert.rejects(b.language('de'), (error: Error) => {
    assert.match(error.message, /^its install did not finish; finish or remove the app/);
    return true;
  });
  // An install that runs: still being installed, and told apart (the language change owes it and tries it again).
  b.installing.push('demo');
  await assert.rejects(b.language('de'), (error: Error) => {
    assert.equal(error.message, 'it is still being installed');
    assert.equal(error.name, 'AppInstallRunningError');
    return true;
  });
  assert.deepEqual(b.state(), before, 'nothing written');
});

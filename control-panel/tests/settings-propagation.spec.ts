import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { containerOrder, fakeIncus, loadSnapshot, loadSource } from './fixtures/update-provider-harness';
import * as variables from '../src/lib/market/variables';

const PENDING = 'user.youeye.env-restart-pending';

const apps = [
  { appId: 'memos', manifestDigest: 'sha256:memos', containers: [
    { name: 'main', containerName: 'app-memos', primary: true },
    { name: 'db', containerName: 'app-memos-db', role: 'database' },
  ] },
  { appId: 'notes', manifestDigest: 'sha256:notes', containers: [{ name: 'main', containerName: 'app-notes', primary: true }] },
];

function load(platform = { siteName: 'Home', timezone: 'UTC', locale: 'en', version: '0.6.13' },
  manifests: Record<string, unknown> = {}) {
  const incus = fakeIncus();
  incus.addInstance('app-memos', 'Running');
  incus.addInstance('app-memos-db', 'Running');
  incus.addInstance('app-notes', 'Stopped');
  const locks: string[] = [];
  const interrupt = { on: false };
  /** Containers whose mark can't be cleared: Incus refuses the PATCH that unsets it. */
  const unclearable = new Set<string>();
  /** Apps whose lock another operation holds. */
  const busy = new Set<string>();
  const snapshot = loadSnapshot(incus);
  const stubs: Record<string, unknown> = {
    '@/lib/incus/server': { incusRequest: async (method: string, url: string, body?: { config?: Record<string, string> }) => {
      const name = decodeURIComponent(url.split('/')[3] ?? '');
      if (method === 'PATCH' && body?.config?.[PENDING] === '' && unclearable.has(name)) {
        return { type: 'error', error_code: 500, status_code: 500, error: 'connection reset' };
      }
      return incus.incusRequest(method, url, body);
    } },
    '@/lib/incus/snapshot': { ...snapshot,
      stopContainerOrForce: async (...args: unknown[]) => {
        if (interrupt.on) throw new Error('socket hang up');
        return snapshot.stopContainerOrForce(...args);
      } },
    '@/lib/apps/container-order': containerOrder(),
    './metadata': { listInstalledApps: async () => apps, listReadableInstalledApps: async () => apps },
    './platform-env': { platformVariables: async () => ({ YOUEYE_SITE_NAME: platform.siteName,
      YOUEYE_TIMEZONE: platform.timezone, YOUEYE_LOCALE: platform.locale, YOUEYE_PLATFORM_VERSION: platform.version }),
    platformRenderContext: async () => ({ domain: 'box.example', version: platform.version, locale: platform.locale,
      timezone: platform.timezone, site_name: platform.siteName }) },
    './variables': variables,
    './frozen-manifest': { readInstalledAppManifest: async (appId: string) => manifests[appId] ?? ({ capabilities: { smtp: appId === 'memos' } }) },
    './update-admission': { withAppLifecycle: async (appId: string, work: () => unknown) => {
      if (busy.has(appId)) throw Object.assign(new Error('App update executor lock is busy'), { name: 'AppUpdateExecutorLockBusyError' });
      locks.push(appId);
      return work();
    } },
    '@/lib/incus/readiness': { waitForIncusReady: async () => undefined },
    '@/lib/settings': { settingsService: { getAll: async () => ({ smtpHost: 'mail.example', smtpPort: 587, smtpFrom: 'box@example' }) } },
    '@/lib/smtp/secrets': { readSmtpPassword: async () => 'secret' },
  };
  const propagation = loadSource('lib/market/propagation.ts', name => stubs[name] ?? {});
  return { incus, locks, platform, propagation, interrupt, unclearable, busy };
}

test('a platform variable the manifest declares for a container keeps the app value there; the other containers get it', async () => {
  const f = load(undefined, {
    memos: { containers: [{ name: 'main', primary: true, environment: { YOUEYE_LOCALE: 'de' } }, { name: 'db', environment: {} }],
      env_mapping: { YOUEYE_SITE_NAME: '${platform.site_name}' } },
  });
  f.incus.instances.get('app-memos')!.config['environment.YOUEYE_LOCALE'] = 'de';
  f.incus.instances.get('app-memos')!.config['environment.YOUEYE_SITE_NAME'] = 'Home';
  let result = await f.propagation.propagateSettingsToApps();
  assert.deepEqual(result.appsFailed, []);
  const main = f.incus.instances.get('app-memos')!.config;
  const db = f.incus.instances.get('app-memos-db')!.config;
  assert.equal(main['environment.YOUEYE_LOCALE'], 'de');
  assert.equal(main['environment.YOUEYE_TIMEZONE'], 'UTC');
  assert.equal(db['environment.YOUEYE_LOCALE'], 'en');
  // The app's own value is not a difference: a settings change of another value restarts it once, then not again.
  f.platform.locale = 'fr';
  f.incus.log.length = 0;
  result = await f.propagation.propagateSettingsToApps();
  assert.deepEqual(result.appsUpdated, ['memos', 'notes']);
  assert.equal(f.incus.instances.get('app-memos')!.config['environment.YOUEYE_LOCALE'], 'de');
  assert.equal(f.incus.instances.get('app-memos-db')!.config['environment.YOUEYE_LOCALE'], 'fr');
  result = await f.propagation.propagateSettingsToApps();
  assert.deepEqual(result.appsUpdated, []);
});

test('a domain change keeps a platform variable the manifest declares, and the propagation after it restarts nothing', async () => {
  const f = load(undefined, {
    memos: { containers: [{ name: 'main', primary: true, environment: { YOUEYE_LOCALE: 'de' } }, { name: 'db', environment: {} }] },
  });
  f.incus.instances.get('app-memos')!.config['environment.YOUEYE_LOCALE'] = 'de';
  // Step 11: each container of each app gets its own keys before the app's own restart.
  const env = await f.propagation.platformEnvironment();
  for (const app of apps) {
    const forContainer = await f.propagation.platformEnvironmentFor(app, env);
    for (const { containerName } of app.containers) {
      await f.propagation.writeContainerEnvironment(containerName, forContainer(containerName));
      await f.propagation.clearEnvRestartPending(containerName);
    }
  }
  assert.equal(f.incus.instances.get('app-memos')!.config['environment.YOUEYE_LOCALE'], 'de', 'the app keeps its value');
  assert.equal(f.incus.instances.get('app-memos')!.config['environment.YOUEYE_SITE_NAME'], 'Home');
  assert.equal(f.incus.instances.get('app-memos-db')!.config['environment.YOUEYE_LOCALE'], 'en');
  // Step 11c: everything is in place, so no app is written or restarted, and the value stays.
  f.incus.log.length = 0;
  assert.deepEqual(await f.propagation.propagateSettingsToApps(), { appsUpdated: [], appsFailed: [], errors: [] });
  assert.deepEqual(f.incus.log, []);
  assert.equal(f.incus.instances.get('app-memos')!.config['environment.YOUEYE_LOCALE'], 'de');
});

test('platform settings are written once: the first run restarts what runs in app order, the next changes nothing', async () => {
  const f = load();
  let result = await f.propagation.propagateSettingsToApps();
  assert.deepEqual(result, { appsUpdated: ['memos', 'notes'], appsFailed: [], errors: [] });
  // The app is stopped main first and started database first; a stopped app is written, not started.
  // Each write marks its container as waiting for a restart; the mark goes once the container is stopped.
  assert.deepEqual(f.incus.log, [
    'patch:app-memos', 'patch:app-memos-db', 'stop:app-memos:60', 'patch:app-memos', 'stop:app-memos-db:120',
    'patch:app-memos-db', 'start:app-memos-db', 'start:app-memos', 'patch:app-notes', 'patch:app-notes',
  ]);
  for (const name of ['app-memos', 'app-memos-db', 'app-notes']) assert.notEqual(f.incus.instances.get(name)!.config[PENDING], '1');
  assert.equal(f.incus.instances.get('app-notes')!.config['environment.YOUEYE_SITE_NAME'], 'Home');
  assert.equal(f.incus.instances.get('app-notes')!.status, 'Stopped');

  // Nothing changed: no app is locked, written or restarted.
  f.incus.log.length = 0; f.locks.length = 0;
  result = await f.propagation.propagateSettingsToApps();
  assert.deepEqual(result, { appsUpdated: [], appsFailed: [], errors: [] });
  assert.deepEqual(f.incus.log, []);
  assert.deepEqual(f.locks, [], 'an unchanged app is not even taken (taking it cancels its pending recovery)');

  // One value changed: every app again.
  f.platform.siteName = 'Cabin';
  result = await f.propagation.propagateSettingsToApps();
  assert.deepEqual(result.appsUpdated, ['memos', 'notes']);
  assert.equal(f.incus.log.filter(entry => entry.startsWith('stop:')).length, 2);
});

test('an app whose containers got the values with another restart is not restarted again; one stale container restarts the app', async () => {
  const f = load();
  // The URL change wrote the platform keys before its own restart of each container.
  const env = await f.propagation.platformEnvironment();
  for (const name of ['app-memos', 'app-memos-db', 'app-notes']) {
    assert.equal(await f.propagation.writeContainerEnvironment(name, env), true);
    assert.equal(f.incus.instances.get(name)!.config[PENDING], '1', 'written with the mark, in one PATCH');
    assert.equal(await f.propagation.writeContainerEnvironment(name, env), false, 'already in place: not written again');
    // ... and the URL change restarted the container.
    await f.propagation.clearEnvRestartPending(name);
  }
  f.incus.log.length = 0;
  assert.deepEqual((await f.propagation.propagateSettingsToApps()).appsUpdated, []);
  assert.deepEqual(f.incus.log, []);

  delete f.incus.instances.get('app-memos-db')!.config['environment.YOUEYE_LOCALE'];
  assert.deepEqual((await f.propagation.propagateSettingsToApps()).appsUpdated, ['memos']);
  assert.deepEqual(f.incus.log, ['patch:app-memos-db', 'stop:app-memos:60', 'stop:app-memos-db:120', 'patch:app-memos-db',
    'start:app-memos-db', 'start:app-memos']);
});

test('a propagation interrupted after the write is finished by the next run', async () => {
  const f = load();
  // The Control Panel dies (or the stop fails) right after the values were written: nothing is restarted.
  f.interrupt.on = true;
  let result = await f.propagation.propagateSettingsToApps();
  assert.deepEqual(result.appsFailed, ['memos']);
  assert.deepEqual(f.incus.log.filter(entry => !entry.startsWith('patch:')), []);
  assert.equal(f.incus.instances.get('app-memos')!.config['environment.YOUEYE_SITE_NAME'], 'Home');
  assert.equal(f.incus.instances.get('app-memos')!.config[PENDING], '1');
  assert.equal(f.incus.instances.get('app-memos-db')!.config[PENDING], '1');

  // The containers hold every value, but still run with the old ones: the next run restarts the app, once.
  f.interrupt.on = false; f.incus.log.length = 0;
  result = await f.propagation.propagateSettingsToApps();
  assert.deepEqual(result, { appsUpdated: ['memos'], appsFailed: [], errors: [] });
  assert.deepEqual(f.incus.log, ['stop:app-memos:60', 'patch:app-memos', 'stop:app-memos-db:120', 'patch:app-memos-db',
    'start:app-memos-db', 'start:app-memos']);
  f.incus.log.length = 0; f.locks.length = 0;
  assert.deepEqual(await f.propagation.propagateSettingsToApps(), { appsUpdated: [], appsFailed: [], errors: [] });
  assert.deepEqual([f.incus.log, f.locks], [[], []]);
});

test('a write whose restart was interrupted half way is finished: the stopped container only loses its mark', async () => {
  const f = load();
  f.interrupt.on = true;
  await f.propagation.propagateSettingsToApps();
  // The main container was stopped by someone else meanwhile; the database still runs with the old values.
  f.incus.instances.get('app-memos')!.status = 'Stopped';
  f.interrupt.on = false; f.incus.log.length = 0;
  assert.deepEqual((await f.propagation.propagateSettingsToApps()).appsUpdated, ['memos']);
  assert.deepEqual(f.incus.log, ['patch:app-memos', 'stop:app-memos-db:120', 'patch:app-memos-db', 'start:app-memos-db']);
  assert.equal(f.incus.instances.get('app-memos')!.status, 'Stopped', 'a stopped container is not started');
});

test('a URL change that threw after writing its keys leaves the restart to the next propagation', async () => {
  const f = load();
  const env = await f.propagation.platformEnvironment();
  for (const name of ['app-memos', 'app-memos-db', 'app-notes']) await f.propagation.writeContainerEnvironment(name, env);
  // No restart followed. app-notes is stopped: it only loses its mark.
  f.incus.log.length = 0;
  assert.deepEqual((await f.propagation.propagateSettingsToApps()).appsUpdated, ['memos', 'notes']);
  assert.deepEqual(f.incus.log, ['stop:app-memos:60', 'patch:app-memos', 'stop:app-memos-db:120', 'patch:app-memos-db',
    'start:app-memos-db', 'start:app-memos', 'patch:app-notes']);
});

test("a mark only a Frozen container keeps restarts nothing: the app's other containers are left alone", async () => {
  const f = load();
  const env = await f.propagation.platformEnvironment();
  for (const name of ['app-memos', 'app-memos-db', 'app-notes']) await f.propagation.writeContainerEnvironment(name, env);
  await f.propagation.clearEnvRestartPending('app-memos');
  await f.propagation.clearEnvRestartPending('app-notes');
  f.incus.instances.get('app-memos-db')!.status = 'Frozen';
  for (let run = 0; run < 2; run++) {
    f.incus.log.length = 0;
    assert.deepEqual(await f.propagation.propagateSettingsToApps(), { appsUpdated: [], appsFailed: [], errors: [] });
    assert.deepEqual(f.incus.log, [], 'app-memos is not restarted again for its frozen database');
  }
  assert.equal(f.incus.instances.get('app-memos-db')!.config[PENDING], '1', 'the frozen container keeps its mark');

  // Once it runs again, the next propagation restarts the app and clears the mark.
  f.incus.instances.get('app-memos-db')!.status = 'Running';
  assert.deepEqual((await f.propagation.propagateSettingsToApps()).appsUpdated, ['memos']);
  assert.deepEqual(f.incus.log, ['stop:app-memos:60', 'stop:app-memos-db:120', 'patch:app-memos-db', 'start:app-memos-db',
    'start:app-memos']);
  assert.notEqual(f.incus.instances.get('app-memos-db')!.config[PENDING], '1');
});

test('a mark that cannot be cleared does not leave the stopped containers stopped', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const f = load();
  f.unclearable.add('app-memos');
  assert.deepEqual(await f.propagation.propagateSettingsToApps(), { appsUpdated: ['memos', 'notes'], appsFailed: [], errors: [] });
  assert.deepEqual(f.incus.log.filter(entry => !entry.startsWith('patch:')), ['stop:app-memos:60', 'stop:app-memos-db:120',
    'start:app-memos-db', 'start:app-memos']);
  assert.equal(f.incus.instances.get('app-memos')!.status, 'Running');
  assert.equal(f.incus.instances.get('app-memos')!.config[PENDING], '1', 'it costs one more restart at the next run');
  assert.ok(warn.mock.calls.some(call => /memos: restart mark not cleared on app-memos/.test(String(call.arguments[0]))));
});

test("the owner's start clears the mark of what it starts, and a restart of every container", async () => {
  const f = load();
  const env = await f.propagation.platformEnvironment();
  f.incus.instances.get('app-memos-db')!.status = 'Stopped';
  for (const name of ['app-memos', 'app-memos-db']) await f.propagation.writeContainerEnvironment(name, env);
  const meta = { appId: 'memos', containers: apps[0].containers };
  const stubs: Record<string, unknown> = {
    '@/lib/incus/server': { incusRequest: f.incus.incusRequest },
    '@/lib/incus/snapshot': loadSnapshot(f.incus),
    '@/lib/market/metadata': { readInstallMetadata: async () => meta, saveInstallMetadata: async () => {} },
    './container-order': containerOrder(),
    '@/lib/pointer/managed-apps': {},
    '@/lib/ui/app-status': { pushAppRuntimeStatusToUI: async () => true },
    crypto: await import('node:crypto'),
    '@/lib/market/update-admission': { withAppLifecycle: async (_appId: string, work: () => unknown) => work() },
    './app-reconciler': { appReconciler: () => ({ resetCrashLoop() {} }) },
    '@/lib/market/propagation': f.propagation,
    '@/lib/bridges/manager': { refreshConnectionGrants: async () => {} },
  };
  const lifecycle = loadSource('lib/apps/lifecycle.ts', name => stubs[name] ?? {});
  await lifecycle.controlInstalledApp('memos', 'start', 'owner');
  // app-memos already ran: its process still has the old values, so it keeps its mark.
  assert.equal(f.incus.instances.get('app-memos')!.config[PENDING], '1');
  assert.notEqual(f.incus.instances.get('app-memos-db')!.config[PENDING], '1');
  await lifecycle.controlInstalledApp('memos', 'restart', 'owner');
  assert.notEqual(f.incus.instances.get('app-memos')!.config[PENDING], '1');
  f.incus.log.length = 0;
  assert.deepEqual(await f.propagation.propagateSettingsToApps(), { appsUpdated: ['notes'], appsFailed: [], errors: [] });
  assert.ok(!f.incus.log.some(entry => entry.includes('app-memos')), 'nothing is owed to memos any more');
});

test('SMTP settings restart only apps that use them, and only when a value changed', async () => {
  const f = load();
  assert.deepEqual((await f.propagation.propagateSmtpToApps()).appsUpdated, ['memos']);
  assert.equal(f.incus.instances.get('app-memos')!.config['environment.SMTP_HOST'], 'mail.example');
  f.incus.log.length = 0;
  assert.deepEqual((await f.propagation.propagateSmtpToApps()).appsUpdated, []);
  assert.deepEqual(f.incus.log, []);
});

test('a URL change writes the platform keys before its own restart of each app', () => {
  const source = readFileSync(join(import.meta.dirname, '../src/lib/reconfigure/index.ts'), 'utf8');
  const locked = source.slice(source.indexOf('async function updateInstalledAppLocked('), source.indexOf('// 4. Persist the new domain'));
  const write = locked.indexOf('writeContainerEnvironment(containerName, platformEnvFor(containerName))');
  assert.ok(write > 0 && write < locked.indexOf('restartContainerAndWait('), 'written before the restart');
  // Each container gets the keys its manifest does not declare, as the propagation step after it does.
  const filter = locked.indexOf("platformEnvFor = await (await import('@/lib/market/propagation')).platformEnvironmentFor(meta, platformEnv);");
  assert.ok(filter > 0 && filter < write, 'filtered per container before the write');
  assert.ok(!/writeContainerEnvironment\(containerName, platformEnv\)/.test(locked), 'never the unfiltered keys');
  // The domain keys are written with the restart mark in one PATCH; an env file change marks too; each container's
  // restart (or, for a stopped app, its being stopped) clears it.
  assert.match(source, /config: \{ \.\.\.updates, \[ENV_RESTART_PENDING\]: '1' \} \}/);
  assert.match(locked, /await updateContainerEnvFile\(containerName, oldDomain, newDomain, identityOrigins, async \(\) => \{\s+const \{ markEnvRestartPending \}[^\n]*\n\s+await markEnvRestartPending\(containerName\);/);
  assert.match(locked, /await restartContainerAndWait\(container\.containerName, [^\n]*\n\s+await envRestartDone\(appId, container\.containerName\);/);
  assert.match(locked, /if \(await containerState\(containerName\) === 'Stopped'\) await envRestartDone\(appId, containerName\);/);
  assert.match(source, /platformEnv = await \(await import\('@\/lib\/market\/propagation'\)\)\.platformEnvironment\(\);/);
  assert.match(source, /req\.installedManifests\?\.get\(app\.appId\), platformEnv\);/);
});

test('a URL change marks a container before it rewrites its env file; a mark that fails leaves the file as it was', async () => {
  const files: Record<string, string> = { 'app-notes': 'APP_URL=https://notes.old.test\n' };
  const log: string[] = [];
  const execShell = async (container: string, command: string) => {
    if (command.startsWith('cat ')) return { exitCode: 0, stdout: files[container], stderr: '' };
    const encoded = /echo '([^']*)'/.exec(command)![1];
    files[container] = Buffer.from(encoded, 'base64').toString();
    log.push(`write:${container}`);
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  const stubs: Record<string, unknown> = {
    '@/lib/incus/server': { execShell, incusRequest: async () => ({ type: 'sync', metadata: {} }) },
    './urls': loadSource('lib/reconfigure/urls.ts', () => ({})),
  };
  const reconfigure = loadSource('lib/reconfigure/index.ts', name => stubs[name] ?? {});
  let fail = true;
  const mark = async () => {
    log.push('mark:app-notes');
    if (fail) throw new Error('Incus is not answering');
  };
  await assert.rejects(reconfigure.updateContainerEnvFile('app-notes', 'old.test', 'new.test', undefined, mark), /not answering/);
  assert.deepEqual(log, ['mark:app-notes']);
  assert.equal(files['app-notes'], 'APP_URL=https://notes.old.test\n', 'unchanged without its mark');
  fail = false; log.length = 0;
  assert.equal(await reconfigure.updateContainerEnvFile('app-notes', 'old.test', 'new.test', undefined, mark), true);
  assert.deepEqual(log, ['mark:app-notes', 'write:app-notes']);
  assert.equal(files['app-notes'], 'APP_URL=https://notes.new.test\n');
});

test('an app with a chosen sign-in leaves its URL change retryable when the frozen manifest cannot be read', () => {
  const source = readFileSync(join(import.meta.dirname, '../src/lib/reconfigure/index.ts'), 'utf8');
  const locked = source.slice(source.indexOf('async function updateInstalledAppLocked('));
  const refusal = locked.indexOf('if (!manifest && meta.credentials?.some(entry => entry.choose))');
  assert.ok(refusal >= 0);
  assert.ok(refusal < locked.indexOf('await updateContainerEnvFile('));
  assert.ok(refusal < locked.indexOf('await updateContainerEnvConfig('));
  assert.match(locked.slice(refusal, refusal + 220), /throw new Error/);
  assert.match(source, /if \(failures.length\) throw new Error\(`App URL updates failed:[^\n]+Retry the same URL change/);
});

// The rename of an app's values, files and sign-in: rename-render.spec.ts.

// ─── The box's time zone ──────────────────────────────────

/** memos maps the zone into its app (`TZ`, `APP_TIMEZONE`) and its database sidecar; notes declares YOUEYE_TIMEZONE itself. */
const zoneManifests = () => ({
  memos: {
    env_mapping: { TZ: '${platform.timezone}', APP_TIMEZONE: '${ platform.timezone }', MEMOS_PORT: '5230' },
    containers: [
      { name: 'main', type: 'oci', primary: true, environment: {} },
      { name: 'db', type: 'oci', environment: { TZ: '${platform.timezone}', PGTZ: 'UTC' } },
    ],
  },
  notes: { env_mapping: { YOUEYE_TIMEZONE: 'Etc/UTC' }, containers: [{ name: 'main', type: 'oci', primary: true, environment: {} }] },
});

test('a zone change reaches the values an app maps from it, with one restart; an app that uses neither is left alone', async () => {
  const f = load(undefined, zoneManifests());
  f.incus.instances.get('app-notes')!.config['environment.YOUEYE_TIMEZONE'] = 'Etc/UTC';
  // As installed: every value holds UTC.
  let result = await f.propagation.propagateTimezoneToApps();
  assert.deepEqual(result, { appsUpdated: ['memos'], appsFailed: [], errors: [] });
  const main = () => f.incus.instances.get('app-memos')!.config;
  const db = () => f.incus.instances.get('app-memos-db')!.config;
  assert.equal(main()['environment.TZ'], 'UTC');
  assert.equal(main()['environment.APP_TIMEZONE'], 'UTC');
  assert.equal(db()['environment.TZ'], 'UTC');

  f.platform.timezone = 'Europe/Prague';
  f.incus.log.length = 0; f.locks.length = 0;
  result = await f.propagation.propagateTimezoneToApps();
  assert.deepEqual(result, { appsUpdated: ['memos'], appsFailed: [], errors: [] });
  assert.equal(main()['environment.TZ'], 'Europe/Prague');
  assert.equal(main()['environment.APP_TIMEZONE'], 'Europe/Prague');
  assert.equal(main()['environment.YOUEYE_TIMEZONE'], 'Europe/Prague');
  assert.equal(db()['environment.TZ'], 'Europe/Prague');
  assert.equal(db()['environment.YOUEYE_TIMEZONE'], 'Europe/Prague');
  // Only the zone: the other platform values and the app's own values are not written.
  assert.equal(main()['environment.YOUEYE_SITE_NAME'], undefined);
  assert.equal(main()['environment.MEMOS_PORT'], undefined);
  assert.equal(db()['environment.PGTZ'], undefined);
  // One restart of the app: each running container stopped once and started once, in app order.
  assert.deepEqual(f.incus.log.filter(entry => !entry.startsWith('patch:')), [
    'stop:app-memos:60', 'stop:app-memos-db:120', 'start:app-memos-db', 'start:app-memos',
  ]);
  // notes keeps its own YOUEYE_TIMEZONE and maps nothing from the zone: not taken, written or restarted.
  assert.deepEqual(f.locks, ['memos']);
  assert.equal(f.incus.instances.get('app-notes')!.config['environment.YOUEYE_TIMEZONE'], 'Etc/UTC');

  // Everything holds the zone now.
  f.incus.log.length = 0;
  assert.deepEqual(await f.propagation.propagateTimezoneToApps(), { appsUpdated: [], appsFailed: [], errors: [] });
  assert.deepEqual(f.incus.log, []);
  const platform = { domain: 'box.example', version: '0.6.13', locale: 'en', timezone: 'Europe/Prague', site_name: 'Home' };
  assert.equal(await f.propagation.appHoldsTimezone(apps[0], platform), true);
  assert.equal(await f.propagation.appHoldsTimezone(apps[0], { ...platform, timezone: 'Asia/Tokyo' }), false);
});

test('only the given apps move; a mixed template keeps its install value; a native app is not restarted for the zone', async () => {
  const manifests: Record<string, unknown> = zoneManifests();
  const memos = zoneManifests().memos as { env_mapping: Record<string, string> };
  memos.env_mapping = { ...memos.env_mapping, LOG_LINE: '${platform.timezone}:${secret.key}',
    // With the version, it would change at every release and restart the app the night after.
    AGENT: '${platform.timezone} v${platform.version}' };
  manifests.memos = memos;
  manifests.notes = { env_mapping: { TZ: '${platform.timezone}' }, containers: [{ name: 'main', type: 'lxd', primary: true, environment: {} }] };
  const f = load({ siteName: 'Home', timezone: 'America/Chicago', locale: 'en', version: '0.6.13' }, manifests);
  f.incus.instances.get('app-memos')!.config['environment.LOG_LINE'] = 'UTC:k3y';
  f.incus.instances.get('app-memos')!.config['environment.AGENT'] = 'UTC v0.6.12';
  const result = await f.propagation.propagateTimezoneToApps([apps[0]]);
  assert.deepEqual(result.appsUpdated, ['memos']);
  assert.equal(f.incus.instances.get('app-memos')!.config['environment.LOG_LINE'], 'UTC:k3y');
  assert.equal(f.incus.instances.get('app-memos')!.config['environment.AGENT'], 'UTC v0.6.12');
  assert.equal(f.incus.instances.get('app-memos')!.config['environment.TZ'], 'America/Chicago');
  assert.equal(f.incus.instances.get('app-notes')!.config['environment.YOUEYE_TIMEZONE'], undefined, 'not given: not moved');
  // The native app's service sees no platform variables: nothing is written and it is not restarted for the zone
  // (install and reconfigure write YOUEYE_TIMEZONE to its instance, as before), and it holds the zone for the night.
  f.incus.log.length = 0;
  assert.deepEqual((await f.propagation.propagateTimezoneToApps()).appsUpdated, []);
  assert.deepEqual(f.incus.log, []);
  assert.equal(f.incus.instances.get('app-notes')!.config['environment.YOUEYE_TIMEZONE'], undefined);
  assert.equal(f.incus.instances.get('app-notes')!.config['environment.TZ'], undefined);
  const platform = { domain: 'box.example', version: '0.6.13', locale: 'en', timezone: 'America/Chicago', site_name: 'Home' };
  assert.equal(await f.propagation.appHoldsTimezone(apps[1], platform), true);
});

test('the settings propagation carries the zone values too, so a later change never leaves them behind', async () => {
  const f = load(undefined, zoneManifests());
  f.platform.timezone = 'Australia/Melbourne';
  const result = await f.propagation.propagateSettingsToApps();
  assert.deepEqual(result.appsFailed, []);
  assert.equal(f.incus.instances.get('app-memos')!.config['environment.TZ'], 'Australia/Melbourne');
  assert.equal(f.incus.instances.get('app-memos-db')!.config['environment.TZ'], 'Australia/Melbourne');
  assert.equal(f.incus.instances.get('app-memos')!.config['environment.YOUEYE_SITE_NAME'], 'Home');
  // ... and the zone propagation finds nothing left to do.
  assert.deepEqual((await f.propagation.propagateTimezoneToApps()).appsUpdated, []);
});

// ─── The box's language ───────────────────────────────────

/** memos holds the language among other text (as FreshRSS does), alone, and in its database sidecar. */
const localeManifests = () => ({
  memos: {
    env_mapping: { APP_USER: '--user _youeye --language ${platform.locale}', APP_LANG: '${platform.locale}',
      LINK: '${app.url}/?lang=${platform.locale}', MEMOS_PORT: '5230' },
    containers: [
      { name: 'main', type: 'oci', primary: true, environment: {} },
      { name: 'db', type: 'oci', environment: { DB_LOCALE: '${platform.locale}.UTF-8' } },
    ],
  },
  notes: { env_mapping: { NOTES_PORT: '3000' }, containers: [{ name: 'main', type: 'oci', primary: true, environment: {} }] },
});

test('the settings propagation renders the values an app gives from the language whole; a mixed one keeps its value', async () => {
  const f = load(undefined, localeManifests());
  const main = () => f.incus.instances.get('app-memos')!.config;
  main()['environment.LINK'] = 'https://memos.box.example/?lang=en';
  f.platform.locale = 'de';
  const result = await f.propagation.propagateSettingsToApps();
  assert.deepEqual(result.appsFailed, []);
  assert.equal(main()['environment.APP_USER'], '--user _youeye --language de');
  assert.equal(main()['environment.APP_LANG'], 'de');
  assert.equal(main()['environment.YOUEYE_LOCALE'], 'de');
  assert.equal(main()['environment.LINK'], 'https://memos.box.example/?lang=en', 'the app address with it: kept');
  assert.equal(f.incus.instances.get('app-memos-db')!.config['environment.DB_LOCALE'], 'de.UTF-8');
  // What a language change writes is the same, for any language.
  const values = await f.propagation.languageEnvironmentFor(apps[0],
    { domain: 'box.example', version: '0.6.13', locale: 'fr', timezone: 'UTC', site_name: 'Home' });
  assert.deepEqual(Object.fromEntries(values), {
    'app-memos': { 'environment.APP_USER': '--user _youeye --language fr', 'environment.APP_LANG': 'fr' },
    'app-memos-db': { 'environment.DB_LOCALE': 'fr.UTF-8' },
  });
  assert.equal((await f.propagation.languageEnvironmentFor(apps[1],
    { domain: 'box.example', version: '0.6.13', locale: 'fr', timezone: 'UTC', site_name: 'Home' })).size, 0);
});

test('a value an older release cut down to the bare language is put right at start, its restart owed, not done', async () => {
  const f = load(undefined, localeManifests());
  const main = () => f.incus.instances.get('app-memos')!.config;
  const db = () => f.incus.instances.get('app-memos-db')!.config;
  // As an address change of an older release left it: the first value naming the locale holds only "en".
  main()['environment.APP_USER'] = 'en';
  main()['environment.APP_LANG'] = 'en';
  main()['environment.LINK'] = 'https://memos.box.example/?lang=en';
  db()['environment.DB_LOCALE'] = 'en.UTF-8';
  f.incus.log.length = 0;
  let result = await f.propagation.repairLocaleValues();
  assert.deepEqual(result, { repaired: ['app-memos'], failed: [] });
  assert.equal(main()['environment.APP_USER'], '--user _youeye --language en');
  assert.equal(main()['environment.APP_LANG'], 'en');
  // One that mixes the language with the app's address, and is whole, is left alone.
  assert.equal(main()['environment.LINK'], 'https://memos.box.example/?lang=en');
  // No restart now; the restart is owed (the next propagation, the night's zone pass at the latest, does it), and the
  // container that held its values is not marked.
  assert.equal(main()[PENDING], '1');
  assert.equal(db()[PENDING], undefined);
  assert.deepEqual(f.incus.log.filter(entry => !entry.startsWith('patch:')), []);
  assert.deepEqual(f.locks, ['memos'], 'under the app lock; an app with no such value is not taken');
  const platform = { domain: 'box.example', version: '0.6.13', locale: 'en', timezone: 'UTC', site_name: 'Home' };
  assert.equal(await f.propagation.appHoldsTimezone(apps[0], platform), false, 'the night pass restarts it');

  // Nothing differs: the app is not even taken.
  f.locks.length = 0;
  assert.deepEqual(await f.propagation.repairLocaleValues(), { repaired: [], failed: [] });
  assert.deepEqual(f.locks, []);
  // A key the container never got is not added.
  delete main()['environment.APP_LANG'];
  result = await f.propagation.repairLocaleValues();
  assert.deepEqual(result, { repaired: [], failed: [] });
  assert.equal(main()['environment.APP_LANG'], undefined);

  // An app another operation holds is left and named; a retry takes only it.
  main()['environment.APP_USER'] = 'en';
  f.busy.add('memos');
  result = await f.propagation.repairLocaleValues();
  assert.deepEqual(result, { repaired: [], failed: ['memos'] });
  assert.equal(main()['environment.APP_USER'], 'en');
  f.busy.clear();
  result = await f.propagation.repairLocaleValues(undefined, ['memos']);
  assert.deepEqual(result, { repaired: ['app-memos'], failed: [] });
  assert.equal(main()['environment.APP_USER'], '--user _youeye --language en');
});

test('a stopped container the cut value stopped gets the whole value and owes no restart: its next start reads it', async () => {
  const f = load(undefined, localeManifests());
  const main = f.incus.instances.get('app-memos')!;
  // FreshRSS stops at a start with the cut value ("user cannot be empty").
  main.status = 'Stopped';
  main.config['environment.APP_USER'] = 'en';
  f.incus.log.length = 0;
  assert.deepEqual(await f.propagation.repairLocaleValues(), { repaired: ['app-memos'], failed: [] });
  assert.equal(main.config['environment.APP_USER'], '--user _youeye --language en');
  // Written with the mark, as every write is, then cleared: no restart owed.
  assert.equal(main.config[PENDING], '');
  assert.deepEqual(f.incus.log, ['patch:app-memos', 'patch:app-memos'], 'the write, then the clear');
  assert.equal(main.status, 'Stopped', 'not started here: the watchdog starts it once the lock is let go');
});

test('the repair reads the language under the app lock: a language change that wrote the app meanwhile stands', async () => {
  const f = load(undefined, localeManifests());
  const main = () => f.incus.instances.get('app-memos')!.config;
  main()['environment.APP_USER'] = 'en';
  // The owner picks "de" between the repair's first look and its lock; the language change writes the app first.
  const deps = {
    listApps: async () => apps, ready: async () => undefined,
    platform: async () => ({ domain: 'box.example', version: '0.6.13', locale: f.platform.locale, timezone: 'UTC', site_name: 'Home' }),
    values: (app: unknown, platform: unknown) => f.propagation.languageEnvironmentFor(app, platform),
    config: async (name: string) => ({ ...f.incus.instances.get(name)!.config }),
    write: async (name: string, config: Record<string, string>) => { Object.assign(f.incus.instances.get(name)!.config, config); },
    lock: async (_appId: string, work: () => Promise<unknown>) => {
      f.platform.locale = 'de';
      main()['environment.APP_USER'] = '--user _youeye --language de';
      main()['environment.APP_LANG'] = 'de';
      f.incus.instances.get('app-memos-db')!.config['environment.DB_LOCALE'] = 'de.UTF-8';
      return work();
    },
    mixed: async () => new Map(),
  };
  const result = await f.propagation.repairLocaleValues(deps);
  assert.deepEqual(result, { repaired: [], failed: [] });
  assert.equal(main()['environment.APP_USER'], '--user _youeye --language de');
});

test('the start-up repair tries only the apps that failed again, a limited number of times, and outlives a failed run', async () => {
  /** The apps each run looked at, in order (an app taken under its lock is looked at twice). */
  const runs: string[][] = [];
  let incusUp = false;
  const deps = {
    ready: async () => {
      runs.push([]);
      if (!incusUp) { incusUp = true; throw new Error('Incus is not up yet'); }
    },
    listApps: async () => [{ appId: 'a', containers: [] }, { appId: 'b', containers: [] }],
    platform: async () => ({ domain: 'box.example', version: '0.6.13', locale: 'en', timezone: 'UTC', site_name: 'Home' }),
    values: async (app: { appId: string }) => {
      runs.at(-1)!.push(app.appId);
      return new Map([[`app-${app.appId}`, { 'environment.L': 'en' }]]);
    },
    config: async () => ({ 'environment.L': 'xx' }),
    write: async () => undefined,
    mixed: async () => new Map(),
    lock: async (appId: string, work: () => Promise<unknown>) => {
      if (appId === 'b') throw new Error('App update executor lock is busy');
      return work();
    },
  };
  load().propagation.startLocaleRepair(deps, 1, 4);
  for (let i = 0; i < 100 && runs.length < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  await new Promise((resolve) => setTimeout(resolve, 30));
  // 1: Incus not up; 2: both apps (a written, b busy); 3 and 4: b alone; then no more.
  assert.deepEqual(runs, [[], ['a', 'a', 'b'], ['b'], ['b']]);
});

test('the repair runs at every Control Panel start, in the background', () => {
  const source = readFileSync(join(import.meta.dirname, '../src/instrumentation.ts'), 'utf8');
  assert.match(source, /const \{ startLocaleRepair \} = await import\("@\/lib\/market\/propagation"\);\s+startLocaleRepair\(\);/);
});

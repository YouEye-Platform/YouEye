// A dashboard language change reaches the apps that map the box's locale (lib/language/service.ts): each app's main
// container gets the value and the app restarts, one app at a time under its own app lock (writeAppEnvironment,
// lib/market/propagation.ts), and what failed is reported instead of being taken for done.
// Run: node --import tsx --test tests/language-service.spec.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { loadSource } from './fixtures/update-provider-harness';

const root = process.env.CONTROL_PANEL_ROOT || path.join(import.meta.dirname, '..');
const service = loadSource('lib/language/service.ts', (name) => {
  if (name === '../settings') return { settingsService: { set: async () => undefined } };
  throw new Error(`unexpected require ${name}`);
});

const busyError = () => Object.assign(new Error('App update executor lock is busy'), { name: 'AppUpdateExecutorLockBusyError' });
const entry = (appId: string, containers = [`app-${appId}`]) => ({
  app: { appId, containers: containers.map((containerName, i) => ({ name: `c${i}`, containerName, type: 'oci', primary: i === 0 })) },
  container: containers[0], envVar: 'APP_LANG', format: 'iso639' as const,
});

function deps(behaviour: Record<string, Array<'ok' | 'busy' | Error>>) {
  const log: string[] = [];
  return {
    log,
    deps: {
      async write(app: { appId: string; containers: Array<{ containerName: string }> }, config: (name: string) => Record<string, string>) {
        const next = behaviour[app.appId]?.shift() ?? 'ok';
        if (next === 'busy') { log.push(`busy:${app.appId}`); throw busyError(); }
        if (next instanceof Error) { log.push(`failed:${app.appId}`); throw next; }
        log.push(`restart:${app.appId}:${JSON.stringify(app.containers.map(c => config(c.containerName)))}`);
        return true;
      },
      async sleep(ms: number) { log.push(`sleep:${ms}`); },
    },
  };
}

test('each app gets the value on its main container only, and one restart failing does not stop the others', async () => {
  const f = deps({ memos: [new Error('memos did not start: exit 1')] });
  const result = await service.updateAppsLanguage(
    [entry('memos'), entry('vikunja', ['app-vikunja-app', 'app-vikunja-db']), entry('wiki')], 'de', f.deps);
  assert.deepEqual(result.updated, ['vikunja', 'wiki']);
  assert.deepEqual(result.failed, ['memos']);
  assert.deepEqual(result.errors, ['memos: memos did not start: exit 1']);
  assert.deepEqual(f.log, [
    'failed:memos',
    'restart:vikunja:[{"environment.APP_LANG":"de"},{}]',
    'restart:wiki:[{"environment.APP_LANG":"de"}]',
  ]);
});

test('an app whose lock another operation holds is not restarted during it: skipped, then tried once after the others', async () => {
  const f = deps({ memos: ['busy', 'ok'], wiki: ['busy', 'busy'] });
  const result = await service.updateAppsLanguage([entry('memos'), entry('vikunja'), entry('wiki')], 'fr', f.deps);
  assert.deepEqual(f.log, [
    'busy:memos', 'restart:vikunja:[{"environment.APP_LANG":"fr"}]', 'busy:wiki',
    `sleep:${service.LANGUAGE_RETRY_DELAY_MS}`,
    'restart:memos:[{"environment.APP_LANG":"fr"}]', 'busy:wiki',
  ]);
  assert.deepEqual(result.updated, ['vikunja', 'memos']);
  assert.deepEqual(result.failed, ['wiki']);
  assert.match(result.errors[0], /^wiki: another operation on this app was still running/);
});

test('nothing busy: no wait', async () => {
  const f = deps({});
  await service.updateAppsLanguage([entry('memos')], 'en', f.deps);
  assert.ok(!f.log.some(line => line.startsWith('sleep')));
});

test('a newer language is never overwritten by an older run: runs go one after another, an older one stops for it', async () => {
  // The review's sequence: the owner picks ru, and run A restarts X under X's lock; the owner then picks en. Run B
  // must not skip X and write Y, nor may A write ru to Y or B's retry land after it.
  const value = new Map<string, string>();
  const log: string[] = [];
  let releaseX!: () => void;
  const xHeld = new Promise<void>((resolve) => { releaseX = resolve; });
  let firstX = true;
  const write = async (app: { appId: string; containers: Array<{ containerName: string }> }, config: (name: string) => Record<string, string>) => {
    const lang = config(app.containers[0].containerName)['environment.APP_LANG'];
    log.push(`start:${app.appId}:${lang}`);
    if (app.appId === 'x' && firstX) { firstX = false; await xHeld; }
    value.set(app.appId, lang);
    log.push(`done:${app.appId}:${lang}`);
    return true;
  };
  const sleep = async () => undefined;
  const runA = service.updateAppsLanguage([entry('x'), entry('y')], 'ru', { write, sleep });
  await new Promise((resolve) => setImmediate(resolve));
  const runB = service.updateAppsLanguage([entry('x'), entry('y')], 'en', { write, sleep });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(log, ['start:x:ru'], 'B waits for A');
  releaseX();
  const [a, b] = await Promise.all([runA, runB]);
  assert.deepEqual(log, ['start:x:ru', 'done:x:ru', 'start:x:en', 'done:x:en', 'start:y:en', 'done:y:en'],
    'A stops before y: B writes every app');
  assert.deepEqual([...value], [['x', 'en'], ['y', 'en']]);
  assert.equal(a.superseded, true);
  assert.equal(b.superseded, false);
  assert.deepEqual(b.updated, ['x', 'y']);

  // A run that a newer one follows skips its busy retries too.
  const f = deps({ memos: ['busy', 'ok'] });
  const older = service.updateAppsLanguage([entry('memos')], 'de', {
    ...f.deps, sleep: async (ms: number) => { f.log.push(`sleep:${ms}`); newer = service.updateAppsLanguage([entry('memos')], 'es', f.deps); } });
  let newer: ReturnType<typeof service.updateAppsLanguage> | undefined;
  assert.equal((await older).superseded, true);
  await newer;
  assert.deepEqual(f.log, ['busy:memos', `sleep:${service.LANGUAGE_RETRY_DELAY_MS}`, 'restart:memos:[{"environment.APP_LANG":"es"}]']);
});

test('no raw Incus socket in the language change; the restart is the propagation\'s, under the app lock; the route logs failures', () => {
  const source = readFileSync(path.join(root, 'src/lib/language/service.ts'), 'utf8');
  assert.doesNotMatch(source, /unix\.socket|http\.request|\/1\.0\/instances/);
  assert.match(source, /writeAppEnvironment/);
  const propagation = readFileSync(path.join(root, 'src/lib/market/propagation.ts'), 'utf8');
  assert.match(propagation, /export async function writeAppEnvironment[\s\S]{0,400}await withAppLifecycle\(app\.appId/);
  const route = readFileSync(path.join(root, 'src/app/api/ui-bridge/user/language/route.ts'), 'utf8');
  assert.match(route, /resultPromise\.then\(\(done\) => \{\s+if \(done\.appsFailed\.length > 0/);
});

test('a change takes its place when it is asked for: an older one still listing its apps never lands after a newer one', async () => {
  const f = deps({});
  const saved: string[] = [];
  let listed!: () => void;
  const slowList = new Promise<void>((resolve) => { listed = resolve; });
  let slowSave!: () => void;
  const saving = new Promise<void>((resolve) => { slowSave = resolve; });
  // "de" is asked for first; its save and its app listing are slow. "fr" follows and is quick.
  const de = service.propagateLanguageToAll('de', {
    saveLanguage: async (locale: string) => { await saving; saved.push(locale); },
    listApps: async () => { await slowList; return [entry('memos')]; },
    apps: f.deps,
  });
  const fr = service.propagateLanguageToAll('fr', {
    saveLanguage: async (locale: string) => { saved.push(locale); },
    listApps: async () => [entry('memos')],
    apps: f.deps,
  });
  slowSave();
  await new Promise((resolve) => setImmediate(resolve));
  listed();
  const [older, newer] = await Promise.all([de, fr]);
  assert.deepEqual(saved, ['de', 'fr'], 'the saves in the order asked for');
  assert.deepEqual(f.log, ['restart:memos:[{"environment.APP_LANG":"fr"}]']);
  assert.deepEqual(older.appsUpdated, []);
  assert.deepEqual(newer.appsUpdated, ['memos']);
});

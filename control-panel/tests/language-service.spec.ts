// A dashboard language change reaches the apps whose installed manifest uses the box's locale (lib/language/service.ts):
// one app at a time, each rendered again under its own app lock (reconfigure `applyLanguageToApp`; what it writes is
// tested in tests/saved/app-language), and what failed is tried once more, then reported instead of being taken for done.
// Run: node --import tsx --test tests/language-service.spec.ts
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadSource } from './fixtures/update-provider-harness';

const root = process.env.CONTROL_PANEL_ROOT || path.join(import.meta.dirname, '..');
const nodeRequire = createRequire(import.meta.url);
/** Where a language run is kept while it reaches the apps (a restart's next start finishes it). */
const runFile = path.join(mkdtempSync(path.join(tmpdir(), 'language-run-')), 'language-change.json');
process.env.YOUEYE_LANGUAGE_RUN_FILE = runFile;
const box = { language: 'en', incusReady: Promise.resolve() };
/** What the real listing reads: the installed apps and their installed manifests. */
const installed: { apps: unknown[]; manifests: Record<string, unknown> } = { apps: [], manifests: {} };
const reconfigure = loadSource('lib/reconfigure/index.ts', () => ({}));
const service = loadSource('lib/language/service.ts', (name) => {
  if (name.startsWith('node:')) return nodeRequire(name);
  if (name === '../settings') return { settingsService: { set: async () => undefined, get: async () => box.language } };
  if (name === '../incus/readiness') return { waitForIncusReady: () => box.incusReady };
  if (name === '../market/metadata') return { listReadableInstalledApps: async () => installed.apps };
  if (name === '../market/frozen-manifest') return { readInstalledAppManifest: async (appId: string) => installed.manifests[appId] ?? null };
  if (name === '../reconfigure') return reconfigure;
  throw new Error(`unexpected require ${name}`);
});

const busyError = () => Object.assign(new Error('App update executor lock is busy'), { name: 'AppUpdateExecutorLockBusyError' });
const entry = (appId: string, containers = [`app-${appId}`]) => ({
  app: { appId, containers: containers.map((containerName, i) => ({ name: `c${i}`, containerName, type: 'oci', primary: i === 0 })) },
});

/** Each app's turns: 'ok' (written and restarted), 'same' (it held the language already), busy, or an error. */
function deps(behaviour: Record<string, Array<'ok' | 'same' | 'busy' | Error>>) {
  const log: string[] = [];
  return {
    log,
    deps: {
      async write(app: { appId: string }, locale: string) {
        const next = behaviour[app.appId]?.shift() ?? 'ok';
        if (next === 'busy') { log.push(`busy:${app.appId}`); throw busyError(); }
        if (next instanceof Error) { log.push(`failed:${app.appId}`); throw next; }
        log.push(`${next === 'same' ? 'same' : 'restart'}:${app.appId}:${locale}`);
        return next === 'ok';
      },
      async sleep(ms: number) { log.push(`sleep:${ms}`); },
    },
  };
}

test('one app failing does not stop the others: it is tried once more after them, then named with why', async () => {
  // A refused file mode, say: the same refusal at the retry.
  // The engine's own messages may name the app already: named once.
  const refused = new Error('searxng: The app file in /etc/searxng has mode 0644. The update requires 0600.');
  const f = deps({ searxng: [refused, refused], memos: [new Error('memos did not start: exit 1'), 'ok'] });
  const result = await service.updateAppsLanguage([entry('searxng'), entry('memos'), entry('vikunja'), entry('wiki')], 'de',
    { ...f.deps, write: async (app: { appId: string }, locale: string) => {
      if (app.appId === 'wiki') { f.log.push('same:wiki'); return false; }
      return f.deps.write(app, locale);
    } });
  assert.deepEqual(f.log, [
    'failed:searxng', 'failed:memos', 'restart:vikunja:de', 'same:wiki',
    `sleep:${service.LANGUAGE_RETRY_DELAY_MS}`,
    'failed:searxng', 'restart:memos:de',
  ]);
  assert.deepEqual(result.updated, ['vikunja', 'memos'], 'an app that held the language already is not counted');
  assert.deepEqual(result.failed, ['searxng']);
  assert.deepEqual(result.errors, ['searxng: The app file in /etc/searxng has mode 0644. The update requires 0600.']);
});

test('an app whose lock another operation holds is not restarted during it: skipped, then tried once after the others', async () => {
  const f = deps({ memos: ['busy', 'ok'], wiki: ['busy', 'busy'] });
  const result = await service.updateAppsLanguage([entry('memos'), entry('vikunja'), entry('wiki')], 'fr', f.deps);
  assert.deepEqual(f.log, [
    'busy:memos', 'restart:vikunja:fr', 'busy:wiki',
    `sleep:${service.LANGUAGE_RETRY_DELAY_MS}`,
    'restart:memos:fr', 'busy:wiki',
  ]);
  assert.deepEqual(result.updated, ['vikunja', 'memos']);
  assert.deepEqual(result.failed, ['wiki']);
  assert.match(result.errors[0], /^wiki: another operation on this app was still running/);
});

test('nothing failed: no wait', async () => {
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
  const write = async (app: { appId: string }, lang: string) => {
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
  assert.deepEqual(f.log, ['busy:memos', `sleep:${service.LANGUAGE_RETRY_DELAY_MS}`, 'restart:memos:es']);
});

test('no raw Incus socket in the language change; the app\'s render and restart are the reconfigure engine\'s, under the app lock; the route logs failures', () => {
  const source = readFileSync(path.join(root, 'src/lib/language/service.ts'), 'utf8');
  assert.doesNotMatch(source, /unix\.socket|http\.request|\/1\.0\/instances/);
  assert.match(source, /applyLanguageToApp\(app\.appId, locale\)/);
  const engine = readFileSync(path.join(root, 'src/lib/reconfigure/index.ts'), 'utf8');
  assert.match(engine, /export async function applyLanguageToApp\([^)]*\)[^{]*\{\s+return withAppLifecycle\(appId,/);
  assert.match(engine, /await renameRender\(meta, manifest, meta\.domain, undefined, \{ locale, uses: usesLocale \}\)/);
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
  assert.deepEqual(f.log, ['restart:memos:fr']);
  assert.deepEqual(older.appsUpdated, []);
  assert.deepEqual(newer.appsUpdated, ['memos']);
});

test('every app whose installed manifest uses the locale anywhere is rendered: env values, sidecars, commands, setup files, mixed values', async () => {
  // `from-url`: no installed manifest kept (no digest; installed from a URL before manifests were kept): skipped,
  // though a manifest of it uses the language (the real reader refuses one without a digest).
  installed.apps = ['freshrss', 'searxng', 'mixed', 'command', 'wiki', 'memos', 'from-url'].map(appId => ({ appId,
    ...(appId === 'from-url' ? {} : { manifestDigest: `sha256:${appId}` }),
    containers: [{ name: 'main', containerName: `app-${appId}`, type: appId === 'wiki' ? 'lxd' : 'oci', primary: true }] }));
  const main = (extra: Record<string, unknown> = {}) => ({ name: 'main', type: 'oci', primary: true, environment: {}, ...extra });
  installed.manifests = {
    freshrss: { env_mapping: { TZ: '${platform.timezone}', FRESHRSS_USER: '--user _youeye --language ${platform.locale}' }, containers: [main()] },
    // SearXNG: the language only in its settings.yml (and a sidecar's environment).
    searxng: { env_mapping: { SEARXNG_BASE_URL: '${app.url}' },
      containers: [main(), { name: 'valkey', type: 'oci', environment: { VALKEY_LANG: '${ platform.locale }' } }],
      configFiles: [{ container: 'main', path: '/etc/searxng/settings.yml', template: 'search:\n  default_lang: "${platform.locale}"\n' }] },
    mixed: { env_mapping: { Q: '${app.url}/?lang=${platform.locale}' }, containers: [main()] },
    command: { env_mapping: {}, containers: [main({ command: "serve --lang '${platform.locale}'" })] },
    wiki: { env_mapping: { WIKI_LANG: '${platform.locale}' }, containers: [main({ type: 'lxd' })] },
    'from-url': { env_mapping: { LANG: '${platform.locale}' }, containers: [main()] },
    memos: { env_mapping: { MEMOS_PORT: '5230', SITE: '${platform.site_name}' }, containers: [main()],
      configFiles: [{ container: 'main', path: '/etc/memos.yaml', template: 'zone: ${platform.timezone}\n' }] },
  };
  const f = deps({});
  const result = await service.propagateLanguageToAll('de', { saveLanguage: async () => undefined, apps: f.deps });
  assert.deepEqual(result.appsUpdated, ['freshrss', 'searxng', 'mixed', 'command', 'wiki']);
  assert.deepEqual(f.log, ['freshrss', 'searxng', 'mixed', 'command', 'wiki'].map(appId => `restart:${appId}:de`));
  assert.equal(await service.getLanguageSupportedAppCount(), 5);
});

test('a language the box\'s settings could not save never reaches the apps: they get the language the settings kept', async () => {
  const f = deps({});
  const refused = await service.propagateLanguageToAll('fr', {
    saveLanguage: async () => { throw new Error('youeye.yaml is read-only'); },
    savedLanguage: async () => 'de',
    listApps: async () => [entry('memos')],
    apps: f.deps,
  });
  assert.equal(refused.systemUpdated, false);
  assert.match(refused.errors[0], /^System language update failed: .*read-only/);
  assert.deepEqual(f.log, ['restart:memos:de'], 'the kept language, never fr');
  // The settings cannot be read either: the language of a run kept for a restart (an older one this run stops), or none.
  for (const [kept, expected] of [['it', ['restart:memos:it']], [undefined, []]] as const) {
    const g = deps({});
    await service.propagateLanguageToAll('fr', {
      saveLanguage: async () => { throw new Error('read-only'); },
      savedLanguage: async () => { throw new Error('unreadable'); },
      keptLanguage: async () => kept,
      listApps: async () => [entry('memos')],
      apps: g.deps,
    });
    assert.deepEqual(g.log, expected);
  }
});

test('a language run a restart cut off between apps is finished at the next start, with the language the settings hold', async () => {
  // A run is kept while it reaches the apps, and cleared once done.
  let seen = false;
  const f = deps({});
  await service.propagateLanguageToAll('de', { saveLanguage: async () => undefined, listApps: async () => {
    seen = existsSync(runFile);
    return [entry('memos')];
  }, apps: f.deps });
  assert.ok(seen, 'kept while the apps are reached');
  assert.ok(!existsSync(runFile), 'cleared once done');

  const written: string[] = [];
  const write = reconfigure.applyLanguageToApp;
  reconfigure.applyLanguageToApp = async (appId: string, locale: string) => { written.push(`${appId}:${locale}`); return true; };
  installed.apps = [{ appId: 'freshrss', manifestDigest: 'sha256:f', containers: [{ name: 'main', containerName: 'app-freshrss', type: 'oci', primary: true }] }];
  installed.manifests = { freshrss: { env_mapping: { FRESHRSS_USER: '--user _youeye --language ${platform.locale}' },
    containers: [{ name: 'main', type: 'oci', primary: true, environment: {} }] } };
  try {
    // Nothing kept: nothing to finish.
    service.startLanguageResume();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(written, []);

    // Kept by a process that was restarted: run again with the settings' language (each app that holds it left
    // alone), once Incus answers, then cleared.
    writeFileSync(runFile, JSON.stringify({ locale: 'fr' }));
    box.language = 'es';
    let incusUp!: () => void;
    box.incusReady = new Promise<void>((resolve) => { incusUp = resolve; });
    service.startLanguageResume();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(written, [], 'waits for Incus');
    incusUp();
    for (let i = 0; i < 100 && existsSync(runFile); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(written, ['freshrss:es']);
    assert.ok(!existsSync(runFile), 'cleared once finished');
  } finally {
    reconfigure.applyLanguageToApp = write;
    box.language = 'en';
    box.incusReady = Promise.resolve();
  }
});

test('apps that cannot be listed keep the run for the next change or start; an app whose manifest read failed is tried, not skipped', async () => {
  const listing = await service.propagateLanguageToAll('de', { saveLanguage: async () => undefined,
    listApps: async () => { throw new Error('metadata folder unreadable'); }, apps: deps({}).deps });
  assert.match(listing.errors.join(';'), /The apps could not be listed: metadata folder unreadable/);
  assert.ok(existsSync(runFile), 'kept');

  installed.apps = [{ appId: 'broken', manifestDigest: 'sha256:b', containers: [] }, { appId: 'freshrss', manifestDigest: 'sha256:f', containers: [] }];
  installed.manifests = { freshrss: { env_mapping: { FRESHRSS_USER: '--user _youeye --language ${platform.locale}' },
    containers: [{ name: 'main', type: 'oci', primary: true, environment: {} }] } };
  const read = installed.manifests;
  installed.manifests = new Proxy(read, { get: (target, key) => {
    if (key === 'broken') throw new Error('EIO');
    return target[key as string];
  } });
  try {
    // The app's own step reads it again: here it can't the first time (the database starting), then can.
    const f = deps({ broken: [new Error('its installed manifest could not be read'), 'ok'] });
    const result = await service.propagateLanguageToAll('de', { saveLanguage: async () => undefined, apps: f.deps });
    assert.deepEqual(f.log, ['failed:broken', 'restart:freshrss:de', `sleep:${service.LANGUAGE_RETRY_DELAY_MS}`, 'restart:broken:de']);
    assert.deepEqual(result.appsFailed, []);
    assert.deepEqual(result.appsUpdated, ['freshrss', 'broken']);
    assert.ok(!existsSync(runFile), 'a run that reached every app clears it');
  } finally {
    installed.manifests = read;
  }
});

test('a run a newer change follows does not keep itself for a restart after that change cleared it', async () => {
  // A start finishing a kept run waits for Incus; the owner's next change runs and clears the file meanwhile.
  writeFileSync(runFile, JSON.stringify({ locale: 'de' }));
  let incusUp!: () => void;
  box.incusReady = new Promise<void>((resolve) => { incusUp = resolve; });
  const written: string[] = [];
  const write = reconfigure.applyLanguageToApp;
  reconfigure.applyLanguageToApp = async (appId: string, locale: string) => { written.push(`${appId}:${locale}`); return true; };
  try {
    service.startLanguageResume();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const f = deps({});
    await service.propagateLanguageToAll('fr', { saveLanguage: async () => undefined, listApps: async () => [entry('memos')], apps: f.deps });
    assert.deepEqual(f.log, ['restart:memos:fr']);
    assert.ok(!existsSync(runFile), 'cleared by the newer change');
    incusUp();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(!existsSync(runFile), 'not kept again by the older run');
    assert.deepEqual(written, [], 'the older run writes no app');
  } finally {
    reconfigure.applyLanguageToApp = write;
    box.incusReady = Promise.resolve();
  }
});

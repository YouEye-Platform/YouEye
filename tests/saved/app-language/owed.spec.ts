/**
 * A language change and the apps it could not reach because another operation held them (control-panel/src/lib/
 * language/service.ts): an app's lock held by an install or an app update through both tries, a System update owning
 * the platform. The run is kept with the apps it still owes, tried again until they take the language, and finished
 * at the next Control Panel start. cases.md beside this file names what each test holds.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadSource } from '../../../control-panel/tests/fixtures/update-provider-harness';

const nodeRequire = createRequire(import.meta.url);
const runFile = path.join(mkdtempSync(path.join(tmpdir(), 'language-owed-')), 'language-change.json');
process.env.YOUEYE_LANGUAGE_RUN_FILE = runFile;
const box = { language: 'en' };
/** What the app writes did, in order: `<app>:<language>`, `busy:<app>`, `admission:<app>`, `installing:<app>`. */
const log: string[] = [];
/**
 * Each app's next turns: 'busy', 'admission' (a System update owns the platform), 'installing' (its install still runs)
 * or 'ok' (the default).
 */
const turns: Record<string, Array<'busy' | 'admission' | 'installing' | 'ok'>> = {};
const write = async (appId: string, locale: string) => {
  const next = turns[appId]?.shift() ?? 'ok';
  if (next === 'busy') {
    log.push(`busy:${appId}`);
    throw Object.assign(new Error('Another operation on this app is in progress; try again in a moment'), { name: 'AppLifecycleBusyError' });
  }
  if (next === 'admission') {
    log.push(`admission:${appId}`);
    throw Object.assign(new Error('A System update owns the platform lifecycle; complete its update or recovery first'), { name: 'AppLifecycleAdmissionError' });
  }
  if (next === 'installing') {
    log.push(`installing:${appId}`);
    throw Object.assign(new Error('it is still being installed'), { name: 'AppInstallRunningError' });
  }
  log.push(`${appId}:${locale}`);
  return true;
};
const installed = ['memos', 'searxng', 'vikunja', 'wiki'].map(appId => ({ appId, manifestDigest: `sha256:${appId}`, containers: [] }));
const service = loadSource('lib/language/service.ts', (name) => {
  if (name.startsWith('node:')) return nodeRequire(name);
  if (name === '../settings') return { settingsService: { set: async () => undefined, get: async () => box.language } };
  if (name === '../incus/readiness') return { waitForIncusReady: async () => undefined };
  if (name === '../market/metadata') return { listReadableInstalledApps: async () => installed };
  if (name === '../market/frozen-manifest') return { readInstalledAppManifest: async () => ({}) };
  if (name === '../reconfigure') return { manifestUsesLocale: () => true, applyLanguageToApp: write };
  throw new Error(`unexpected require ${name}`);
});

const apps = { write: (app: { appId: string }, locale: string) => write(app.appId, locale), sleep: async () => undefined };
const kept = () => existsSync(runFile) ? JSON.parse(readFileSync(runFile, 'utf8')) as { locale: string; apps?: string[] } : undefined;
const until = async (done: () => boolean) => {
  for (let i = 0; i < 200 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
};
const reset = () => { log.length = 0; for (const key of Object.keys(turns)) delete turns[key]; };

test('0.11 range review: an app another operation holds through both tries stays owed: the run is kept and tries it again', async () => {
  reset();
  // An app update holds memos for minutes; a System update owns the platform for searxng's turns; vikunja's install
  // still runs (it renders the language it read at its start).
  turns.memos = ['busy', 'busy', 'busy'];
  turns.searxng = ['admission', 'admission'];
  turns.vikunja = ['installing', 'installing'];
  const result = await service.propagateLanguageToAll('de', { saveLanguage: async () => undefined, apps, retryEvery: 5 });
  assert.deepEqual(result.appsUpdated, ['wiki']);
  assert.deepEqual(result.appsFailed, ['memos', 'searxng', 'vikunja']);
  assert.deepEqual(kept(), { locale: 'de', apps: ['memos', 'searxng', 'vikunja'], startedAt: kept()?.startedAt },
    'kept with the apps it still owes');
  // Tried again once they are free; the finished retry clears the run.
  await until(() => !existsSync(runFile));
  assert.ok(!existsSync(runFile), 'cleared once every owed app has the language');
  assert.deepEqual(log.filter(line => line.endsWith(':de')), ['wiki:de', 'searxng:de', 'vikunja:de', 'memos:de']);
  assert.equal(log.filter(line => line === 'wiki:de').length, 1, 'an app that took it is not written again');
});

test('0.11 range review: a kept run with owed apps is finished at the next start, those apps alone', async () => {
  reset();
  writeFileSync(runFile, JSON.stringify({ locale: 'de', apps: ['memos'] }));
  box.language = 'de';
  service.startLanguageResume();
  await until(() => !existsSync(runFile));
  assert.deepEqual(log, ['memos:de']);
  assert.ok(!existsSync(runFile));
  box.language = 'en';
});

test('0.11 range review: a newer language change replaces an older run\'s owed apps', async () => {
  reset();
  turns.memos = ['busy', 'busy'];
  await service.propagateLanguageToAll('de', { saveLanguage: async () => undefined, apps, retryEvery: 30 });
  assert.deepEqual(kept()?.apps, ['memos']);
  await service.propagateLanguageToAll('fr', { saveLanguage: async () => undefined, apps, retryEvery: 30 });
  assert.ok(!existsSync(runFile), 'the newer run reached every app');
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(log.at(-1)?.endsWith(':fr'), true, 'no older retry lands after it');
  assert.ok(!log.slice(log.indexOf('memos:fr')).includes('memos:de'));
});

test('0.11 range review: an app held through every retry leaves the run for the next start', async () => {
  reset();
  turns.memos = Array(40).fill('busy');
  await service.propagateLanguageToAll('de', { saveLanguage: async () => undefined, apps, retryEvery: 1, tries: 3 });
  await until(() => log.filter(line => line === 'busy:memos').length >= 6);
  await new Promise((resolve) => setTimeout(resolve, 30));
  // Three tries (each the app's two turns), then no more.
  assert.equal(log.filter(line => line === 'busy:memos').length, 6);
  assert.deepEqual(kept()?.apps, ['memos'], 'kept for the next start');
});

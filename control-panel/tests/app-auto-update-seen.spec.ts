/**
 * When the box first saw an app's update (`installed-apps.json` candidateSeen*): the update check records the version
 * on offer with its market state's `sequence`, keeps them while the same version stays on offer, sets them again for
 * a newer one and clears them when nothing is offered. An update is due a day after its market state.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as realSources from '../src/lib/market/source';
import * as routing from '../src/lib/market/update-routing';
import * as seen from '../src/lib/market/auto-update/seen';
import { load, root, withMarketState } from './fixtures/market-world';

const nodeRequire = createRequire(import.meta.url);
const DAY = 24 * 60 * 60;

test('first sight, a later refresh, a newer version and an app the market dropped', withMarketState(async (directory) => {
  const previous = process.env.YOUEYE_INSTALLED_APPS_PATH;
  process.env.YOUEYE_INSTALLED_APPS_PATH = path.join(directory, 'state', 'installed-apps.json');
  mkdirSync(path.join(directory, 'state'), { recursive: true, mode: 0o700 });
  const market = { version: '2.0.0', sequence: 1_790_000_000, listed: true };
  try {
    const apps = load('src/lib/market/installed-apps.ts', {
      '@/lib/storage/json-store': {
        statePath: (name: string) => path.join(directory, 'state', name),
        writeJSON: async (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value), { mode: 0o600 }),
      },
      'node:fs': nodeRequire('node:fs'), 'node:path': nodeRequire('node:path'),
      './update-executor-lock': nodeRequire(path.join(root, 'src/lib/market/update-executor-lock.ts')),
      './update-admission': { isAppUpdateReserved: () => false },
      './metadata': { readInstallMetadata: async (appId: string) => ({ appId, itemKind: 'app' }), listInstalledApps: async () => [] },
      './catalog': {
        fetchCatalog: async () => ({ apps: [{ id: 'memos', integration: 'basic', path: 'apps/memos' }], bundles: [] }),
        isMarketAppUnavailable: () => false,
        resolveCatalogApp: async (appId: string) => {
          if (!market.listed) throw new Error(`App "${appId}" could not be resolved from Market source "official" (app is not present)`);
          return { source: realSources.officialMarketSource(), entry: { id: appId, integration: 'basic', path: `apps/${appId}` },
            manifest: { version: market.version, integration: 'basic' }, reference: { path: '', repo: '', branch: '', digest: '' },
            sequence: market.sequence };
        },
      },
      './source': realSources,
      './app-format/requires': nodeRequire(path.join(root, 'src/lib/market/app-format/requires.ts')),
      './update-routing': routing,
      './auto-update/seen': seen,
      './updater': { adoptNativeMarketManifests: async () => [] },
      './platform-env': { getPlatformContext: async () => ({ version: '0.6.22' }) },
    });
    await apps.upsertInstalledApp({ appId: 'memos', type: 'market', installedVersion: '1.0.0', subdomain: 'memos' });
    const read = () => JSON.parse(readFileSync(process.env.YOUEYE_INSTALLED_APPS_PATH!, 'utf8')).apps.memos;

    await apps.checkForUpdates();
    const first = read();
    assert.equal(first.updateAvailable, true);
    assert.equal(first.candidateSeenVersion, '2.0.0');
    assert.equal(first.candidateSeenSequence, 1_790_000_000, 'the market state in which the box first saw it');
    assert.ok(Date.parse(first.candidateSeenAt) > 0, 'and the box\'s own time');

    market.sequence += 3600; // another app changed on the market; this one did not
    await apps.checkForUpdates();
    assert.deepEqual([read().candidateSeenSequence, read().candidateSeenAt], [first.candidateSeenSequence, first.candidateSeenAt],
      'a later refresh keeps them');

    market.version = '2.1.0';
    await apps.checkForUpdates();
    assert.equal(read().candidateSeenVersion, '2.1.0');
    assert.equal(read().candidateSeenSequence, 1_790_003_600, 'a newer version starts its own day');

    market.listed = false;
    await apps.checkForUpdates();
    const dropped = read();
    assert.equal(dropped.updateAvailable, false);
    assert.equal(dropped.updateBlocked?.code, 'not-in-market', 'an app the market no longer lists has no update source');
    assert.deepEqual([dropped.candidateSeenVersion, dropped.candidateSeenSequence, dropped.candidateSeenAt], [null, null, null],
      'and nothing waits to be installed');

    market.listed = true;
    market.version = '1.0.0';
    await apps.checkForUpdates();
    assert.equal(read().updateAvailable, false);
    assert.equal(read().candidateSeenVersion, null, 'up to date: nothing recorded');
  } finally {
    if (previous === undefined) delete process.env.YOUEYE_INSTALLED_APPS_PATH;
    else process.env.YOUEYE_INSTALLED_APPS_PATH = previous;
  }
}));

test('due a day after the market state; never for another version or without a record', () => {
  const at = new Date('2026-12-03T03:00:00Z');
  const sequence = Math.floor(at.getTime() / 1000) - DAY;
  const record = { candidateSeenVersion: '2.0.0', candidateSeenSequence: sequence, candidateSeenAt: at.toISOString() };
  assert.equal(seen.isUpdateDue(record, '2.0.0', at), true, 'exactly a day');
  assert.equal(seen.isUpdateDue(record, '2.0.0', new Date(at.getTime() - 1000)), false, 'a second short');
  assert.equal(seen.isUpdateDue(record, '2.1.0', at), false, 'another version waits for its own day');
  assert.equal(seen.isUpdateDue({}, '2.0.0', at), false, 'nothing recorded (a box that just took this release)');
  assert.equal(seen.isUpdateDue(record, null, at), false);
});

test('an app added by URL has no market state: the check\'s own time counts', () => {
  const now = new Date('2026-12-03T10:00:00Z');
  const fresh = seen.candidateSeenAfterCheck({}, '3.0.0', undefined, now);
  assert.deepEqual(fresh, { candidateSeenVersion: '3.0.0', candidateSeenSequence: Math.floor(now.getTime() / 1000), candidateSeenAt: now.toISOString() });
  assert.deepEqual(seen.candidateSeenAfterCheck(fresh, null, undefined, now),
    { candidateSeenVersion: null, candidateSeenSequence: null, candidateSeenAt: null });
});

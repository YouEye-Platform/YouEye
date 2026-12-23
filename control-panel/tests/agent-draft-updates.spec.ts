/**
 * A draft (an admin's AI agent's own app, `file:<id>`) moves an installed app on only to the manifest the person
 * allowed. The agent saves drafts on its own, so a newer draft over an installed one is never offered as an update:
 * the update check offers nothing and says why (`draft-needs-request`), the nightly updates do not take it, and a
 * plain Update (Settings, the CLI, "update all") is refused before anything changes. Only the agent's update_app
 * request, allowed on the box, passes the draft's digest, and with it the update runs. An app from a person's own
 * file updates to the newest file they added, as before.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as realSources from '../src/lib/market/source';
import * as routing from '../src/lib/market/update-routing';
import * as seen from '../src/lib/market/auto-update/seen';
import { DRAFT_NEEDS_REQUEST, draftUpdateNeedsRequest } from '../src/lib/market/file-apps';
import { appStanding, HELD_CODES } from '../src/lib/market/auto-update/job';
import { emptyAutoUpdateState } from '../src/lib/market/auto-update/state';
import { classifyAutomaticUpdate } from '../src/lib/market/auto-update/classify';
import { load, root, withMarketState } from './fixtures/market-world';

const nodeRequire = createRequire(import.meta.url);
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');

test('a newer draft over an installed one is not offered; a person\'s own newer file is', withMarketState(async (directory) => {
  const previous = process.env.YOUEYE_INSTALLED_APPS_PATH;
  process.env.YOUEYE_INSTALLED_APPS_PATH = path.join(directory, 'state', 'installed-apps.json');
  mkdirSync(path.join(directory, 'state'), { recursive: true, mode: 0o700 });
  const files: Record<string, { draft?: boolean; version: string; digest: string }> = {
    'file:drafty': { draft: true, version: '1.0.0', digest: 'd1' },
    'file:mine': { version: '1.0.0', digest: 'm1' },
  };
  try {
    const apps = load('src/lib/market/installed-apps.ts', {
      '@/lib/storage/json-store': {
        statePath: (name: string) => path.join(directory, 'state', name),
        writeJSON: async (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value), { mode: 0o600 }),
      },
      'node:fs': nodeRequire('node:fs'), 'node:path': nodeRequire('node:path'),
      './update-executor-lock': nodeRequire(path.join(root, 'src/lib/market/update-executor-lock.ts')),
      './update-admission': { isAppUpdateReserved: () => false },
      './metadata': {
        readInstallMetadata: async (appId: string) => ({ appId, itemKind: 'app', sourceId: `file:${appId}` }),
        listInstalledApps: async () => [],
      },
      './catalog': {
        fetchCatalog: async () => ({ apps: [], bundles: [] }),
        isMarketAppUnavailable: () => false,
        resolveCatalogApp: async () => { throw new Error('a file app never asks a market'); },
      },
      './file-apps': {
        DRAFT_NEEDS_REQUEST, draftUpdateNeedsRequest,
        getFileMarketApp: async (sourceId: string, appId: string) => {
          const file = files[sourceId];
          return file ? { sourceId, appId, draft: file.draft, manifestDigest: file.digest,
            manifest: { version: file.version, integration: 'basic' } } : null;
        },
      },
      './source': realSources,
      './app-format/requires': nodeRequire(path.join(root, 'src/lib/market/app-format/requires.ts')),
      './update-routing': routing,
      './auto-update/seen': seen,
      './updater': { adoptNativeMarketManifests: async () => [] },
      './platform-env': { getPlatformContext: async () => ({ version: '0.10.0' }) },
      '@/lib/version': nodeRequire(path.join(root, 'src/lib/version.ts')),
    });
    for (const appId of ['drafty', 'mine']) {
      await apps.upsertInstalledApp({ appId, type: 'market', installedVersion: '1.0.0', subdomain: appId, sourceId: `file:${appId}` });
    }
    const stored = (appId: string) => JSON.parse(readFileSync(process.env.YOUEYE_INSTALLED_APPS_PATH!, 'utf8')).apps[appId];

    await apps.checkForUpdates();
    assert.equal(stored('drafty').updateAvailable, false, 'the installed draft: nothing newer');
    assert.equal(stored('drafty').updateBlocked ?? null, null);

    // The agent saves draft 2.0.0 over the installed, allowed 1.0.0 (try_app_manifest without install).
    files['file:drafty'] = { draft: true, version: '2.0.0', digest: 'd2' };
    files['file:mine'] = { version: '2.0.0', digest: 'm2' };
    const offered = await apps.checkForUpdates();
    const drafty = stored('drafty');
    assert.equal(drafty.updateAvailable, false, 'a newer draft is never offered');
    assert.equal(drafty.catalogVersion, null);
    assert.equal(drafty.updateBlocked?.code, 'draft-needs-request');
    assert.match(drafty.updateBlocked?.message, /AI agent asks to update it and you allow it on the box/);
    assert.equal(drafty.candidateSeenVersion, null, 'and nothing waits for the nightly updates');
    assert.equal(stored('mine').updateAvailable, true, 'a person\'s own newer file is offered as before');
    assert.deepEqual(offered.map((app: { appId: string }) => app.appId), ['mine']);
    assert.deepEqual((await apps.getInstalledApp('drafty')).updateAvailable, false);

    // The nightly updates: an app with nothing offered (and a reason kept) has no standing; were the refusal ever met,
    // it is a hold that waits for the person, not a failure tried again.
    const standing = appStanding({ app: drafty, meta: null, state: emptyAutoUpdateState(), boxOn: true, pending: false });
    assert.equal(standing.standing, 'none');
    assert.ok(HELD_CODES.has('draft-needs-request'));
    assert.deepEqual(classifyAutomaticUpdate({ result: { success: false, errorCode: 'draft-needs-request' } } as never),
      { kind: 'held', code: 'draft-needs-request' });

    // An older draft (or the same version) is no update either: nothing offered, and nothing said of a newer one.
    files['file:drafty'] = { draft: true, version: '0.9.0', digest: 'd0' };
    await apps.checkForUpdates();
    assert.equal(stored('drafty').updateAvailable, false);
    assert.equal(stored('drafty').updateBlocked ?? null, null);
    files['file:drafty'] = { draft: true, version: '2.0.0', digest: 'd2' };

    // Allowed and installed (the update recorded 2.0.0): up to date, nothing blocked.
    await apps.upsertInstalledApp({ ...stored('drafty'), installedVersion: '2.0.0' });
    await apps.checkForUpdates();
    assert.equal(stored('drafty').updateAvailable, false);
    assert.equal(stored('drafty').updateBlocked ?? null, null);
  } finally {
    if (previous === undefined) delete process.env.YOUEYE_INSTALLED_APPS_PATH;
    else process.env.YOUEYE_INSTALLED_APPS_PATH = previous;
  }
}));

test('a draft updates only with the digest of the manifest the person allowed', () => {
  const draft = { draft: true, manifestDigest: 'd2' };
  assert.equal(draftUpdateNeedsRequest(draft), true, 'a plain Update or the nightly updates: refused');
  assert.equal(draftUpdateNeedsRequest(draft, ''), true);
  assert.equal(draftUpdateNeedsRequest(draft, 'd1'), true, 'the digest of an earlier draft: refused');
  assert.equal(draftUpdateNeedsRequest(draft, 'd2'), false, 'the allowed request\'s digest: it runs');
  assert.equal(draftUpdateNeedsRequest({ manifestDigest: 'm2' }), false, 'a person\'s own file updates as before');
  assert.equal(draftUpdateNeedsRequest({ draft: false, manifestDigest: 'm2' }), false);
  assert.equal(draftUpdateNeedsRequest(null), false);
});

test('the updater refuses a draft without the allowed digest before anything changes, and says so', () => {
  const updater = read('src/lib/market/updater.ts');
  // The candidate carries whether its file is a draft, read once with its digest (no second read in between).
  assert.match(updater, /sourceName: fileEntry\.draft \? 'Draft' : 'From a file',\s*draft: fileEntry\.draft === true,/);
  const pin = updater.indexOf('if (config.expectManifestDigest) {');
  const draft = updater.indexOf('if (directEntry?.draft) {');
  assert.ok(pin > 0 && draft > pin, 'after the pinned digest is checked against the candidate');
  for (const later of ['if (directUpdate && !config.allowSetup) {', 'const containerSpecs = manifest.containers || [];']) {
    assert.ok(draft < updater.indexOf(later), `before ${later}`);
  }
  assert.match(updater.slice(draft, draft + 500),
    /draftUpdateNeedsRequest\(directEntry, config\.expectManifestDigest\)[\s\S]*errorCode: DRAFT_NEEDS_REQUEST\.code/);

  // The person's plain Update answers 409 with a sentence they can act on; nothing was changed.
  const http = read('src/lib/market/update-http.ts');
  assert.match(http, /code === 'draft-needs-request'\) return 'Update not started: a newer draft is installed only when its AI agent asks/);
  assert.match(http, /result\.errorCode === 'draft-needs-request' \|\| result\.errorCode === 'app_changed' \? 409 : 500/);
  // The agent's allowed request sends that digest (agent-consent.spec.ts: drafty updates with expectManifestDigest d1).
  const actions = read('src/lib/agents/admin-actions.ts');
  assert.match(actions, /\.\.\.\(pinned \? \{ expectManifestDigest: pinned\.digest, allowSetup: true, allowFolders: true \} : \{\}\)/);
});

test('Settings and the dashboard say why, with the way to allow it', () => {
  const blocked = read('src/components/market/update-blocked.tsx');
  assert.match(blocked, /case 'draft-needs-request':[\s\S]{0,300}href: '\/settings\/keys'/);
  for (const lang of ['en', 'de', 'es', 'fr', 'ru']) {
    const messages = JSON.parse(read(`messages/${lang}.json`)).interface;
    assert.ok(messages.m13cd4ac272b3 && messages.m22fa245bd651, lang);
  }
});

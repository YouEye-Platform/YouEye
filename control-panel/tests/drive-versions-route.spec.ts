/**
 * Settings → Drive's older versions switches: `PATCH /api/drive/versions` (admins, with the CSRF token), the choice kept
 * in drive-settings, a space the box doesn't have refused (404), and the overview Settings reads.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { NextResponse } from 'next/server';
import { emptyDriveSettings, parseDriveSettings, type DriveSettings } from '../src/lib/drive/settings';
import * as versions from '../src/lib/drive/versions';

const root = path.resolve(import.meta.dirname, '..');
const nodeRequire = createRequire(import.meta.url);

function load(file: string, mocks: Record<string, unknown>): Record<string, any> {
  const output = ts.transpileModule(readFileSync(path.join(root, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
    fileName: file,
  }).outputText;
  const exports = {};
  new Function('require', 'exports', output)((name: string): any => {
    if (name in mocks) return mocks[name];
    if (name.startsWith('node:') || name === 'path') return nodeRequire(name);
    return new Proxy({}, { get: (_target, property) => property === '__esModule' ? true
      : () => { throw new Error(`Unexpected use of ${name}.${String(property)} in ${file}`); } });
  }, exports);
  return exports;
}

function world(options: { admin?: boolean; csrf?: boolean; settings?: DriveSettings; groups?: string[] } = {}) {
  let settings = options.settings ?? emptyDriveSettings();
  let reconciles = 0;
  const service = load('src/lib/drive/service.ts', {
    './constants': { DRIVE_CONFIG_FILE: 'config.json', DRIVE_STATE_DIR: '/nowhere', HOME_POOL: 'default' },
    './config': { mayUseDrive: () => true },
    './keeper': { withDriveLock: (work: () => unknown) => Promise.resolve().then(work), requestDriveReconcile: () => { reconciles += 1; } },
    './settings': { readDriveSettings: async () => structuredClone(settings),
      writeDriveSettings: async (next: DriveSettings) => { settings = parseDriveSettings(JSON.parse(JSON.stringify(next))); } },
    './versions': versions,
    '@/lib/market/storage': { listSharedFolderVolumes: async () => (options.groups ?? ['media', 'downloads'])
      .map(group => ({ group, pool: 'default', name: `ye-shared-${group}`, sizeBytes: 0 })) },
  });
  const http = load('src/lib/drive/http.ts', { 'next/server': { NextResponse } });
  const route = load('src/app/api/drive/versions/route.ts', {
    'next/server': { NextResponse },
    '@/lib/auth/rbac': {
      requireAdminCsrf: async () => {
        if (options.admin === false) return { error: NextResponse.json({ error: 'Admin access required' }, { status: 403 }) };
        if (options.csrf === false) return { error: NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 }) };
        return { session: { username: 'anna' } };
      },
    },
    '@/lib/drive/service': service,
    '@/lib/drive/http': http,
  });
  const patch = async (body: unknown) => {
    const response: Response = await route.PATCH(new Request('http://box/api/drive/versions', { method: 'PATCH',
      body: typeof body === 'string' ? body : JSON.stringify(body) }));
    return { status: response.status, body: await response.json() };
  };
  return { patch, service, get settings() { return settings; }, get reconciles() { return reconciles; } };
}

test('an admin switches Homes and spaces; null puts the default back; the keeper runs soon after', async () => {
  const box = world();
  assert.deepEqual(await box.patch({ homes: false, spaces: { downloads: true, media: false } }), { status: 200, body: { success: true } });
  assert.deepEqual(box.settings.versions, { homes: false, spaces: { downloads: true, media: false } });
  assert.equal(box.reconciles, 1);
  assert.equal((await box.patch({ homes: null, spaces: { media: null } })).status, 200);
  assert.deepEqual(box.settings.versions, { spaces: { downloads: true } });
  assert.equal((await box.patch({ spaces: { downloads: null } })).status, 200);
  assert.equal(box.settings.versions, undefined);
  // The rest of the settings stays.
  const kept = world({ settings: { ...emptyDriveSettings(), defaultHomeLimitBytes: 5 * 1024 ** 3, shared: { media: { members: 'everyone' } } } });
  await kept.patch({ homes: false });
  assert.equal(kept.settings.defaultHomeLimitBytes, 5 * 1024 ** 3);
  assert.deepEqual(kept.settings.shared, { media: { members: 'everyone' } });
});

test('only an admin, only with the CSRF token', async () => {
  for (const options of [{ admin: false }, { csrf: false }]) {
    const box = world(options);
    assert.equal((await box.patch({ homes: false })).status, 403);
    assert.equal(box.settings.versions, undefined);
  }
});

test('a space the box does not have is 404, a wrong body 400, and nothing changes', async () => {
  const box = world();
  assert.deepEqual(await box.patch({ spaces: { films: true } }), { status: 404, body: { error: 'No such space', code: 'no_such_folder' } });
  assert.equal((await box.patch({ spaces: { 'Bad Name': true } })).status, 404);
  for (const body of [{}, { homes: 'yes' }, { spaces: { media: 1 } }, { spaces: [true] }, { homes: true, other: 1 }, 'not json', null]) {
    assert.equal((await box.patch(body)).status, 400, JSON.stringify(body));
  }
  assert.equal(box.settings.versions, undefined);
  assert.equal(box.reconciles, 0);
});

test('the overview: what is on, the room versions take, and the guard\'s note while it is recent', () => {
  const now = new Date('2026-12-21T10:00:00Z');
  const overview = world().service.versionsOverview({
    settings: { ...emptyDriveSettings(), versions: { spaces: { downloads: false } } },
    homes: [{ pool: 'default', name: 'ye-home-a' }, { pool: 'default', name: 'ye-home-b' }],
    shared: [{ group: 'media', pool: 'default', name: 'ye-shared-media' }, { group: 'media', pool: 'usb', name: 'ye-shared-media' },
      { group: 'downloads', pool: 'default', name: 'ye-shared-downloads' }, { group: 'music', pool: 'default', name: 'ye-shared-music' },
      { group: 'photos', pool: 'card', name: 'ye-shared-photos' }, { group: 'scans', pool: 'default', name: 'ye-shared-scans' },
      { group: 'scans', pool: 'card', name: 'ye-shared-scans' }],
    bytes: new Map([['default/ye-home-a', 100], ['default/ye-home-b', 50], ['default/ye-shared-media', 7], ['usb/ye-shared-media', 3],
      ['default/ye-shared-music', 5], ['default/ye-shared-scans', 2]]),
    state: { schema: 'youeye.drive-versions-state.v1', pools: {
      default: { note: { at: '2026-12-20T10:00:00Z', deleted: 4, free: 0.13 } },
      usb: { note: { at: '2026-11-01T10:00:00Z', deleted: 9, free: 0.1 }, paused: '2026-12-21T09:00:00Z' },
      card: { notZfs: true } } },
    homesOnZfs: true,
    household: { folders: { torrents: { space: 'media', at: 'torrents', names: { en: 'T', ru: 'T', es: 'T', de: 'T', fr: 'T' }, icon: 'download', working: true } } },
    apps: [{ whole: ['music'], household: [] }],
    now,
  });
  assert.deepEqual(overview, {
    available: true,
    homes: { on: true, chosen: null, bytes: 150 },
    spaces: [
      { group: 'downloads', on: false, chosen: false, defaultOn: true, bytes: null },
      { group: 'media', on: false, chosen: null, defaultOn: false, bytes: 10 },
      // An app from before the household folders has it whole.
      { group: 'music', on: false, chosen: null, defaultOn: false, bytes: 5 },
      // Its storage keeps none; one that is on two locations keeps them where it can.
      { group: 'photos', on: true, chosen: null, defaultOn: true, bytes: 0, available: false },
      { group: 'scans', on: true, chosen: null, defaultOn: true, bytes: 2 },
    ],
    note: { at: '2026-12-20T10:00:00Z', deleted: 4, free: 0.13 },
    pausedSince: '2026-12-21T09:00:00Z',
  });
});

test('Settings: a space whose storage keeps no versions says so and has no switch; one apps may keep downloads in is off', () => {
  const React = nodeRequire('react');
  const text = JSON.parse(readFileSync(path.join(root, 'messages/en.json'), 'utf8')).driveAdmin.versions as Record<string, string>;
  const translate = (key: string, values: Record<string, string> = {}) => {
    assert.ok(text[key], key);
    return text[key].replace(/\{(\w+)\}/g, (_, name) => values[name] ?? '');
  };
  const pass = ({ children }: any) => children;
  const { DriveVersionsSection } = load('src/components/settings-shell/drive-versions-section.tsx', {
    react: React, 'react/jsx-runtime': nodeRequire('react/jsx-runtime'), 'next-intl': { useTranslations: () => translate, useLocale: () => 'en' },
    '@/components/ui/alert': { Alert: pass, AlertDescription: pass },
    '@/components/ui/switch': { Switch: (props: any) => React.createElement('input', { type: 'checkbox', role: 'switch', checked: props.checked, readOnly: true, 'aria-label': props['aria-label'] }) },
  });
  const space = (group: string, extra: object) => ({ group, on: true, chosen: null, defaultOn: true, bytes: 0, ...extra });
  const html: string = nodeRequire('react-dom/server').renderToStaticMarkup(React.createElement(DriveVersionsSection, {
    versions: { available: true, homes: { on: true, chosen: null, bytes: 1 }, note: null, pausedSince: null,
      spaces: [space('photos', { available: false }), space('music', { on: false, defaultOn: false }), space('scans', { bytes: 2 })] },
    nameOf: (group: string) => group, format: (bytes: number) => `${bytes} B`, change: async () => {}, onChanged: async () => {},
  }));
  const [, photos, music, scans] = html.split('<li').slice(1);
  assert.ok(photos.includes(text.spaceNeedsZfs.replace("'", '&#x27;')), photos);
  assert.equal(photos.includes('role="switch"'), false);
  assert.ok(music.includes(text.offDefault), music);
  assert.match(music, /role="switch"/);
  assert.ok(scans.includes('On, versions take 2 B'), scans);
});

test('a switch sends the choice, or null when it goes back to the default', () => {
  const output = ts.transpileModule(readFileSync(path.join(root, 'src/components/settings-shell/drive-versions-section.tsx'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
    fileName: 'drive-versions-section.tsx',
  }).outputText;
  const exports: Record<string, any> = {};
  new Function('require', 'exports', output)(() => ({}), exports);
  const change = exports.versionsChange;
  assert.deepEqual(change({ kind: 'homes' }, false), { homes: false });
  assert.deepEqual(change({ kind: 'homes' }, true), { homes: null });
  assert.deepEqual(change({ kind: 'space', group: 'media', defaultOn: true }, false), { spaces: { media: false } });
  assert.deepEqual(change({ kind: 'space', group: 'media', defaultOn: true }, true), { spaces: { media: null } });
  assert.deepEqual(change({ kind: 'space', group: 'work', defaultOn: false }, true), { spaces: { work: true } });
  assert.deepEqual(change({ kind: 'space', group: 'work', defaultOn: false }, false), { spaces: { work: null } });
});

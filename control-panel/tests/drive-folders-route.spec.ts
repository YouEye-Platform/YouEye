/**
 * Who sees a Library folder and whether they may change it (PATCH /settings/api/drive/folders/<id>): admins only, with
 * a CSRF token; a folder the box doesn't have and people who are not here are refused; what is not sent stays.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

import { driveErrorResponse } from '../src/lib/drive/http';
import { DriveRequestError, withLibraryFolder } from '../src/lib/drive/service';
import { emptyDriveSettings, parseDriveSettings } from '../src/lib/drive/settings';

const ANNA = '11111111-1111-4111-8111-111111111111';
const BEN = '22222222-2222-4222-8222-222222222222';
const GONE = '33333333-3333-4333-8333-333333333333';
const BOX = { folders: { movies: { space: 'media' }, music: { space: 'media' } }, people: [ANNA, BEN] };

function route(gate: 'admin' | 'person' | 'no token') {
  const source = readFileSync(path.join(process.env.CONTROL_PANEL_ROOT || process.cwd(), 'src/app/api/drive/folders/[id]/route.ts'), 'utf8');
  const exports: { PATCH?: (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response> } = {};
  let settings = emptyDriveSettings();
  const mocks: Record<string, unknown> = {
    'next/server': { NextResponse: { json: Response.json } },
    '@/lib/auth/rbac': { requireAdminCsrf: async () => gate === 'admin' ? { session: { isAdmin: true } }
      : { error: Response.json({ error: gate === 'person' ? 'Forbidden' : 'Invalid CSRF token' }, { status: 403 }) } },
    '@/lib/drive/http': { driveErrorResponse },
    '@/lib/drive/service': { setLibraryFolder: async (id: string, change: object) => { settings = withLibraryFolder(settings, id, change, BOX); } },
  };
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
    { exports, Response, require(name: string) {
      if (name in mocks) return mocks[name];
      throw new Error(`unexpected import ${name}`);
    } });
  return {
    async patch(id: string, body: unknown) {
      const request = new Request('http://cp.test/', { method: 'PATCH', body: typeof body === 'string' ? body : JSON.stringify(body) });
      return (await exports.PATCH!(request, { params: Promise.resolve({ id }) })).status;
    },
    folders: () => settings.folders,
  };
}

test('an admin sets who sees a folder and its level, one or both; what is not sent stays', async () => {
  const { patch, folders } = route('admin');
  assert.equal(await patch('movies', { members: 'admins' }), 200);
  assert.equal(await patch('movies', { level: 'view' }), 200);
  assert.deepEqual(folders(), { movies: { members: 'admins', level: 'view' } });
  assert.equal(await patch('movies', { members: [BEN, ANNA, BEN], level: 'edit' }), 200);
  assert.equal(await patch('music', { level: 'edit' }), 200);
  assert.deepEqual(folders(), { movies: { members: [ANNA, BEN], level: 'edit' }, music: { level: 'edit' } });
});

test('someone who is not an admin, or a request without a token, changes nothing', async () => {
  for (const gate of ['person', 'no token'] as const) {
    const { patch, folders } = route(gate);
    assert.equal(await patch('movies', { members: 'everyone' }), 403);
    assert.deepEqual(folders(), {});
  }
});

test('an unknown folder, an unknown person and what can\'t be meant are refused', async () => {
  const { patch, folders } = route('admin');
  for (const id of ['books', '__proto__', 'constructor', '../movies', '']) assert.equal(await patch(id, { level: 'view' }), 404, id);
  for (const body of [{}, null, 'no json', [], { members: 'nobody' }, { members: null }, { members: [GONE] }, { members: [1] }, { members: ['../x'] },
    { level: 'read' }, { level: null }, { members: 'everyone', level: 'admin' }]) {
    assert.equal(await patch('movies', body), 400, JSON.stringify(body));
  }
  assert.deepEqual(folders(), {});
});

test('someone removed since stays on a list without refusing the next change', () => {
  const settings = { ...emptyDriveSettings(), folders: { movies: { members: [ANNA, GONE] } } };
  assert.deepEqual(withLibraryFolder(settings, 'movies', { members: [GONE, BEN] }, BOX).folders.movies.members, [BEN, GONE]);
  assert.throws(() => withLibraryFolder(settings, 'music', { members: [GONE] }, BOX), DriveRequestError);
  // A folder with no list of its own shows its space's.
  const space = { ...emptyDriveSettings(), shared: { media: { members: [ANNA, GONE] } } };
  assert.deepEqual(withLibraryFolder(space, 'music', { members: [ANNA, GONE, BEN] }, BOX).folders.music.members, [ANNA, BEN, GONE]);
});

test('the settings file keeps what it understands of each folder', () => {
  const folders = { movies: { members: 'admins', level: 'view' }, music: { members: [BEN, ANNA], level: 'all' }, books: { members: 3 },
    '../x': { level: 'view' }, tv: { level: 'edit' } };
  assert.deepEqual(parseDriveSettings({ folders }).folders,
    { movies: { members: 'admins', level: 'view' }, music: { members: [ANNA, BEN] }, tv: { level: 'edit' } });
  assert.deepEqual(parseDriveSettings({ shared: {} }).folders, {});
});

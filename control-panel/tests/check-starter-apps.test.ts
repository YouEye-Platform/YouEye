// Run: node --import tsx --test tests/check-starter-apps.test.ts
// scripts/check-starter-apps.ts against a fixture Market checkout: a starter app is checked against the checkout's own
// dictionary of household folders (catalog.yaml), with the box's words when the box would refuse it.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { stringify } from 'yaml';
import { STARTER_APP_IDS } from '../src/lib/setup/starter-apps';
import { appYAML } from './fixtures/app-format';

const root = process.env.CONTROL_PANEL_ROOT ?? path.resolve(__dirname, '..');
const names = (en: string) => ({ en, ru: en, es: en, de: en, fr: en });
const CATALOG = { schema: 'youeye.catalog.v1' };
const folders = { movies: { names: names('Movies'), icon: 'film', space: 'media', at: 'media/movies' } };
const media = (whole?: string[]) => ({ names: names('Media'), ...(whole ? { whole } : {}) });

/** A checkout with every starter app; `jellyfin` and the catalog as the test gives them. */
function checkout(t: TestContext, catalog: Record<string, unknown> | null, jellyfin: Record<string, unknown> = {}): string {
  const repo = mkdtempSync(path.join(tmpdir(), 'starter-market-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  for (const id of STARTER_APP_IDS) {
    mkdirSync(path.join(repo, 'apps', id), { recursive: true });
    writeFileSync(path.join(repo, 'apps', id, 'youeye-app.yaml'), appYAML({ id, name: id, ...(id === 'jellyfin' ? jellyfin : {}) }));
  }
  if (catalog) writeFileSync(path.join(repo, 'catalog.yaml'), stringify(catalog, { aliasDuplicateObjects: false }));
  return repo;
}

function check(repo: string, ...args: string[]) {
  const run = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/check-starter-apps.ts', repo, ...args], { cwd: root, encoding: 'utf8' });
  return { status: run.status, jellyfin: run.stdout.split('\n').find((line) => line.includes('jellyfin')) ?? '', out: run.stdout + run.stderr };
}

const WHOLE = { requires: { youeye: '>=0.12.0' }, shared: { media: '/media' } };

test('an app that mounts all of Media fails with the box\'s words unless the Market lists it', (t) => {
  const refused = check(checkout(t, { ...CATALOG, spaces: { media: media(['radarr']) }, folders }, WHOLE));
  assert.equal(refused.status, 1, refused.out);
  assert.match(refused.jellyfin, /^FAIL {2}jellyfin: folders: Only apps the Market lets change all of Media may use it whole/);
  assert.match(refused.out, /1 failed/);

  const repo = checkout(t, { ...CATALOG, spaces: { media: media(['jellyfin']) }, folders }, WHOLE);
  const listed = check(repo);
  assert.equal(listed.status, 0, listed.out);
  assert.match(listed.jellyfin, /^ok {4}jellyfin/);

  // The same from a git ref, whatever the working tree holds.
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  writeFileSync(path.join(repo, 'catalog.yaml'), stringify({ ...CATALOG, spaces: { media: media() }, folders }));
  git('add', '-A');
  git('commit', '-q', '-m', 'Fixture');
  writeFileSync(path.join(repo, 'catalog.yaml'), stringify(CATALOG));
  assert.match(check(repo, '--ref', 'main').jellyfin, /^FAIL {2}jellyfin: folders: Only apps the Market lets change all of Media/);
});

test('a folder the dictionary doesn\'t know fails; one it knows passes', (t) => {
  const uses = (kind: string) => ({ requires: { youeye: '>=0.12.0' }, folders: { [kind]: `/${kind}` } });
  const dictionary = { ...CATALOG, spaces: { media: media() }, folders };
  const unknown = check(checkout(t, dictionary, uses('comics')));
  assert.equal(unknown.status, 1, unknown.out);
  assert.match(unknown.jellyfin, /doesn't know yet: comics/);
  assert.equal(check(checkout(t, dictionary, uses('movies'))).status, 0);
});

test('a Market without a dictionary, or without a catalog, passes as before; a broken catalog fails', (t) => {
  assert.equal(check(checkout(t, CATALOG)).status, 0);
  assert.equal(check(checkout(t, null)).status, 0);
  const broken = check(checkout(t, { schema: 'youeye.catalog.v9' }));
  assert.equal(broken.status, 1);
  assert.match(broken.out, /catalog\.yaml/);
});

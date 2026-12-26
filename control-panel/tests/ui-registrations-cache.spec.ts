// The reconciler's read of the dashboard's registrations (a psql exec in youeye-postgres) is kept between passes:
// until the Control Panel writes a registration, youeye-ui or youeye-postgres starts again, or 10 minutes.
// Run: node --import tsx --test tests/ui-registrations-cache.spec.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const root = process.env.CONTROL_PANEL_ROOT || path.join(import.meta.dirname, '..');
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');

/** A copy of the module, as one Next bundle has it; copies given the same `globalThis` share their state. */
function load(globals: object) {
  const exports: any = {};
  runInNewContext(ts.transpileModule(read('src/lib/market/ui-registrations-cache.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, { exports, globalThis: globals, Symbol, Date, Map });
  return exports as {
    UI_REGISTRATIONS_MAX_AGE_MS: number;
    forgetUIRegistrations(): void;
    uiRegistrationsFor(key: string, read: () => Promise<Map<string, unknown>>, now?: number): Promise<{ list: Map<string, unknown>; fresh: boolean }>;
  };
}

test('kept for the same starts of the dashboard and its database, up to 10 minutes', async () => {
  const cache = load({});
  let reads = 0;
  const readList = async () => { reads++; return new Map([['memos', null]]); };
  const at = 1_000_000;
  const first = await cache.uiRegistrationsFor('ui1|pg1', readList, at);
  assert.deepEqual([first.fresh, reads], [true, 1]);
  const again = await cache.uiRegistrationsFor('ui1|pg1', readList, at + 30_000);
  assert.deepEqual([again.fresh, reads], [false, 1]);
  assert.equal(again.list, first.list);
  await cache.uiRegistrationsFor('ui1|pg1', readList, at + cache.UI_REGISTRATIONS_MAX_AGE_MS - 1);
  assert.equal(reads, 1);
  assert.equal((await cache.uiRegistrationsFor('ui1|pg1', readList, at + cache.UI_REGISTRATIONS_MAX_AGE_MS)).fresh, true, '10 minutes');
  assert.equal(reads, 2);
  assert.equal((await cache.uiRegistrationsFor('ui2|pg1', readList, at + cache.UI_REGISTRATIONS_MAX_AGE_MS + 1)).fresh, true, 'the dashboard started again');
  assert.equal((await cache.uiRegistrationsFor('ui2|pg2', readList, at + cache.UI_REGISTRATIONS_MAX_AGE_MS + 2)).fresh, true, 'its database started again');
  assert.equal(reads, 4);
});

test('a write in any bundle makes the next pass read again, also when it landed while a read ran', async () => {
  const shared = {};
  const reconciler = load(shared);
  const installRoute = load(shared);
  let reads = 0;
  let release!: () => void;
  let gate: Promise<void> | null = null;
  const readList = async () => { reads++; if (gate) await gate; return new Map(); };
  await reconciler.uiRegistrationsFor('k', readList, 1);
  installRoute.forgetUIRegistrations();
  assert.equal((await reconciler.uiRegistrationsFor('k', readList, 2)).fresh, true);
  assert.equal(reads, 2);
  // A read that began before a write and ended after it is used once, never kept.
  gate = new Promise((resolve) => { release = resolve; });
  installRoute.forgetUIRegistrations();
  const pending = reconciler.uiRegistrationsFor('k', readList, 3);
  installRoute.forgetUIRegistrations();
  release();
  assert.equal((await pending).fresh, true);
  gate = null;
  assert.equal((await reconciler.uiRegistrationsFor('k', readList, 4)).fresh, true, 'not kept: read again');
  assert.equal(reads, 4);
  // A failed read is not kept either.
  const failing = async () => { throw new Error('psql failed'); };
  await assert.rejects(reconciler.uiRegistrationsFor('other', failing, 5), /psql failed/);
  assert.equal((await reconciler.uiRegistrationsFor('other', readList, 6)).fresh, true);
});

test('every registration write of the Control Panel forgets the kept list once it is done', () => {
  const writes: Array<[string, RegExp]> = [
    ['src/lib/market/engine.ts', /api\/v1\/apps\/register`/],
    ['src/lib/market/engine.ts', /api\/v1\/apps\/\$\{encodeURIComponent\(appId\)\}\/unregister`/],
    ['src/lib/market/reconciler.ts', /api\/v1\/apps\/register`/],
    ['src/lib/market/reconciler.ts', /api\/v1\/apps\/\$\{appId\}\/unregister`/],
    ['src/lib/market/uninstaller.ts', /api\/v1\/apps\/\$\{appId\}\/unregister`/],
    ['src/lib/bridges/manager.ts', /api\/ui-bridge\/app-connections`/],
  ];
  for (const [file, url] of writes) {
    const source = read(file);
    const at = source.search(url);
    assert.ok(at > 0, `${file}: ${url}`);
    // The same fetch call ends in the forget: no other call or statement in between.
    const end = source.indexOf('}).finally(forgetUIRegistrations);', at);
    assert.ok(end > at, `${file}: ${url}`);
    assert.doesNotMatch(source.slice(at, end), /fetch\(|\n\s*\}\);/, `${file}: ${url}`);
  }
  // Every fetch to the dashboard's registration or connection endpoints is one of those.
  for (const file of ['src/lib/market/engine.ts', 'src/lib/market/reconciler.ts', 'src/lib/market/uninstaller.ts', 'src/lib/bridges/manager.ts']) {
    const count = (read(file).match(/api\/v1\/apps\/(register|\$\{[^}]+\}\/unregister)`|api\/ui-bridge\/app-connections`/g) ?? []).length;
    const forgets = (read(file).match(/\.finally\(forgetUIRegistrations\)/g) ?? []).length;
    assert.equal(forgets, count, file);
  }
  const restore = read('src/lib/backup/postgres.ts');
  const replace = restore.slice(restore.indexOf('export async function replacePlatformDatabase'), restore.indexOf('export async function replaceIdentityDatabase'));
  assert.match(replace, /if \(database === 'youeye_ui'\) \{\s*forgetUIRegistrations\(\);/, 'a restored dashboard database is read again');
});

test('the reconciler keys the list on the starts of youeye-ui and youeye-postgres, and repairs only with a list read in the pass', () => {
  const source = read('src/lib/market/reconciler.ts');
  assert.match(source, /const registrationsKey = `\$\{startOf\(UI_CONTAINER\)\}\|\$\{startOf\(POSTGRES_CONTAINER\)\}`;/);
  assert.match(source, /uiRegistrationsFor\(registrationsKey, listUIRegistrations\)/);
  assert.match(source, /reconcileUIRegistration\(meta, registrations\?\.fresh \? uiRegistrations : null\)/);
  assert.match(source, /lastStart: typeof instance\.last_used_at === 'string'/);
});

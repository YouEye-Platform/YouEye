/** The description of an app whose data is kept (kept-source.ts): what the record gets, and what it never stops. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fitKeptSources, keptManifest, noteKeptSource } from '../src/lib/market/kept-source';
import { validateRetainedMetadata } from '../src/lib/admission/retained-data';
import type { InstallMetadata } from '../src/lib/market/types';
import { appFixture, marketNativeFixture } from './fixtures/app-format';

const app = appFixture({ version: '1.0.0' }, { 'setup/install.yaml': { schema: 'youeye.setup.v1', for: 'install', steps: [{ wait: { http: '/health' } }] } });
const record = (changes: Partial<InstallMetadata> = {}) => ({ appId: 'demo', installationId: '10000000-0000-4000-8000-000000000001',
  installedVersion: '1.0.0', manifestDigest: app.frozen!.digest, integration: 'basic', databaseMode: 'none',
  containers: [{ name: 'main', containerName: 'app-demo', type: 'oci' }], ...changes }) as InstallMetadata;

test('the record holds the installed version\'s source, and its digest matches', async () => {
  const kept = record();
  assert.equal(await noteKeptSource(kept, async () => app), true);
  assert.deepEqual(kept.keptSource, app.frozen);
  assert.equal(keptManifest(kept)!.frozen!.digest, kept.manifestDigest);
  assert.equal(await noteKeptSource(kept, async () => { throw new Error('the row is gone'); }), false, 'one that is there stays');
  assert.deepEqual(kept.keptSource, app.frozen);
});

test('a native app\'s record: the listing\'s digest with the release\'s own version', async () => {
  const native = marketNativeFixture({ version: '1.0.0' });
  native.version = native.frozen!.version = '1.0.0-dev.2';
  const kept = record({ installedVersion: '1.0.0-dev.2', manifestDigest: native.frozen!.digest, integration: 'native' });
  assert.equal(await noteKeptSource(kept, async () => native), true);
  assert.equal(keptManifest(kept)!.version, '1.0.0-dev.2');
  assert.equal(keptManifest({ ...kept, installedVersion: '1.0.0' }), undefined, 'another version than the record\'s');
});

test('a description that cannot be read, does not match or is too large is left out, and nothing fails', async () => {
  const unread = record();
  assert.equal(await noteKeptSource(unread, async () => { throw new Error('no answer'); }), false);
  assert.equal('keptSource' in unread, false);
  const other = record({ manifestDigest: `sha256:${'b'.repeat(64)}` });
  assert.equal(await noteKeptSource(other, async () => app), false);
  assert.equal('keptSource' in other, false);
  const stale = record({ keptSource: { ...app.frozen!, manifest: app.frozen!.manifest.replace('8080', '8081') } });
  assert.equal(await noteKeptSource(stale, async () => app), true, 'one that does not match is replaced');
  assert.deepEqual(stale.keptSource, app.frozen);
  const large = record({ notes: 'x'.repeat(4 * 1024 * 1024) } as Partial<InstallMetadata>);
  assert.equal(await noteKeptSource(large, async () => app), false);
  assert.equal('keptSource' in large, false);
});

test('a Control Panel that does not know the field accepts the record', () => {
  const kept = record({ keptSource: app.frozen, retainedRoots: { schemaVersion: 1, state: 'ready', roots: [{ sourceName: 'app-demo',
    retainedName: 'ye-retained-10000000000040008000000000000001-0', ownerId: '10000000-0000-4000-8000-000000000002', pool: 'default' }] } });
  validateRetainedMetadata(kept);
  // The checks look at the fields they know: one nobody knows passes the same way.
  validateRetainedMetadata({ ...kept, keptSource: undefined, somethingNew: { any: 'thing' } } as InstallMetadata);
});

test('a backup\'s inventory stays readable: the largest descriptions stay out first', () => {
  const sized = (appId: string, size: number) => record({ appId, keptSource: { ...app.frozen!, manifest: 'x'.repeat(size) } });
  const records = [sized('small', 100), sized('large', 9000), sized('middle', 3000)];
  assert.deepEqual(fitKeptSources(records, 100_000), records);
  const fitted = fitKeptSources(records, 5000);
  assert.deepEqual(fitted.map((entry) => [entry.appId, 'keptSource' in entry]), [['small', true], ['large', false], ['middle', true]]);
  assert.ok(records[1].keptSource, 'the records themselves stay as they are');
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeIncus, loadUpdateProvider } from './fixtures/update-provider-harness';
import { fixture as postgresFixture } from './fixtures/app-update-postgres';
import * as postgresUpdate from '../src/lib/market/update-postgres';

const OPERATION = '11111111-2222-4333-8444-555555555555';

/**
 * An app with a database in the platform's PostgreSQL, whose update a power loss cut off: `published` is the version
 * its registration holds by then, `recorded` the one in its install record. Reading the registration fails while the
 * two disagree, as the real one does in a Control Panel that has just started.
 */
async function cutUpdate(published: string, recorded: string) {
  const pg = postgresFixture('fixture', OPERATION);
  const incus = fakeIncus();
  incus.addInstance('app-fixture', 'Running');
  const app = (appId: string, version: string) => ({ appId, installedVersion: version, databaseMode: 'shared',
    databaseName: appId, databaseUser: appId, containers: [{ name: 'main', containerName: `app-${appId}`, type: 'oci' }] });
  const manifest = (appId: string, version: string) => ({ metadata: { id: appId }, version,
    database: { mode: 'shared', name: '${app.id}', user: '${app.id}' }, containers: [{ name: 'main', type: 'oci' }] });
  const instances = [...incus.instances.values()].map((i) => structuredClone(i));
  incus.addInstance(pg.scope.engine, 'Running');
  const installed = [app('fixture', recorded)];
  const registered = new Map([['fixture', published]]);
  const plan = { metadata: app('fixture', '1.0.0'), manifest: manifest('fixture', '1.0.0'), postgres: pg.scope, instances };
  const record = { id: OPERATION, appId: 'fixture', phase: 'verifying', originalRunning: { 'app-fixture': true },
    steps: [{ id: 'oci-replace-0', phase: 'applying', state: 'completed' },
      { id: 'publish-ui-manifest', phase: 'verifying', state: 'completed' }] };
  const provider = new (loadUpdateProvider(incus, {
    '@/lib/incus/server': { incusRequest: async (method: string, path: string, body?: unknown) =>
      path === '/1.0/networks/incusbr0' ? { type: 'sync', metadata: { config: { 'ipv4.address': '10.0.0.1/24' } } }
        : incus.incusRequest(method, path, body) },
    './metadata': { readInstallMetadata: async (id: string) => installed.find((a) => a.appId === id) ?? null,
      listInstalledApps: async () => installed },
    './frozen-manifest': { readFrozenUpdateManifest: async (id: string, version: string) => {
      if (registered.get(id) !== version) throw new Error('Installed manifest and recorded runtime version disagree.');
      return manifest(id, version);
    } },
    './update-postgres': { ...postgresUpdate,
      incusAppUpdatePostgresIO: (runtime: postgresUpdate.AppUpdatePostgresIO['runtime']) => ({ ...pg.io, runtime }) },
  }).IncusAppUpdateProvider)();
  // The fence of the update's start; its new version then ran with the database open.
  const fence = await pg.fence();
  await pg.provider.unfence(fence, 'apply');
  provider.load = () => plan;
  provider.workspace = () => ({ get: () => Buffer.from(JSON.stringify(fence)), put() {} });
  provider.ingress = async () => {};
  provider.bootFence = async () => {};
  provider.stopForRecovery = async (_record: unknown, _plan: unknown, name: string) => {
    incus.instances.get(name)!.status = 'Stopped';
  };
  return { provider, record, pg, incus, installed, registered, app };
}

test('power lost after the new manifest was published and before the install record: the recovery closes the database', async () => {
  const f = await cutUpdate('2.0.0', '1.0.0');
  await f.provider.fenceRecovery(f.record);
  assert.equal(f.incus.instances.get('app-fixture')!.status, 'Stopped');
  assert.equal(f.pg.catalog.allowConnections, false);
  assert.equal(f.pg.catalog.connectionLimit, 0);
});

test('power lost with both records old, both new, or while a rollback put them back: the same', async () => {
  for (const [published, recorded] of [['1.0.0', '1.0.0'], ['2.0.0', '2.0.0'], ['1.0.0', '2.0.0']]) {
    const f = await cutUpdate(published, recorded);
    await f.provider.fenceRecovery(f.record);
    assert.equal(f.pg.catalog.allowConnections, false, `${published} published, ${recorded} recorded`);
  }
});

test('another app whose records disagree still stops the recovery: it could use this database', async () => {
  const f = await cutUpdate('2.0.0', '1.0.0');
  f.installed.push(f.app('other', '1.0.0'));
  f.registered.set('other', '3.0.0');
  await assert.rejects(f.provider.fenceRecovery(f.record), /runtime-observation-failed/);
  assert.equal(f.pg.catalog.allowConnections, true);
});

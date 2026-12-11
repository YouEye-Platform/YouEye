import assert from 'node:assert/strict';
import test from 'node:test';
import { containerOrder, fakeIncus, loadSnapshot, loadSource, ociApp, ociImageMetadata } from './fixtures/update-provider-harness';

function box(...running: string[]) {
  const incus = fakeIncus();
  for (const name of running) incus.addInstance(name, 'Running');
  return incus;
}

test('a credential quiesce stops the app in stop order, the database last with its long timeout', async () => {
  const incus = box('app-immich-main', 'app-immich-postgres', 'app-immich-valkey', 'app-other');
  const probe = loadSource('lib/apps/service-credential-probe.ts', (name) => ({
    '../incus/snapshot': loadSnapshot(incus),
    './container-order': containerOrder(),
  } as Record<string, unknown>)[name] ?? {});
  const containers = [
    { name: 'main', containerName: 'app-immich-main', type: 'oci', primary: true },
    { name: 'postgres', containerName: 'app-immich-postgres', type: 'oci', role: 'database' },
    { name: 'valkey', containerName: 'app-immich-valkey', type: 'oci' },
  ];
  await probe.quiesceAppCredentialRuntime(['app-immich-postgres', 'app-other', 'app-immich-valkey', 'app-immich-main'], containers);
  assert.deepEqual(incus.log, [
    'stop:app-immich-main:60', 'stop:app-immich-valkey:60', 'stop:app-immich-postgres:120', 'stop:app-other:60',
  ]);
  // Without the app's record: the given order, the default timeout.
  incus.log.length = 0;
  for (const name of ['app-immich-main', 'app-immich-postgres']) incus.instances.get(name)!.status = 'Running';
  await probe.quiesceAppCredentialRuntime(['app-immich-postgres', 'app-immich-main']);
  assert.deepEqual(incus.log, ['stop:app-immich-postgres:60', 'stop:app-immich-main:60']);
});

test('an OCI app\'s containers stop from inside, in the same order and with the same timeouts', async () => {
  const incus = fakeIncus();
  const [app, pg, valkey] = ['e5'.repeat(32), 'f6'.repeat(32), '07'.repeat(32)];
  incus.imageMetadata.set(app, ociImageMetadata(undefined, ['tini']));
  incus.imageMetadata.set(pg, ociImageMetadata('SIGINT'));
  incus.imageMetadata.set(valkey, ociImageMetadata(undefined, ['docker-entrypoint.sh']));
  incus.addInstance('app-immich-main', 'Running', { config: ociApp(app, 'tini -- start.sh') });
  incus.addInstance('app-immich-postgres', 'Running', { config: ociApp(pg) });
  incus.addInstance('app-immich-valkey', 'Running', { config: ociApp(valkey, 'docker-entrypoint.sh valkey-server') });
  // Valkey leaves nothing behind; the app's tini leaves a worker: Incus stops the rest.
  incus.appStops.set('app-immich-main', 'orphans');
  const probe = loadSource('lib/apps/service-credential-probe.ts', (name) => ({
    '../incus/snapshot': loadSnapshot(incus),
    './container-order': containerOrder(),
  } as Record<string, unknown>)[name] ?? {});
  await probe.quiesceAppCredentialRuntime(['app-immich-postgres', 'app-immich-valkey', 'app-immich-main'], [
    { name: 'main', containerName: 'app-immich-main', type: 'oci', primary: true },
    { name: 'postgres', containerName: 'app-immich-postgres', type: 'oci', role: 'database' },
    { name: 'valkey', containerName: 'app-immich-valkey', type: 'oci' },
  ]);
  assert.deepEqual(incus.log, [
    'app-stop:app-immich-main:TERM:60', 'stop:app-immich-main:60',
    'app-stop:app-immich-valkey:TERM:60',
    'app-stop:app-immich-postgres:INT:120',
  ]);
});

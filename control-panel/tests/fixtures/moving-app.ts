import { ownDatabaseApp } from './update-provider-app';
import { fakePostgres } from './fake-postgres';
import * as imageVolumes from '../../src/lib/incus/oci-image-volumes';
import { updateDigest } from '../../src/lib/market/update-workspace';
import { updateResourceKey } from '../../src/lib/market/update-journal';
import { databaseMoveReserveBytes, databaseMoveStagingVolume, type DatabaseMoveStage } from '../../src/lib/market/update-database-move';

export const DB = 'app-fixture-postgres';
export const VOLUME = 'ye-fixture-postgres-data';

/**
 * The own-database app, updating to a version whose database sidecar runs PostgreSQL 18 and declares
 * `engine_upgrade: dump-restore`; its restore point is taken (every container stopped, copies and snapshots).
 */
export async function movingApp(engineOptions: Parameters<typeof fakePostgres>[1] = {},
  setup?: (app: ReturnType<typeof ownDatabaseApp>) => void) {
  let engine!: ReturnType<typeof fakePostgres>;
  const f = ownDatabaseApp({ stubs: (incus) => {
    engine = fakePostgres(incus, engineOptions);
    return {
      './update-workspace': { updateDigest },
      './update-journal': { updateResourceKey },
      '@/lib/incus/server': { incusRequest: incus.incusRequest, execShell: engine.execShell },
      '@/lib/infrastructure/oci-network-files': { replaceSymlinkedNetworkFiles: async () => {} },
      // The new image declares `VOLUME /var/lib/postgresql`, as PostgreSQL 18's does.
      '@/lib/incus/oci-image-volumes': { ...imageVolumes,
        applyImageVolumeDevices: (name: string, image: string, deps: Parameters<typeof imageVolumes.applyImageVolumeDevices>[2]) =>
          imageVolumes.applyImageVolumeDevices(name, image, { ...deps!, read: async () => ['/var/lib/postgresql'] }) },
      './platform-env': { platformVariables: async () => ({}), withPlatformVariables: (env: Record<string, string>) => env },
      './update-configuration': {
        updateEnvironment: (_old: unknown, declared: Record<string, string>, installed: Record<string, string> = {}) =>
          ({ ...installed, ...declared }),
        resolveUpdateTemplate: (value: string) => value,
      },
      './config-writer': { writeAllConfigFiles: async () => {} },
    };
  } });
  const target = structuredClone(f.plan.manifest) as any;
  target.version = '2.0.0';
  target.database.engineUpgrade = 'dump-restore';
  target.containers[3].image = 'postgres:18-vector';
  target.containers[3].environment = { POSTGRES_USER: 'postgres', PGDATA: '/var/lib/postgresql/data' };
  target.configFiles = [];
  (f.plan as any).databaseMove = { container: DB, spec: 'postgres', pool: 'default', volume: VOLUME,
    dataPath: '/var/lib/postgresql/data', adminUser: 'postgres', reservedBytes: databaseMoveReserveBytes(1 << 30) };
  // The engine's data volume, mounted below the new image's `VOLUME /var/lib/postgresql`.
  const db = f.incus.instances.get(DB)!;
  db.devices.pgdata = { type: 'disk', pool: 'default', source: VOLUME, path: '/var/lib/postgresql/data' };
  db.expanded_devices = structuredClone(db.devices);
  for (const name of f.incus.volumes.keys()) f.incus.trackDevices.add(name);
  for (const name of f.containers.slice(0, 2)) {
    const instance = f.incus.instances.get(name)!;
    instance.devices.data = { type: 'disk', pool: 'default', source: 'ye-fixture-main-data', path: '/data' };
    instance.expanded_devices = structuredClone(instance.devices);
  }
  for (const i of f.plan.instances) Object.assign(i, structuredClone(f.incus.instances.get(i.name)!));
  f.payloads.set('plan', Buffer.from(JSON.stringify(f.plan)));
  setup?.(f);
  await f.prepare();
  f.record.phase = 'applying';
  f.events.length = 0;
  // Each stage is one step of the apply phase, recorded before it runs (transaction.mutate).
  const stage = async (name: DatabaseMoveStage) => {
    const step = { id: `database-move-${name}`, phase: 'applying', state: 'intent' };
    f.record.steps.push(step);
    const result = await f.provider.moveOwnDatabase(f.record, name, { image: 'postgres:18-vector',
      local: { fingerprint: 'pg18-fingerprint', reference: 'postgres:18-vector' }, target, context: {},
      // The new image's own variables; Incus's rebuild keeps the old image's.
      imageEnv: { PATH: '/usr/bin:/usr/lib/postgresql/18/bin', PG_MAJOR: '18', PGDATA: '/var/lib/postgresql/18/docker' } });
    step.state = 'completed';
    return result;
  };
  const staging = databaseMoveStagingVolume(VOLUME, f.record.id);
  return { ...f, engine, target, stage, staging };
}

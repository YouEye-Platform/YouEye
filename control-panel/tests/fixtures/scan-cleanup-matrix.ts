/**
 * Every mix the clean-up of scan-cleanup.ts can meet, one line each, for a comparison of two versions of
 * reconciler.ts (tests/saved/app-reinstall/differential). CONTROL_PANEL_ROOT names the version.
 */
import { scanCleanupWorld, type AccessRecord, type AccessState } from './scan-cleanup';

const ID = '20000000-0000-4000-8000-000000000001';
const OTHER = '20000000-0000-4000-8000-000000000002';
const app = { appId: 'notes-app', installationId: ID, subdomain: 'notes-app', domain: 'box.example.test',
  ssoClientId: 'youeye-app-notes-app', forwardAuthEnabled: true, containers: [{ name: 'main', containerName: 'app-notes-app' }],
  storageVolumes: [{ name: 'ye-notes-app-main-data', pool: 'default', installationId: ID }] };
const records: Record<string, Record<string, unknown> | null> = {
  none: null,
  removing: { ...app, lifecycleState: 'active', cleanupPending: true },
  installing: { ...app, lifecycleState: 'installing' },
  restoring: { ...app, lifecycleState: 'installing', recoveryPreserveData: true },
};

async function main() {
  for (const started of ['owner', 'restore'] as const) {
    // A restore's removal or its install before the install record; its later install keeps its data (`restoring`).
    for (const record of started === 'restore' ? ['none', 'removing'] : Object.keys(records)) {
      for (const state of ['ready', 'pending', 'retained', 'deleted', 'quarantined'] as AccessState[]) {
        for (const installationId of [ID, OTHER]) {
          for (const left of ['all', 'volumes', 'nothing'] as const) {
            for (const retained of [null, 'ready', 'adopted']) {
              for (const fail of [undefined, 'dns', 'access', 'network'] as const) {
                // A restore's clean-up doesn't touch the record: there is no such step to fail.
                if (started === 'restore' && fail === 'access') continue;
                for (const cleanup of [{ keepData: true }, { keepData: false }, { keepData: true, force: true }, { keepData: false, force: true }]) {
                  const access = { state, installationId } as AccessRecord;
                  const metadata = records[record];
                  const w = scanCleanupWorld({ appId: 'notes-app', installationId: ID,
                    record: metadata && started === 'restore' ? { ...metadata, removalForRestore: true } : metadata && { ...metadata },
                    ...(left === 'all' ? {} : { instances: [] }), ...(left === 'nothing' ? { volumes: [] } : {}),
                    retained: retained ? { retainedRoots: { state: retained } } : null, ...(fail ? { fail: { [fail]: 1 } } : {}),
                    access: { read: async () => access, close: async (keepData) => { access.state = keepData ? 'retained' : 'deleted'; } } });
                  const options = started === 'restore' && record === 'none' ? { ...cleanup, forRestore: true } : cleanup;
                  const results: string[] = [];
                  // A failed step is finished by a second run.
                  for (let run = 0; run < 2; run++) {
                    results.push(await w.cleanup(options).then((result) => JSON.stringify(result), (error) => `threw ${error.message}`));
                  }
                  console.log(started, record, state, installationId === ID ? 'own' : 'other', left, retained ?? 'none', fail ?? 'ok',
                    JSON.stringify(cleanup), ...results, JSON.stringify([w.world.instances, w.world.volumes, [...w.world.dns], [...w.world.clients], w.bare()]),
                    `access=${access.state}`);
                }
              }
            }
          }
        }
      }
    }
  }
}

void main();

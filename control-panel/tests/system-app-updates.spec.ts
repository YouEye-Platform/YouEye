import { readFileSync, existsSync } from 'node:fs';
import * as nodeCrypto from 'node:crypto';
import * as nodeFs from 'node:fs/promises';
import * as nodePath from 'node:path';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadSource } from './fixtures/update-provider-harness';
import * as imageStore from '../src/lib/incus/image-store-use';
import * as systemContainerLock from '../src/lib/infrastructure/system-container-lock';

// Source-regression checks: Caddy/Pi-Hole/Postgres update to the images pinned by the Control Panel.
// Run: CONTROL_PANEL_ROOT="$PWD" pnpm exec node --import tsx --test tests/system-app-updates.spec.ts
const repoRoot = process.env.CONTROL_PANEL_ROOT || join(import.meta.dirname, '..');
const read = (p: string) => readFileSync(join(repoRoot, p), 'utf8');
const has = (p: string) => existsSync(join(repoRoot, p));

test('infra defs carry systemImageId and NO moving-tag imageRef', () => {
  const d = read('src/lib/apps/definitions.ts');
  assert.match(d, /systemImageId\?: SystemImageId;/); // interface field
  assert.match(d, /systemImageId: 'postgresql'/);
  assert.match(d, /systemImageId: 'caddy'/);
  assert.match(d, /systemImageId: 'pihole'/);
  // the three moving-tag imageRefs are gone
  assert.doesNotMatch(d, /docker\.io\/library\/postgres:17-alpine/);
  assert.doesNotMatch(d, /docker\.io\/library\/caddy'/);
  assert.doesNotMatch(d, /docker\.io\/pihole\/pihole:latest/);
});

test('unified route detects via planSystemUpdates, flags systemManaged, skips OCI for system apps', () => {
  const c = read('src/app/api/apps/unified/route.ts');
  assert.match(c, /planSystemUpdates/);
  assert.match(c, /systemManaged\?: boolean/);          // interface
  assert.match(c, /systemManaged: !!def\.systemImageId/); // response
  // No OCI digest check at all (it covered no app); system apps follow their pinned images
  assert.doesNotMatch(c, /getAllCachedUpdates|ociUpdates|New image available/);
  assert.match(c, /systemPlan\.trackingStatus === 'tracked'/);
});

test('both update routes send systemImageId apps to updateSystemContainer through one shared action', () => {
  const r = read('src/app/settings/api/apps/[appId]/update/route.ts');
  const canonical = read('src/app/api/apps/[name]/update/route.ts');
  const action = read('src/lib/apps/system-container-update.ts');
  assert.match(r, /if \(appDef\?\.systemImageId\)/);
  assert.match(r, /updateSystemContainerApp\(appDef, body,/);
  assert.match(canonical, /appDef\.systemImageId\) \{/);
  assert.match(canonical, /updateSystemContainerApp\(appDef, body,/);
  assert.match(action, /import \{ updateSystemContainer, /);
  assert.match(action, /assertNoCriticalIssues\('Pool\/system operation', undefined, systemUpdateIgnoredIssues\(appDef\)\)/);
  assert.match(action, /withUserOperationLockWait\(\(\) => updateSystemContainerUnderChecks\(appDef, body, onEvent\)\)/);
  assert.match(action, /return withPlatformLifecycle\(\(\) => updateSystemContainer\(/);
  // The night's update takes the same checks and locks, with the acknowledgements given by the switch, and does not
  // wait for a busy lifecycle (the job asks again on its next tick).
  assert.match(action, /export async function updateSystemContainerAtNight\(/);
  assert.match(action, /return updateSystemContainerUnderChecks\(appDef, \{\s*confirmMaintenanceWindow: true, confirmContainerName: containerName, allowDatabaseUpdate: true,/);
  assert.match(action, /confirmMaintenanceWindow: body\.confirmMaintenanceWindow === true/);
  assert.match(action, /confirmContainerName:/);
  assert.match(action, /allowDatabaseUpdate: body\.allowDatabaseUpdate === true/);
  assert.match(action, /process\.env\.HOST_IP/);
  // The moving-tag rebuild (updateOCIApp, which needed an imageRef no built-in app has) is gone.
  assert.equal(has('src/lib/apps/updater.ts'), false);
  assert.doesNotMatch(r + canonical, /updateOCIApp|apps\/updater'/);
});

test('apps-client gates system updates behind a confirm dialog with the right body', () => {
  const c = read('src/components/settings-shell/apps-client.tsx');
  assert.match(c, /from "@\/components\/ui\/confirm-dialog"/);
  assert.match(c, /systemManaged\?: boolean/);
  assert.match(c, /app\.systemManaged \? openConfirm\(app\) : updateApp\(app\.id\)/);
  assert.match(c, /confirmMaintenanceWindow: true/);
  assert.match(c, /confirmContainerName: app\.containers\[0\]\?\.name/);
  // postgres-only DB acknowledgement
  assert.match(c, /confirmApp\.id === "postgres"/);
  assert.match(c, /allowDatabaseUpdate: app\.id === "postgres" \? dbAck : undefined/);
});

test('ConfirmDialog primitive exists, dependency-free', () => {
  assert.ok(has('src/components/ui/confirm-dialog.tsx'));
  const cd = read('src/components/ui/confirm-dialog.tsx');
  assert.match(cd, /role="dialog"/);
  assert.match(cd, /confirmDisabled/);
  assert.doesNotMatch(cd, /from ["']@radix-ui/);
});

test('check-updates busts the catalog cache; ui-bridge has market-detection parity', () => {
  // The dedicated check-updates route was folded into POST /api/market/updates,
  // which busts the catalog cache via refreshVersionCheck() -> clearCatalogCache().
  const ch = read('src/app/api/market/updates/route.ts');
  assert.match(ch, /refreshVersionCheck/);
  const ub = read('src/app/api/ui-bridge/apps/route.ts');
  assert.match(ub, /planSystemUpdates/);
  assert.match(ub, /def\.systemImageId/);
  assert.match(ub, /systemManaged: !!def\.systemImageId/);
  // the old "OCI disabled for infrastructure" comment is replaced by real detection
  assert.doesNotMatch(ub, /OCI container updates disabled for infrastructure/);
});

test('id mapping: definition id "postgres" maps to system image id "postgresql"', () => {
  const d = read('src/lib/apps/definitions.ts');
  // the postgres def block carries systemImageId 'postgresql'
  assert.match(d, /id: 'postgres',[\s\S]*?systemImageId: 'postgresql'/);
});

test('the dashboard Apps embed updates through the Settings route with the same acknowledgements', () => {
  const e = read('src/app/embed/apps/client.tsx');
  assert.match(e, /authenticatedFetch\(`\/settings\/api\/apps\/\$\{encodeURIComponent\(appId\)\}\/update`/);
  assert.match(e, /if \(\(systemManaged && !confirm\)/);
  assert.match(e, /confirmMaintenanceWindow: true/);
  assert.match(e, /confirmContainerName: containerName/);
  assert.match(e, /allowDatabaseUpdate: isDatabase \? dbAck : undefined/);
  assert.match(e, /disabled=\{!maintAck \|\| \(isDatabase && !dbAck\)\}/);
  assert.doesNotMatch(e, /ui-bridge\/updates\/\$\{/);
});

test('the legacy component update path is gone on both sides', () => {
  for (const gone of [
    'src/app/api/updates/[component]/route.ts',
    'src/app/settings/api/updates/[component]/route.ts',
    'src/app/api/ui-bridge/updates/[component]/route.ts',
  ]) assert.equal(has(gone), false, gone);
  assert.doesNotMatch(read('src/lib/spine/client.ts'), /updateApp\(|\/api\/update\/app\//);
  const spine = readFileSync(join(repoRoot, '..', 'spine', 'internal', 'api', 'server.go'), 'utf8');
  assert.doesNotMatch(spine, /\/api\/update\/app\/|handleUpdateApp|prepareIncusSnapshot/);
});

test('the UI is never updated by the Control Panel; it updates with the System release', () => {
  const updater = read('src/lib/apps/lxd-updater.ts');
  assert.match(updater, /if \(appDef\.id !== 'pointer'\) \{\s*throw new Error\(`\$\{appDef\.displayName\} updates with the System release\.`\);/);
  assert.doesNotMatch(updater, /PERSISTENT_UI_ENV_PATH|getLatestRelease|release_branch/);
});

// ── PostgreSQL majors and the way back (behaviour, over fakes) ──────────────────────────────────────────────────────

const PG17 = { major: 17, version: '17.12', image: 'docker.io/library/postgres@sha256:077a1443ef005d4b796aff69027438245e61d5eebc7901c1dd8cbad43b88438f' };
const PG18 = { major: 18, version: '18.7', image: 'docker.io/library/postgres@sha256:7cfc08c81cabfd5aa1c0d7673bbabb76e87ec891e799f33cfe3ebc40e1f9e00e' };
const OLD_FP = '1'.repeat(64);
const NEW_FP = '2'.repeat(64);

/**
 * system-updater.ts over a fake Incus and fake PostgreSQL files: `events` in order. `dataMajor` is PG_VERSION (null:
 * empty); `open` an open move; `healthy` answers each health check in turn; `rebuildFails` the first rebuild.
 */
function guardedUpdater(options: { id: 'postgresql' | 'caddy' | 'pihole'; recordedVersion: string; recordedImage?: string; dataMajor?: number | null;
  open?: boolean; healthy?: boolean[]; rebuildFails?: boolean; baseInStore?: boolean; copied?: boolean | 'throws'; restored?: boolean; recordFails?: boolean;
  zoneFails?: boolean }) {
  const events: string[] = [];
  let recordFailed = false;
  const caddy = { version: '2.11.9', image: 'docker.io/library/caddy@sha256:05d7be1eb161002c57802c6e55758fb833decec4de0ad085a91306d42c7dba41', containerName: 'youeye-caddy' };
  const container = { postgresql: 'youeye-postgres', caddy: 'youeye-caddy', pihole: 'youeye-pihole' }[options.id];
  const recordedImage = options.recordedImage ?? (options.id === 'postgresql' ? PG17.image
    : `docker.io/${options.id === 'caddy' ? 'library/caddy' : 'pihole/pihole'}@sha256:` + 'c'.repeat(64));
  const incusRequest = async (method: string, path: string, body?: any) => {
    if (path === `/1.0/instances/${container}` && method === 'GET') {
      return { metadata: { config: { 'user.youeye.market.image': recordedImage, 'user.youeye.market.version': options.recordedVersion,
        'volatile.base_image': OLD_FP }, expanded_devices: { root: { type: 'disk', path: '/', pool: 'default' } } } };
    }
    if (path === `/1.0/images/${OLD_FP}`) return options.baseInStore === false ? { type: 'error', error: 'not found', status_code: 404 } : { type: 'sync', status_code: 200, metadata: {} };
    if (path.endsWith('/state')) return { metadata: { status: 'Running' } };
    if (path === '/1.0/storage-pools/default/resources') return { metadata: { space: { total: 100e9, used: 1e9 } } };
    if (method === 'PATCH') {
      events.push(`record:${body.config['user.youeye.market.version']}`);
      if (options.recordFails && !recordFailed) { recordFailed = true; throw new Error('Incus PATCH timed out'); }
      return {};
    }
    if (method === 'GET') return { error: 'not found' };
    return {};
  };
  const health = [...(options.healthy ?? [true])];
  let rebuilds = 0;
  /** Who held the image store at each rebuild (the unused image pruning deletes nothing while one does). */
  const holders: Array<string | null> = [];
  const images = loadSource('lib/infrastructure/system-images.ts', (name) => name === '@/lib/incus/server' ? { incusRequest } : {});
  const realMajors = loadSource('lib/infrastructure/postgres-major.ts', (name) => name === './system-images' ? images
    : name === 'node:crypto' ? nodeCrypto : name === 'node:fs/promises' ? nodeFs : name === 'node:path' ? nodePath : {});
  const openError = () => { const e = new realMajors.PostgresMajorError('The system database is moving to a newer PostgreSQL', 'move-open'); return e; };
  const majors = {
    postgresPinFor: realMajors.postgresPinFor,
    readPostgresDataMajor: async () => options.dataMajor ?? null,
    postgresPinForData: async () => { if (options.open) throw openError(); return realMajors.postgresPinFor(options.dataMajor ?? null); },
  };
  const updater = loadSource('lib/infrastructure/system-updater.ts', (name) => ({
    '@/lib/incus/server': { incusRequest, execCommand: async () => ({ exitCode: 0 }) },
    '@/lib/incus/snapshot': {
      findLocalImage: async (image: string) => ({ fingerprint: image === recordedImage ? OLD_FP : NEW_FP, reference: image }),
      fetchImage: async () => { throw new Error('no download expected'); },
      stopContainer: async (name: string) => { events.push(`stop:${name}`); },
      stopContainerOrForce: async (name: string) => { events.push(`stop:${name}`); },
      rebuildContainer: async (name: string, from: { fingerprint: string }) => {
        events.push(`rebuild:${name}>${from.fingerprint.slice(0, 1)}`);
        holders.push(imageStore.imageStoreUser());
        if (options.rebuildFails && rebuilds++ === 0) throw new Error('Rebuild failed: no space left');
      },
      startContainer: async (name: string) => { events.push(`start:${name}`); },
      restartContainer: async (name: string) => { events.push(`restart:${name}`); },
      waitForRunning: async () => {},
      stopTimeoutSec: () => 60,
    },
    '@/lib/incus/image-store-use': imageStore,
    './system-container-lock': systemContainerLock,
    '@/lib/market/update-oci': { readOCIImageConfig: async () => ({ compressedBytes: 20e6 }) },
    './resource-policy': { applyResourcePolicy: async () => {} },
    './secrets': { readSecret: async () => 'pw', getOrCreateSecret: async () => 'pw', generatePassword: () => 'pw' },
    './health-checks': { waitForCaddy: async () => health.shift() ?? true, waitForPostgres: async () => health.shift() ?? true,
      waitForPiHole: async () => health.shift() ?? true },
    './pihole-query-db': {
      copyPiholeQueryDatabase: async (name: string) => {
        events.push(`copy-db:${name}`);
        if (options.copied === 'throws') throw new Error('exec failed');
        return options.copied ?? true;
      },
      restorePiholeQueryDatabase: async (name: string) => { events.push(`restore-db:${name}`); return options.restored ?? true; },
      dropPiholeQueryDatabaseCopy: async (name: string) => { events.push(`drop-db:${name}`); },
    },
    './pihole-timezone': {
      setPiholeTimezoneBeforeStart: async (name: string) => {
        events.push(`zone:${name}`);
        if (options.zoneFails) throw new Error('Incus PATCH refused');
        return 'Europe/Berlin';
      },
    },
    './system-images': { ...images, SYSTEM_IMAGES: { ...images.SYSTEM_IMAGES, caddy } },
    './postgres-major': majors,
  } as Record<string, unknown>)[name] ?? {});
  const messages: string[] = [];
  const run = () => updater.updateSystemContainer({ systemId: options.id, hostIP: '192.0.2.1', confirmMaintenanceWindow: true,
    confirmContainerName: container, allowDatabaseUpdate: true }, (event: { message: string }) => messages.push(event.message));
  return { updater, run, events, messages, majors, holders };
}

test('PostgreSQL is offered the pin of its files\' major only; the move to the newest is due, never offered here', async () => {
  const older = guardedUpdater({ id: 'postgresql', recordedVersion: '17.9', recordedImage: 'docker.io/library/postgres@sha256:' + '9'.repeat(64), dataMajor: 17 });
  const plan = (await older.updater.planSystemUpdates()).find((p: any) => p.id === 'postgresql');
  assert.equal(plan.desiredImage, PG17.image);
  assert.equal(plan.desiredVersion, '17.12');
  assert.equal(plan.updateAvailable, true);
  assert.equal(plan.dataMajor, 17);
  assert.equal(plan.newestMajor, 18);
  assert.equal(plan.moveDue, true);
  const current = guardedUpdater({ id: 'postgresql', recordedVersion: '17.12', dataMajor: 17 });
  const same = (await current.updater.planSystemUpdates()).find((p: any) => p.id === 'postgresql');
  assert.equal(same.updateAvailable, false);
  const moved = guardedUpdater({ id: 'postgresql', recordedVersion: '18.7', recordedImage: PG18.image, dataMajor: 18 });
  const after = (await moved.updater.planSystemUpdates()).find((p: any) => p.id === 'postgresql');
  assert.equal(after.updateAvailable, false);
  assert.equal(after.moveDue, false);
});

test('PostgreSQL is never rebuilt for files of an unknown or newer major, or while a move is open', async () => {
  for (const [options, refusal] of [
    [{ dataMajor: 19 }, /made by a newer PostgreSQL \(19\)/],
    [{ dataMajor: 15 }, /PostgreSQL 15, which this System has no image for/],
    [{ dataMajor: 17, open: true }, /is moving to a newer PostgreSQL/],
  ] as const) {
    const s = guardedUpdater({ id: 'postgresql', recordedVersion: '17.9', recordedImage: 'docker.io/library/postgres@sha256:' + '9'.repeat(64), ...options });
    const plan = (await s.updater.planSystemUpdates()).find((p: any) => p.id === 'postgresql');
    assert.equal(plan.updateAvailable, false);
    assert.match(plan.reason, refusal);
    const result = await s.run();
    assert.equal(result.success, false);
    assert.match(result.error, refusal);
    assert.deepEqual(s.events, [], 'nothing stopped or rebuilt');
  }
});

test('a container is never rebuilt onto a lower version than it runs', async () => {
  const s = guardedUpdater({ id: 'caddy', recordedVersion: '2.12.0' });
  const plan = (await s.updater.planSystemUpdates()).find((p: any) => p.id === 'caddy');
  assert.equal(plan.updateAvailable, false);
  assert.match(plan.reason, /runs 2\.12\.0, newer than the 2\.11\.9 pinned/);
  const result = await s.run();
  assert.equal(result.success, false);
  assert.match(result.error, /never rebuilt onto the older 2\.11\.9/);
  assert.deepEqual(s.events, []);
});

test('an update that fails its health check, or its rebuild, is rebuilt on the previous image and started again', async () => {
  const unhealthy = guardedUpdater({ id: 'caddy', recordedVersion: '2.10', healthy: [false, true] });
  const result = await unhealthy.run();
  assert.equal(result.success, false);
  assert.match(result.error, /did not pass its post-update health check\. youeye-caddy was rebuilt on its previous image \(2\.10\) and runs again\./);
  assert.deepEqual(unhealthy.events, ['stop:youeye-caddy', 'rebuild:youeye-caddy>2', 'start:youeye-caddy',
    'stop:youeye-caddy', 'rebuild:youeye-caddy>1', 'start:youeye-caddy']);
  assert.ok(!unhealthy.events.some(e => e.startsWith('record:')), 'the new pin is not recorded');
  // The night's job tells a failure that was put back from one that changed nothing (system-parts.ts).
  assert.equal(result.changed, true);
  assert.equal(result.rolledBack, true);
  // The old image stays held through the way back: the pruning can't delete it while no container names it.
  assert.deepEqual(unhealthy.holders, ['the update of caddy', 'the update of caddy']);
  assert.equal(imageStore.imageStoreUser(), null);

  const broken = guardedUpdater({ id: 'postgresql', recordedVersion: '17.9', recordedImage: 'docker.io/library/postgres@sha256:' + '9'.repeat(64), dataMajor: 17, rebuildFails: true });
  const failed = await broken.run();
  assert.match(failed.error, /Rebuild failed: no space left\. youeye-postgres was rebuilt on its previous image \(17\.9\) and runs again\./);
  assert.deepEqual(broken.events, ['stop:youeye-postgres', 'rebuild:youeye-postgres>2', 'stop:youeye-postgres', 'rebuild:youeye-postgres>1', 'start:youeye-postgres']);

  const twice = guardedUpdater({ id: 'caddy', recordedVersion: '2.10', healthy: [false, false] });
  const notBack = await twice.run();
  assert.match(notBack.error, /Rebuilding youeye-caddy on its previous image failed too: youeye-caddy did not pass its health check on its previous image/);
  assert.equal(notBack.changed, true);
  assert.equal(notBack.rolledBack, false);
});

test('Pi-hole\'s query database is copied before the rebuild, put back on the way back, and dropped once the update holds', async () => {
  const held = guardedUpdater({ id: 'pihole', recordedVersion: '2026.05.0' });
  const result = await held.run();
  assert.equal(result.success, true, result.error);
  assert.deepEqual(held.events.filter(e => !e.startsWith('record:')), ['copy-db:youeye-pihole', 'stop:youeye-pihole',
    'rebuild:youeye-pihole>2', 'zone:youeye-pihole', 'start:youeye-pihole', 'drop-db:youeye-pihole']);

  // The newer FTL migrated the file; the older one gets the copy back and restarts to open it.
  const back = guardedUpdater({ id: 'pihole', recordedVersion: '2026.05.0', healthy: [false, true] });
  assert.match((await back.run()).error, /youeye-pihole was rebuilt on its previous image \(2026\.05\.0\) and runs again\./);
  assert.deepEqual(back.events, ['copy-db:youeye-pihole', 'stop:youeye-pihole', 'rebuild:youeye-pihole>2', 'zone:youeye-pihole',
    'start:youeye-pihole', 'stop:youeye-pihole', 'rebuild:youeye-pihole>1', 'zone:youeye-pihole', 'start:youeye-pihole',
    'restore-db:youeye-pihole', 'restart:youeye-pihole']);

  // A record that fails after a healthy start still goes back, and the copy is there to put back: it is dropped last.
  const unrecorded = guardedUpdater({ id: 'pihole', recordedVersion: '2026.05.0', recordFails: true });
  assert.match((await unrecorded.run()).error, /Incus PATCH timed out\. youeye-pihole was rebuilt on its previous image/);
  assert.deepEqual(unrecorded.events.slice(0, 6), ['copy-db:youeye-pihole', 'stop:youeye-pihole', 'rebuild:youeye-pihole>2',
    'zone:youeye-pihole', 'start:youeye-pihole', 'record:2026.11.0']);
  assert.ok(unrecorded.events.includes('restore-db:youeye-pihole'), unrecorded.events.join());
  assert.ok(!unrecorded.events.includes('drop-db:youeye-pihole'), unrecorded.events.join());

  // A copy that failed (or threw) never stops the update, and the way back puts nothing back.
  for (const copied of [false, 'throws'] as const) {
    const uncopied = guardedUpdater({ id: 'pihole', recordedVersion: '2026.05.0', healthy: [false, true], copied });
    assert.match((await uncopied.run()).error, /runs again/);
    assert.deepEqual(uncopied.events, ['copy-db:youeye-pihole', 'stop:youeye-pihole', 'rebuild:youeye-pihole>2', 'zone:youeye-pihole',
      'start:youeye-pihole', 'stop:youeye-pihole', 'rebuild:youeye-pihole>1', 'zone:youeye-pihole', 'start:youeye-pihole']);
  }

  // Nothing put back: no restart. Other system containers never touch it.
  const unrestored = guardedUpdater({ id: 'pihole', recordedVersion: '2026.05.0', healthy: [false, true], restored: false });
  await unrestored.run();
  assert.ok(!unrestored.events.includes('restart:youeye-pihole'), unrestored.events.join());
  const caddy = guardedUpdater({ id: 'caddy', recordedVersion: '2.10', healthy: [false, true] });
  await caddy.run();
  assert.ok(!caddy.events.some(e => e.includes('-db:')), caddy.events.join());
});

test("Pi-hole gets the box's time zone after the rebuild, before its first start; a failed write never stops the update", async () => {
  const s = guardedUpdater({ id: 'pihole', recordedVersion: '2026.05.0' });
  const result = await s.run();
  assert.equal(result.success, true, result.error);
  const order = s.events.filter(e => /^(rebuild|zone|start|restart):/.test(e));
  assert.deepEqual(order, ['rebuild:youeye-pihole>2', 'zone:youeye-pihole', 'start:youeye-pihole'], 'written before the start, no restart');

  const refused = guardedUpdater({ id: 'pihole', recordedVersion: '2026.05.0', zoneFails: true });
  const still = await refused.run();
  assert.equal(still.success, true, still.error);
  assert.ok(refused.events.includes('start:youeye-pihole'), refused.events.join());
  assert.ok(refused.events.includes('record:2026.11.0'), refused.events.join());

  // A time zone move that holds Pi-hole (it restarts it) is waited for: nothing stops or rebuilds meanwhile.
  const waits = guardedUpdater({ id: 'pihole', recordedVersion: '2026.05.0' });
  let endMove!: () => void;
  const move = systemContainerLock.withSystemContainerLock('youeye-pihole', () => new Promise<void>(done => { endMove = done; }));
  const running = waits.run();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(waits.events, []);
  endMove();
  await move;
  assert.equal((await running).success, true);
  assert.ok(waits.events.includes('rebuild:youeye-pihole>2'), waits.events.join());

  // Caddy and PostgreSQL get no zone.
  for (const other of [guardedUpdater({ id: 'caddy', recordedVersion: '2.10', healthy: [false, true] }),
    guardedUpdater({ id: 'postgresql', recordedVersion: '17.9', recordedImage: 'docker.io/library/postgres@sha256:' + '9'.repeat(64), dataMajor: 17 })]) {
    await other.run();
    assert.ok(!other.events.some(e => e.startsWith('zone:')), other.events.join());
  }
});

test('PostgreSQL records the pin of its own major after an update', async () => {
  const s = guardedUpdater({ id: 'postgresql', recordedVersion: '17.9', recordedImage: 'docker.io/library/postgres@sha256:' + '9'.repeat(64), dataMajor: 17 });
  const result = await s.run();
  assert.equal(result.success, true, result.error);
  assert.ok(s.events.includes('record:17.12'), s.events.join());
});

test('with no previous image to be had the update goes on as before', async () => {
  const s = guardedUpdater({ id: 'caddy', recordedVersion: '2.10', recordedImage: 'docker.io/library/caddy:2.10', baseInStore: false, healthy: [false] });
  const result = await s.run();
  assert.match(result.error, /had no previous image to go back to/);
  assert.deepEqual(s.events, ['stop:youeye-caddy', 'rebuild:youeye-caddy>2', 'start:youeye-caddy']);
});

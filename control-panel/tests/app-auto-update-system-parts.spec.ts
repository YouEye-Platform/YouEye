/**
 * The System's parts the automatic updates install at night (`lib/market/auto-update/system-parts.ts`): which updates
 * the night may take (a tracked container on its pin, PostgreSQL on its own major, a YouEye AI release this YouEye can
 * run), and how each update's end is recorded (installed, put back, changed nothing, busy).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadSource } from './fixtures/update-provider-harness';
import * as parts from '../src/lib/market/auto-update/system-parts';

const plan = (overrides: Record<string, unknown> = {}) => ({
  id: 'caddy', exists: true, trackingStatus: 'tracked', updateAvailable: true, currentVersion: '2.11.4', desiredVersion: '2.11.9', ...overrides,
});

test('a container the night may update: tracked, with a pin that differs from what runs; PostgreSQL only on its own major', () => {
  assert.deepEqual(parts.containerPartOf(plan(), 'Caddy'), { id: 'caddy', name: 'Caddy', from: '2.11.4', version: '2.11.9' });
  assert.equal(parts.containerPartOf(plan({ updateAvailable: false }), 'Caddy'), null, 'it runs its pin');
  assert.equal(parts.containerPartOf(plan({ trackingStatus: 'untracked' }), 'Caddy'), null, 'an untracked container is adopted by hand');
  assert.equal(parts.containerPartOf(plan({ exists: false, trackingStatus: 'missing' }), 'Caddy'), null);
  assert.deepEqual(parts.containerPartOf(plan({ id: 'postgresql', currentVersion: '18.7', desiredVersion: '18.8' }), 'PostgreSQL'),
    { id: 'postgres', name: 'PostgreSQL', from: '18.7', version: '18.8' }, 'the same major, under its app id');
  assert.equal(parts.containerPartOf(plan({ id: 'postgresql', currentVersion: '17.12', desiredVersion: '18.7' }), 'PostgreSQL'), null,
    'a major move stays with the System update');
  assert.equal(parts.containerPartOf(plan({ id: 'unknown' }), 'X'), null);
});

test('YouEye AI: a newer release the channel offers, never one that needs a newer YouEye', () => {
  const check = { hasUpdate: true, installedVersion: '0.7.0', latestVersion: '0.8.0' };
  assert.deepEqual(parts.pointerPartOf(check, 'YouEye AI'), { id: 'pointer', name: 'YouEye AI', from: '0.7.0', version: '0.8.0' });
  assert.equal(parts.pointerPartOf({ ...check, hasUpdate: false, needsYouEye: '0.9.0' }, 'YouEye AI'), null, 'held: it needs a newer YouEye');
  assert.equal(parts.pointerPartOf({ ...check, needsYouEye: '0.9.0' }, 'YouEye AI'), null);
  assert.equal(parts.pointerPartOf({ ...check, hasUpdate: false }, 'YouEye AI'), null);
  assert.equal(parts.pointerPartOf(null, 'YouEye AI'), null, 'the channel could not be read');
});

class BusyError extends Error {}

/** system-parts.ts over fakes: `plans` as planSystemUpdates gives them, `pointer` the channel check, and each update's answer. */
function world(options: {
  plans?: Record<string, unknown>[];
  pointer?: Record<string, unknown> | null;
  container?: () => Promise<Record<string, unknown>>;
  pointerUpdate?: (emit: (event: { stage: string; message: string }) => void) => Promise<void>;
}) {
  const calls: string[] = [];
  const definitions = [
    { id: 'postgres', displayName: 'PostgreSQL', containers: [{ name: 'youeye-postgres' }], systemImageId: 'postgresql' },
    { id: 'caddy', displayName: 'Caddy', containers: [{ name: 'youeye-caddy' }], systemImageId: 'caddy' },
    { id: 'pihole', displayName: 'Pi-Hole', containers: [{ name: 'youeye-pihole' }], systemImageId: 'pihole' },
    { id: 'pointer', displayName: 'YouEye AI', containers: [{ name: 'youeye-pointer' }] },
  ];
  const modules: Record<string, unknown> = {
    '@/lib/infrastructure/system-updater': { planSystemUpdates: async () => options.plans ?? [] },
    '@/lib/apps/definitions': { APP_DEFINITIONS: definitions },
    '@/lib/apps/lxd-updates': { checkLxdAppUpdate: async () => options.pointer ?? null },
    '@/lib/http/lifecycle-busy': { isLifecycleBusy: (error: unknown) => error instanceof BusyError },
    '@/lib/apps/system-container-update': {
      updateSystemContainerAtNight: async (def: { id: string }) => { calls.push(`container:${def.id}`); return options.container!(); },
    },
    '@/lib/apps/lxd-updater': {
      updateLXDApp: async (def: { id: string }, emit: (event: { stage: string; message: string }) => void) => {
        calls.push(`pointer:${def.id}`);
        await options.pointerUpdate!(emit);
      },
    },
  };
  const source = loadSource('lib/market/auto-update/system-parts.ts', (name) => {
    if (name in modules) return modules[name];
    throw new Error(`unexpected import ${name}`);
  });
  return { module: source, calls };
}

const caddyPlan = { id: 'caddy', exists: true, trackingStatus: 'tracked', updateAvailable: true, currentVersion: '2.11.4', desiredVersion: '2.11.9' };
const result = (overrides: Record<string, unknown>) => ({ plan: { updateAvailable: true }, previousVersion: '2.11.4', newVersion: '2.11.9', ...overrides });

test('a container\'s update: installed, put back after a failed health check, not back, changed nothing, busy', async () => {
  const cases: Array<[Record<string, unknown> | Error, unknown]> = [
    [result({ success: true }), { kind: 'installed', from: '2.11.4', to: '2.11.9' }],
    [result({ success: false, message: 'health check failed; rebuilt on its previous image', changed: true, rolledBack: true }), { kind: 'rolled-back', code: 'rolled-back' }],
    [result({ success: false, message: 'and back failed too', changed: true, rolledBack: false }), { kind: 'recovery-required', code: 'recovery-required' }],
    [result({ success: false, message: 'could not be downloaded; nothing was changed', changed: false }), { kind: 'not-started', code: 'update-refused' }],
    [result({ success: true, plan: { updateAvailable: false } }), { kind: 'unchanged' }],
    [new BusyError('executor lock is busy'), { kind: 'busy' }],
    [Object.assign(new Error('blocked while critical health issue is open'), { code: 'critical-issue-open' }), { kind: 'not-started', code: 'critical-issue-open' }],
    [Object.assign(new Error('youeye-postgres is held by a backup, a restore or another update'), { code: 'system-container-busy' }), { kind: 'busy' }],
  ];
  for (const [answer, expected] of cases) {
    const { module, calls } = world({ plans: [caddyPlan], container: async () => { if (answer instanceof Error) throw answer; return answer; } });
    assert.deepEqual(await module.runSystemPartUpdate('caddy', '2.11.9'), expected);
    assert.deepEqual(calls, ['container:caddy']);
  }
});

test('nothing is updated when the part was updated meanwhile or its pin moved on', async () => {
  const done = world({ plans: [{ ...caddyPlan, updateAvailable: false }], container: async () => { throw new Error('not expected'); } });
  assert.deepEqual(await done.module.runSystemPartUpdate('caddy', '2.11.9'), { kind: 'unchanged' });
  const moved = world({ plans: [{ ...caddyPlan, desiredVersion: '2.12.0' }], container: async () => { throw new Error('not expected'); } });
  assert.deepEqual(await moved.module.runSystemPartUpdate('caddy', '2.11.9'), { kind: 'not-started', code: 'version-changed' });
  assert.deepEqual([...done.calls, ...moved.calls], []);
});

test('YouEye AI\'s update: installed once the new container replaced the old, put back after that, nothing before it', async () => {
  const pointer = { hasUpdate: true, installedVersion: '0.7.0', latestVersion: '0.8.0' };
  const creating = (emit: (event: { stage: string; message: string }) => void) => {
    emit({ stage: 'stopping', message: 'Stopping' });
    emit({ stage: 'rebuilding', message: 'Creating the new container' });
  };
  const installed = world({ pointer, pointerUpdate: async (emit) => {
    emit({ stage: 'stopping', message: 'Stopping' });
    emit({ stage: 'rebuilding', message: 'Creating the new container' });
    emit({ stage: 'completed', message: 'updated' });
  } });
  assert.deepEqual(await installed.module.runSystemPartUpdate('pointer', '0.8.0'), { kind: 'installed', from: '0.7.0', to: '0.8.0' });
  const back = world({ pointer, pointerUpdate: async (emit) => { creating(emit); throw new Error('not ready'); } });
  assert.deepEqual(await back.module.runSystemPartUpdate('pointer', '0.8.0'), { kind: 'rolled-back', code: 'rolled-back' });
  const notBack = world({ pointer, pointerUpdate: async (emit) => {
    creating(emit);
    throw Object.assign(new Error('not ready; rename failed'), { code: 'pointer-not-put-back' });
  } });
  assert.deepEqual(await notBack.module.runSystemPartUpdate('pointer', '0.8.0'), { kind: 'recovery-required', code: 'recovery-required' });
  const refused = world({ pointer, pointerUpdate: async (emit) => {
    emit({ stage: 'stopping', message: 'Stopping' });
    throw Object.assign(new Error('An earlier update is not settled yet'), { code: 'pointer-update-refused' });
  } });
  assert.deepEqual(await refused.module.runSystemPartUpdate('pointer', '0.8.0'), { kind: 'not-started', code: 'update-error' }, 'nothing was touched');
  const notBackBusy = world({ pointer, pointerUpdate: async (emit) => {
    creating(emit);
    throw Object.assign(new Error('not ready; the previous YouEye AI could not be put back: executor lock is busy'), { code: 'pointer-not-put-back' });
  } });
  assert.deepEqual(await notBackBusy.module.runSystemPartUpdate('pointer', '0.8.0'), { kind: 'recovery-required', code: 'recovery-required' },
    'a put-back that failed on a busy lock is not "busy"');
  const reworded = world({ pointer, pointerUpdate: async (emit) => {
    creating(emit);
    throw new Error('not ready; the previous YouEye AI could not be put back: rename failed');
  } });
  assert.deepEqual(await reworded.module.runSystemPartUpdate('pointer', '0.8.0'), { kind: 'rolled-back', code: 'rolled-back' },
    'the outcome follows the code, never the wording');
  const stopped = world({ pointer, pointerUpdate: async (emit) => { emit({ stage: 'stopping', message: 'Stopping' }); throw new Error('rename refused'); } });
  assert.deepEqual(await stopped.module.runSystemPartUpdate('pointer', '0.8.0'), { kind: 'recovery-required', code: 'recovery-required' },
    'stopped but not set aside');
  const early = world({ pointer, pointerUpdate: async () => { throw new Error('the image could not be loaded'); } });
  assert.deepEqual(await early.module.runSystemPartUpdate('pointer', '0.8.0'), { kind: 'not-started', code: 'update-error' });
  const busy = world({ pointer, pointerUpdate: async () => { throw new BusyError('busy'); } });
  assert.deepEqual(await busy.module.runSystemPartUpdate('pointer', '0.8.0'), { kind: 'busy' });
  const held = world({ pointer: { ...pointer, hasUpdate: false, needsYouEye: '0.9.0' }, pointerUpdate: async () => { throw new Error('not expected'); } });
  assert.deepEqual(await held.module.readSystemParts(), [], 'a release that needs a newer YouEye is not offered');
  assert.deepEqual(await held.module.runSystemPartUpdate('pointer', '0.8.0'), { kind: 'unchanged' });
  assert.deepEqual(held.calls, [], 'and never tried');
});

test('every part on offer is listed under its app id and name', async () => {
  const { module } = world({
    plans: [caddyPlan, { ...caddyPlan, id: 'pihole', currentVersion: '2026.05.0', desiredVersion: '2026.11.0' },
      { ...caddyPlan, id: 'postgresql', currentVersion: '17.12', desiredVersion: '18.7' }],
    pointer: { hasUpdate: true, installedVersion: '0.7.0', latestVersion: '0.8.0' },
  });
  assert.deepEqual((await module.readSystemParts()).map((part: { id: string; name: string }) => `${part.id}:${part.name}`),
    ['caddy:Caddy', 'pihole:Pi-Hole', 'pointer:YouEye AI'], 'PostgreSQL\'s major move is left to the System update');
});

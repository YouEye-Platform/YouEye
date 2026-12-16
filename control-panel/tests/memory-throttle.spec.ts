/**
 * The health monitor's memory throttle (src/lib/health/memory-throttle.ts): soft limits on running apps when memory is
 * low, never on an app an operation holds, never under 256 MiB, marked, and cleared by their mark (also after a Control
 * Panel restart, and the unmarked soft limits earlier versions left).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createMemoryThrottle, MEMORY_THROTTLE_MARK } from '../src/lib/health/memory-throttle';

const MIB = 1024 * 1024;
const meminfo = (availableMB: number, swapFreeMB = 0) =>
  `MemTotal:        3300000 kB\nMemAvailable:   ${availableMB * 1024} kB\nSwapFree:       ${swapFreeMB * 1024} kB\n`;

type Instance = { name: string; status: string; config: Record<string, string>; usage: number };

function fakeBox(instances: Instance[], options: { held?: string[]; refuseList?: () => boolean; refusePatch?: (name: string) => boolean } = {}) {
  const held = options.held ?? [];
  const byName = new Map(instances.map((instance) => [instance.name, instance]));
  const patches: string[] = [];
  const logs: string[] = [];
  const notices: string[] = [];
  let memory = meminfo(4000);
  const deps = {
    wait: async () => undefined,
    incus: async (method: string, path: string, body?: { config: Record<string, string> }) => {
      if (method === 'GET' && path === '/1.0/instances?recursion=1') {
        if (options.refuseList?.()) return { type: 'error', error: 'Incus is starting' };
        return { type: 'sync', metadata: [...byName.values()].map(({ name, status, config }) => ({ name, status, config: { ...config } })) };
      }
      const name = decodeURIComponent(path.split('/')[3]);
      const instance = byName.get(name);
      assert.ok(instance, `${name} exists`);
      if (method === 'GET' && path.endsWith('/state')) return { type: 'sync', metadata: { memory: { usage: instance.usage } } };
      if (method === 'PATCH') {
        if (options.refusePatch?.(name)) return { type: 'error', error: 'Incus is busy' };
        for (const [key, value] of Object.entries(body!.config)) {
          if (value === '') delete instance.config[key];
          else instance.config[key] = value;
        }
        patches.push(`${name}:${Object.entries(body!.config).map(([k, v]) => `${k}=${v}`).join(',')}`);
        return { type: 'sync' };
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
    meminfo: () => memory,
    busy: (appId: string) => held.includes(appId),
    notify: async (title: string) => { notices.push(title); },
    log: (message: string) => logs.push(message),
  };
  return {
    deps, byName, patches, logs, notices, held,
    setMemory: (availableMB: number, swapFreeMB = 0) => { memory = meminfo(availableMB, swapFreeMB); },
    limit: (name: string) => byName.get(name)!.config['limits.memory'],
  };
}

const app = (name: string, appId: string, usageMiB: number, config: Record<string, string> = {}, status = 'Running'): Instance =>
  ({ name, status, usage: usageMiB * MIB, config: { 'user.youeye.app_id': appId, ...config } });

test('low memory: running apps get a soft limit at their use, never under 256 MiB, with the mark', async () => {
  const box = fakeBox([app('app-memos', 'memos', 900), app('app-immich-ml', 'immich', 3), app('app-wiki', 'wiki', 100, {}, 'Stopped'),
    { name: 'youeye-control', status: 'Running', usage: 400 * MIB, config: {} }]);
  const throttle = createMemoryThrottle(box.deps);
  await throttle.check();
  assert.deepEqual(box.patches, [], 'nothing to clear, enough memory');
  box.setMemory(600, 100);
  await throttle.check();
  assert.equal(box.limit('app-memos'), '900MiB');
  assert.equal(box.limit('app-immich-ml'), '256MiB', 'a container that has just started is not starved');
  assert.equal(box.byName.get('app-immich-ml')!.config['limits.memory.enforce'], 'soft');
  assert.equal(box.byName.get('app-immich-ml')!.config[MEMORY_THROTTLE_MARK], '256MiB');
  assert.equal(box.limit('app-wiki'), undefined, 'stopped');
  assert.equal(box.limit('youeye-control'), undefined, 'not an app');
  assert.deepEqual(box.notices, ['Server memory is low']);
  // Still low: nothing more is set.
  const before = box.patches.length;
  await throttle.check();
  assert.equal(box.patches.length, before);
  // Recovered (over 2 GB with swap): every marked limit goes, mark included.
  box.setMemory(1800, 400);
  await throttle.check();
  for (const name of ['app-memos', 'app-immich-ml']) {
    assert.deepEqual(Object.keys(box.byName.get(name)!.config), ['user.youeye.app_id'], name);
  }
  assert.deepEqual(box.notices, ['Server memory is low', 'Memory recovered']);
});

test('an app an operation holds (install, update, restore) is never limited', async () => {
  const box = fakeBox([app('app-immich', 'immich', 300), app('app-immich-ml', 'immich', 5), app('app-memos', 'memos', 400)], { held: ['immich'] });
  const throttle = createMemoryThrottle(box.deps);
  box.setMemory(500);
  await throttle.check();
  assert.equal(box.limit('app-immich'), undefined);
  assert.equal(box.limit('app-immich-ml'), undefined);
  assert.equal(box.limit('app-memos'), '400MiB');
});

test('the release clears by the mark in Incus, also after a restart of the module', async () => {
  const box = fakeBox([app('app-memos', 'memos', 900), app('app-notes', 'notes', 300)]);
  box.setMemory(500);
  await createMemoryThrottle(box.deps).check();
  assert.equal(box.limit('app-memos'), '900MiB');
  // The Control Panel restarts while memory is still low: its first check clears what the last run set.
  const restarted = createMemoryThrottle(box.deps);
  box.setMemory(1500);
  await restarted.check();
  assert.equal(box.limit('app-memos'), undefined);
  assert.equal(box.limit('app-notes'), undefined);
  assert.ok(box.logs.some((line) => /lifted the memory limit of app-memos \(900MiB; Control Panel start\)/.test(line)), box.logs.join('\n'));
  // A limit set while the module ran is cleared at release even though another module instance set it.
  box.setMemory(500);
  await restarted.check();
  assert.equal(box.limit('app-memos'), '900MiB');
  box.byName.get('app-notes')!.config[MEMORY_THROTTLE_MARK] = '300MiB';
  box.byName.get('app-notes')!.config['limits.memory'] = '300MiB';
  box.setMemory(2500);
  await restarted.check();
  assert.equal(box.limit('app-memos'), undefined);
  assert.equal(box.limit('app-notes'), undefined, 'marked in Incus, whoever set it');
});

test('at start: marked limits and the soft limits earlier versions left go; a hard limit stays and is never throttled', async () => {
  const box = fakeBox([
    app('app-immich-ml', 'immich', 40, { 'limits.memory': '64MiB', 'limits.memory.enforce': 'soft' }),
    app('app-memos', 'memos', 200, { 'limits.memory': '520MiB', 'limits.memory.enforce': 'soft', [MEMORY_THROTTLE_MARK]: '520MiB' }),
    app('app-wiki', 'wiki', 200, { 'limits.memory': '2GiB' }),
    app('app-notes', 'notes', 200, { 'limits.memory': '1GiB', 'limits.memory.enforce': 'hard' }),
    { name: 'youeye-ui', status: 'Running', usage: 0, config: { 'limits.memory': '512MiB', 'limits.memory.enforce': 'soft' } },
  ]);
  const throttle = createMemoryThrottle(box.deps);
  await throttle.check();
  assert.equal(box.limit('app-immich-ml'), undefined, 'legacy soft limit cleared');
  assert.equal(box.limit('app-memos'), undefined, 'marked limit cleared');
  assert.equal(box.limit('app-wiki'), '2GiB', 'hard by default: left');
  assert.equal(box.limit('app-notes'), '1GiB');
  assert.equal(box.limit('youeye-ui'), '512MiB', 'not an app container');
  assert.equal(box.logs.filter((line) => line.startsWith('lifted')).length, 2, 'one journal line per container');
  assert.ok(box.logs.some((line) => /app-immich-ml \(64MiB, left by an earlier version; Control Panel start\)/.test(line)));
  // Low memory now: the hard limits stay as the owner set them, and the release leaves them.
  box.setMemory(300);
  await throttle.check();
  assert.equal(box.limit('app-wiki'), '2GiB');
  assert.equal(box.limit('app-notes'), '1GiB');
  assert.equal(box.limit('app-immich-ml'), '256MiB');
  box.setMemory(3000);
  await throttle.check();
  assert.equal(box.limit('app-wiki'), '2GiB');
  assert.equal(box.limit('app-notes'), '1GiB');
  assert.equal(box.limit('app-immich-ml'), undefined);
});

test('while Incus does not answer, the start cleanup is tried again before any throttling', async () => {
  let down = 2;
  const box = fakeBox([app('app-immich-ml', 'immich', 40, { 'limits.memory': '64MiB', 'limits.memory.enforce': 'soft' })],
    { refuseList: () => down-- > 0 });
  const throttle = createMemoryThrottle(box.deps);
  box.setMemory(300);
  await throttle.check();
  assert.equal(box.limit('app-immich-ml'), '64MiB');
  assert.match(box.logs.at(-1)!, /check failed: Incus is starting/);
  await throttle.check();
  assert.equal(box.limit('app-immich-ml'), '64MiB');
  await throttle.check();
  // Cleared first, then throttled from a clean state at its own size, with the floor.
  assert.equal(box.limit('app-immich-ml'), '256MiB');
  assert.equal(box.byName.get('app-immich-ml')!.config[MEMORY_THROTTLE_MARK], '256MiB');
});

test('an app an operation takes while the box is throttled loses its limit; a rollback copy loses it at the release', async () => {
  const box = fakeBox([app('app-immich', 'immich', 300), app('app-immich-ml', 'immich', 5), app('app-memos', 'memos', 400)]);
  const throttle = createMemoryThrottle(box.deps);
  box.setMemory(500);
  await throttle.check();
  assert.equal(box.limit('app-immich'), '300MiB');
  // An update takes Immich; its rollback copy is made from the throttled container's config.
  box.held.push('immich');
  box.byName.set('ye-rollback-app-immich', { ...structuredClone(box.byName.get('app-immich')!), name: 'ye-rollback-app-immich', status: 'Stopped' });
  await throttle.check();
  assert.equal(box.limit('app-immich'), undefined);
  assert.equal(box.limit('app-immich-ml'), undefined);
  assert.equal(box.limit('ye-rollback-app-immich'), undefined, 'the copy carries the app id');
  assert.equal(box.limit('app-memos'), '400MiB', 'other apps keep theirs');
  assert.ok(box.logs.some((line) => /lifted the memory limit of app-immich \(300MiB; an app operation started\)/.test(line)));
  // A copy made from a marked container of an app no operation holds any more is cleared by the release, by its mark.
  box.held.length = 0;
  box.byName.set('ye-rollback-app-memos', { ...structuredClone(box.byName.get('app-memos')!), name: 'ye-rollback-app-memos', status: 'Stopped' });
  box.setMemory(2500);
  await throttle.check();
  assert.equal(box.limit('app-memos'), undefined);
  assert.equal(box.limit('ye-rollback-app-memos'), undefined);
});

test('a start clear that Incus refuses is tried again at the next checks, a few times', async () => {
  let refusals = 2;
  const box = fakeBox([app('app-immich-ml', 'immich', 40, { 'limits.memory': '64MiB', 'limits.memory.enforce': 'soft' })],
    { refusePatch: () => refusals-- > 0 });
  const throttle = createMemoryThrottle(box.deps);
  await throttle.check();
  await throttle.check();
  assert.equal(box.limit('app-immich-ml'), '64MiB');
  await throttle.check();
  assert.equal(box.limit('app-immich-ml'), undefined);
  // One that never clears stops being tried after four checks.
  const stuck = fakeBox([app('app-wiki', 'wiki', 40, { 'limits.memory': '64MiB', 'limits.memory.enforce': 'soft' })], { refusePatch: () => true });
  const stuckThrottle = createMemoryThrottle(stuck.deps);
  for (let i = 0; i < 6; i++) await stuckThrottle.check();
  assert.equal(stuck.logs.filter((line) => line.startsWith('could not lift')).length, 4);
});

test('a start clear refused while memory is low: the limits the throttle sets stay on, only the refused container is tried again', async () => {
  let refuseOld = true;
  const box = fakeBox([
    app('app-old', 'old', 300, { 'limits.memory': '64MiB', 'limits.memory.enforce': 'soft' }),
    app('app-memos', 'memos', 900),
  ], { refusePatch: (name) => name === 'app-old' && refuseOld });
  box.setMemory(500);
  const throttle = createMemoryThrottle(box.deps);
  await throttle.check();
  assert.equal(box.limit('app-memos'), '900MiB', 'low at start: the throttle limits the apps');
  assert.equal(box.limit('app-old'), '64MiB', 'the refused one keeps its old limit (enter() was refused too)');
  await throttle.check();
  await throttle.check();
  assert.equal(box.limit('app-memos'), '900MiB', 'the start retries never lift a limit this run set');
  assert.ok(!box.logs.some((line) => line.startsWith('lifted the memory limit of app-memos')));
  refuseOld = false;
  await throttle.check();
  assert.equal(box.limit('app-old'), undefined, 'the refused container is cleared once Incus lets it');
  assert.equal(box.limit('app-memos'), '900MiB');
  // An old limit the throttle replaced with its own is no longer the start's business: it stays until the release.
  const replaced = fakeBox([app('app-old', 'old', 300, { 'limits.memory': '64MiB', 'limits.memory.enforce': 'soft' })]);
  let refuseFirst = true;
  const replacedDeps = { ...replaced.deps, incus: async (method: string, path: string, body?: { config: Record<string, string> }) => {
    if (method === 'PATCH' && refuseFirst) { refuseFirst = false; return { type: 'error', error: 'Incus is busy' }; }
    return replaced.deps.incus(method, path, body);
  } };
  replaced.setMemory(500);
  const replacedThrottle = createMemoryThrottle(replacedDeps as typeof replaced.deps);
  await replacedThrottle.check();
  assert.equal(replaced.limit('app-old'), '300MiB', "enter() replaced the old limit with the throttle's own");
  await replacedThrottle.check();
  assert.equal(replaced.limit('app-old'), '300MiB');
  replaced.setMemory(2500);
  await replacedThrottle.check();
  assert.equal(replaced.limit('app-old'), undefined, 'the release clears it by its mark');
});

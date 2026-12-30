/**
 * The health monitor's memory throttle (src/lib/health/memory-throttle.ts): soft limits on running apps when memory is
 * low, never on an app an operation holds or one that serves AI models, never under 256 MiB, marked, lifted when the app
 * clearly needs more, and cleared by their mark until none is left (also after a Control Panel restart, and the unmarked
 * soft limits earlier versions left). And the notice, which names the app that uses the most.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { CALM_LOOK_CHECKS, createMemoryThrottle, MEMORY_THROTTLE_MARK } from '../src/lib/health/memory-throttle';

const MIB = 1024 * 1024;
const meminfo = (availableMB: number, swapFreeMB = 0) =>
  `MemTotal:        3300000 kB\nMemAvailable:   ${availableMB * 1024} kB\nSwapFree:       ${swapFreeMB * 1024} kB\n`;

type Instance = { name: string; status: string; config: Record<string, string>; usage: number; swap: number };

interface BoxOptions {
  held?: string[]; refuseList?: () => boolean; refusePatch?: (name: string) => boolean;
  /** Apps whose install record provides AI models; or the records cannot be read. */
  ai?: () => string[];
  /** The apps' names on this box. */
  names?: (appId: string) => string | null;
}

function fakeBox(instances: Array<Omit<Instance, 'swap'> & { swap?: number }>, options: BoxOptions = {}) {
  const held = options.held ?? [];
  const byName = new Map(instances.map((instance): [string, Instance] => [instance.name, { swap: 0, ...instance }]));
  const patches: string[] = [];
  const logs: string[] = [];
  const notices: string[] = [];
  const messages: string[] = [];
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
      if (method === 'GET' && path.endsWith('/state')) return { type: 'sync', metadata: { memory: { usage: instance.usage, swap_usage: instance.swap } } };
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
    aiApps: async () => new Set(options.ai?.() ?? []),
    appName: async (appId: string) => options.names?.(appId) ?? null,
    notify: async (title: string, message: string) => { notices.push(title); messages.push(message); },
    log: (message: string) => logs.push(message),
  };
  return {
    deps, byName, patches, logs, notices, messages, held,
    setMemory: (availableMB: number, swapFreeMB = 0) => { memory = meminfo(availableMB, swapFreeMB); },
    limit: (name: string) => byName.get(name)!.config['limits.memory'],
    uses: (name: string, usageMiB: number, swapMiB = 0) => Object.assign(byName.get(name)!, { usage: usageMiB * MIB, swap: swapMiB * MIB }),
  };
}

const app = (name: string, appId: string, usageMiB: number, config: Record<string, string> = {}, status = 'Running') =>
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

test('an app that serves AI models is never limited, whatever it uses', async () => {
  const box = fakeBox([app('app-ollama', 'ollama', 1400), app('app-ollama-helper', 'ollama', 300), app('app-memos', 'memos', 900)],
    { ai: () => ['ollama'] });
  box.setMemory(500);
  const throttle = createMemoryThrottle(box.deps);
  await throttle.check();
  assert.equal(box.limit('app-ollama'), undefined, 'a model that loads is not pushed into swap');
  assert.equal(box.limit('app-ollama-helper'), undefined, 'none of its containers is');
  assert.equal(box.limit('app-memos'), '900MiB');
});

test('install records that cannot be read: nobody is limited in that check, the next one does it', async () => {
  let unreadable = true;
  const box = fakeBox([app('app-ollama', 'ollama', 1400), app('app-memos', 'memos', 900)],
    { ai: () => { if (unreadable) throw new Error('the install records do not answer'); return ['ollama']; } });
  box.setMemory(500);
  const throttle = createMemoryThrottle(box.deps);
  await throttle.check();
  assert.deepEqual(box.patches, []);
  assert.deepEqual(box.notices, []);
  assert.match(box.logs.at(-1)!, /check failed: the install records do not answer/);
  unreadable = false;
  await throttle.check();
  assert.equal(box.limit('app-memos'), '900MiB');
  assert.equal(box.limit('app-ollama'), undefined);
  assert.deepEqual(box.notices, ['Server memory is low']);
});

test('a limited app that needs clearly more loses its limit while memory is still low; one that keeps its size keeps it', async () => {
  const box = fakeBox([
    app('app-memos', 'memos', 300), app('app-wiki', 'wiki', 300), app('app-photos', 'photos', 2000),
    { ...app('app-notes', 'notes', 300), swap: 900 * MIB },
  ]);
  box.setMemory(500);
  const throttle = createMemoryThrottle(box.deps);
  await throttle.check();
  for (const name of ['app-memos', 'app-wiki', 'app-notes']) assert.equal(box.limit(name), '300MiB', name);
  await throttle.check();
  assert.equal(box.limit('app-notes'), '300MiB', 'what it had in swap when it was limited is no growth');
  box.uses('app-memos', 300, 400);
  box.uses('app-wiki', 280, 200);
  box.uses('app-photos', 2000, 400);
  await throttle.check();
  assert.equal(box.limit('app-memos'), undefined, '300 to 700 MiB');
  assert.equal(box.byName.get('app-memos')!.config[MEMORY_THROTTLE_MARK], undefined);
  assert.equal(box.limit('app-wiki'), '300MiB', '180 MiB more is under 256 MiB');
  assert.equal(box.limit('app-photos'), '2000MiB', '400 MiB more is under a quarter');
  assert.equal(box.logs.filter((line) => line.startsWith('lifted the memory limit of app-memos')).length, 1);
  // It stays free until the box recovers, and is limited again when memory is low again.
  await throttle.check();
  assert.equal(box.limit('app-memos'), undefined);
  assert.equal(box.logs.filter((line) => line.startsWith('lifted')).length, 1);
  box.setMemory(2500);
  await throttle.check();
  box.setMemory(500);
  await throttle.check();
  assert.equal(box.limit('app-memos'), '300MiB');
  // What it used the first time is forgotten: only growth since this limit counts.
  await throttle.check();
  assert.equal(box.limit('app-memos'), '300MiB');
  assert.deepEqual(box.notices, ['Server memory is low', 'Memory recovered', 'Server memory is low']);
});

test('a lift Incus refuses at the release is tried again until it is done', async () => {
  let refusals = 10;
  const box = fakeBox([app('app-memos', 'memos', 900), app('app-wiki', 'wiki', 400)],
    { refusePatch: (name) => name === 'app-memos' && box.limit('app-memos') !== undefined && refusals-- > 0 });
  box.setMemory(500);
  const throttle = createMemoryThrottle(box.deps);
  await throttle.check();
  assert.equal(box.limit('app-memos'), '900MiB');
  box.setMemory(2500);
  const logged = box.logs.length;
  await throttle.check();
  assert.equal(box.limit('app-memos'), '900MiB', 'the container is stopping: Incus refuses');
  assert.equal(box.limit('app-wiki'), undefined);
  for (let i = 0; i < 9; i++) await throttle.check();
  assert.equal(box.limit('app-memos'), '900MiB');
  await throttle.check();
  assert.deepEqual(Object.keys(box.byName.get('app-memos')!.config), ['user.youeye.app_id'], 'limit and mark are gone');
  const lines = box.logs.slice(logged).filter((line) => line.includes('app-memos'));
  assert.equal(lines.length, 2, lines.join('\n'));
  assert.match(lines[0], /^could not lift the memory limit of app-memos: Incus is busy/);
  assert.match(lines[1], /^lifted the memory limit of app-memos \(900MiB; memory recovered\)/);
  assert.deepEqual(box.notices, ['Server memory is low', 'Memory recovered'], 'told once');
  // Done: nothing is asked of Incus any more.
  const patches = box.patches.length;
  await throttle.check();
  assert.equal(box.patches.length, patches);
});

test('a refused lift ends with its container, and with a new limit when memory is low again', async () => {
  let refuse = false;
  let lists = 0;
  const box = fakeBox([app('app-memos', 'memos', 900), app('app-wiki', 'wiki', 400)],
    { refusePatch: () => refuse, refuseList: () => { lists++; return false; } });
  const throttle = createMemoryThrottle(box.deps);
  box.setMemory(500);
  await throttle.check();
  refuse = true;
  box.setMemory(2500);
  await throttle.check();
  assert.equal(box.limit('app-memos'), '900MiB');
  assert.equal(box.limit('app-wiki'), '400MiB');
  box.byName.delete('app-wiki');
  await throttle.check();
  // Low again: the new limit replaces the old one, and stays while memory is low.
  refuse = false;
  box.uses('app-memos', 700);
  box.setMemory(500);
  await throttle.check();
  assert.equal(box.limit('app-memos'), '700MiB');
  await throttle.check();
  await throttle.check();
  assert.equal(box.limit('app-memos'), '700MiB');
  box.setMemory(2500);
  await throttle.check();
  assert.equal(box.limit('app-memos'), undefined);
  const before = lists;
  await throttle.check();
  assert.equal(lists, before, 'nothing waits any more: Incus is not asked');
});

test('a stopped container loses its limit while memory is still low', async () => {
  const box = fakeBox([app('app-memos', 'memos', 900), app('app-wiki', 'wiki', 400)]);
  box.setMemory(500);
  const throttle = createMemoryThrottle(box.deps);
  await throttle.check();
  box.byName.get('app-memos')!.status = 'Stopped';
  await throttle.check();
  assert.equal(box.limit('app-memos'), undefined, 'its next start is not held at its old size');
  assert.equal(box.byName.get('app-memos')!.config[MEMORY_THROTTLE_MARK], undefined);
  assert.equal(box.limit('app-wiki'), '400MiB');
});

test('the notice names the app that uses the most, by its name on this box, once per spell', async () => {
  const names: Record<string, string> = { ollama: 'Ollama', photos: 'Family photos' };
  const ai = fakeBox([app('app-memos', 'memos', 900), { ...app('app-ollama', 'ollama', 2277), swap: 1000 * MIB }],
    { ai: () => ['ollama'], names: (id) => names[id] ?? null });
  ai.setMemory(500);
  const throttle = createMemoryThrottle(ai.deps);
  await throttle.check();
  await throttle.check();
  assert.deepEqual(ai.messages, ['Apps are running slower to stay stable. Ollama uses the most: 3.2 GB. Consider closing unused apps or adding more RAM.']);

  // An app's containers count together.
  const several = fakeBox([app('app-memos', 'memos', 500), app('app-photos', 'photos', 400), app('app-photos-db', 'photos', 300)],
    { names: (id) => names[id] ?? null });
  several.setMemory(500);
  await createMemoryThrottle(several.deps).check();
  assert.deepEqual(several.messages, ['Apps are running slower to stay stable. Family photos uses the most: 700 MB. Consider closing unused apps or adding more RAM.']);

  // Nobody was limited: the notice is sent all the same, and does not say that apps are slower.
  const alone = fakeBox([app('app-ollama', 'ollama', 2048)], { ai: () => ['ollama'], names: (id) => names[id] ?? null });
  alone.setMemory(500);
  await createMemoryThrottle(alone.deps).check();
  assert.deepEqual(alone.notices, ['Server memory is low']);
  assert.deepEqual(alone.messages, ['Ollama uses the most: 2.0 GB. Consider closing unused apps or adding more RAM.']);
});

test('without a readable name the notice keeps its plain text', async () => {
  const plain = 'Apps are running slower to stay stable. Consider closing unused apps or adding more RAM.';
  for (const names of [() => null, () => ' ', () => { throw new Error('the dashboard database did not answer'); }]) {
    const box = fakeBox([app('app-memos', 'memos', 900)], { names });
    box.setMemory(500);
    await createMemoryThrottle(box.deps).check();
    assert.deepEqual(box.messages, [plain]);
    assert.equal(box.limit('app-memos'), '900MiB');
  }
});

test('a marked limit this run did not set goes while memory is low, also from an app that serves AI models', async () => {
  // The previous version limited a loading model; Incus refuses to lift it at the start and for a while after.
  let refusals = 7;
  const mark = { 'limits.memory': '1400MiB', 'limits.memory.enforce': 'soft', [MEMORY_THROTTLE_MARK]: '1400MiB' };
  const box = fakeBox([app('app-ollama', 'ollama', 1400, mark), app('app-memos', 'memos', 900)],
    { ai: () => ['ollama'], refusePatch: (name) => name === 'app-ollama' && refusals-- > 0 });
  box.setMemory(500);
  const throttle = createMemoryThrottle(box.deps);
  for (let i = 0; i < 6; i++) await throttle.check();
  assert.equal(box.limit('app-ollama'), undefined);
  assert.equal(box.limit('app-memos'), '900MiB');
});

test('a marked limit Incus did not lift in the four tries of the start is still tried while memory is fine', async () => {
  let refusals = 8;
  const box = fakeBox([app('app-ollama', 'ollama', 1400, { 'limits.memory': '1400MiB', 'limits.memory.enforce': 'soft', [MEMORY_THROTTLE_MARK]: '1400MiB' })],
    { ai: () => ['ollama'], refusePatch: () => refusals-- > 0 });
  const throttle = createMemoryThrottle(box.deps);
  for (let i = 0; i < 12; i++) await throttle.check();
  assert.equal(box.limit('app-ollama'), undefined);
  assert.equal(box.logs.filter((line) => line.startsWith('could not lift')).length, 4, 'the later tries are quiet');
});

test('a limit Incus set although its operation was not seen to end still goes when the app grows', async () => {
  const box = fakeBox([app('app-memos', 'memos', 300)]);
  box.setMemory(500);
  let slow = true;
  const throttle = createMemoryThrottle({ ...box.deps, wait: async () => { if (slow) { slow = false; throw new Error('no answer in 60 s'); } return undefined; } });
  await throttle.check();
  assert.equal(box.limit('app-memos'), '300MiB');
  await throttle.check();
  assert.equal(box.limit('app-memos'), '300MiB', 'its size is known: it stays');
  box.uses('app-memos', 300, 400);
  await throttle.check();
  assert.equal(box.limit('app-memos'), undefined);
});

test('a marked container that comes back after memory recovered loses its limit within 10 minutes; an owner\'s limit stays', async () => {
  const box = fakeBox([app('app-memos', 'memos', 900), app('app-notes', 'notes', 300, { 'limits.memory': '2GiB' })]);
  const throttle = createMemoryThrottle(box.deps);
  await throttle.check();
  // An update's rollback renames its copy to the app's name: the limit of the low spell is back with it.
  Object.assign(box.byName.get('app-memos')!.config, { 'limits.memory': '900MiB', 'limits.memory.enforce': 'soft', [MEMORY_THROTTLE_MARK]: '900MiB' });
  for (let i = 0; i < CALM_LOOK_CHECKS; i++) await throttle.check();
  assert.equal(CALM_LOOK_CHECKS * 15, 600, 'one look every 10 minutes');
  assert.deepEqual(Object.keys(box.byName.get('app-memos')!.config), ['user.youeye.app_id']);
  assert.equal(box.limit('app-notes'), '2GiB', 'a hard limit is the owner\'s');
  assert.ok(box.logs.some((line) => /app-memos \(900MiB; left behind\)/.test(line)), box.logs.join('\n'));
  assert.deepEqual(box.notices, []);
});

test('a calm hour lists the containers 6 times; a listing Incus refuses is tried again at the next check', async () => {
  let refuse = false;
  let lists = 0;
  const box = fakeBox([app('app-memos', 'memos', 900)], { refuseList: () => { lists++; return refuse; } });
  const throttle = createMemoryThrottle(box.deps);
  await throttle.check();
  lists = 0;
  for (let i = 0; i < 240; i++) await throttle.check();
  assert.equal(lists, 6);
  for (let i = 0; i < CALM_LOOK_CHECKS - 3; i++) await throttle.check();
  lists = 0;
  refuse = true;
  for (let i = 0; i < 3; i++) await throttle.check();
  refuse = false;
  await throttle.check();
  await throttle.check();
  assert.equal(lists, 3, 'refused twice, then once more, and then not before the next 10 minutes');
});

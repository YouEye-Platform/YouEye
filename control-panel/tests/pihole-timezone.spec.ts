import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { piholeManifest } from '../src/lib/infrastructure/manifests';
import { loadSource } from './fixtures/update-provider-harness';
import * as systemContainerLock from '../src/lib/infrastructure/system-container-lock';

const root = process.cwd();
const MARK = 'user.youeye.env-restart-pending';

test("every Pi-hole deploy takes the box's time zone; no fixed zone is left", () => {
  assert.equal(piholeManifest('192.0.2.10', 'Europe/Berlin').environment?.TZ, 'Europe/Berlin');
  assert.equal(piholeManifest('192.0.2.10', 'UTC').environment?.TZ, 'UTC');
  const deployer = readFileSync(path.join(root, 'src/lib/infrastructure/deployer.ts'), 'utf8');
  // Setup's step, the reconcile of a missing Pi-hole and the reconcile's repair.
  assert.equal(deployer.match(/piholeManifest\(/g)?.length, 3);
  assert.equal(deployer.match(/piholeManifest\(hostIP, await readPlatformTimezone\(\)\)/g)?.length, 3);
  assert.match(deployer, /import \{ readPlatformTimezone \} from '@\/lib\/updates\/auto-settings';/);
  let fixed = '';
  try {
    fixed = execFileSync('grep', ['-rn', 'America/New_York', path.join(root, 'src/lib')], { encoding: 'utf8' });
  } catch { /* grep exits 1 when nothing matches */ }
  assert.equal(fixed, '');
});

/**
 * pihole-timezone.ts over a fake Incus holding Pi-hole (`state`, `config`), with the real restart mark of
 * propagation.ts. `events` in order; `restartFails` fails a restart after its stop (Pi-hole left stopped).
 */
function piholeWorld(input: { state?: string; config?: Record<string, string>; restartFails?: boolean; healthy?: boolean; missing?: boolean;
  health?: Promise<boolean>; admitted?: Promise<void> } = {}) {
  const box = { state: input.state ?? 'Running', config: { ...(input.config ?? { 'environment.TZ': 'America/New_York' }) } };
  const events: string[] = [];
  const incusRequest = async (method: string, url: string, body?: any) => {
    assert.equal(url, '/1.0/instances/youeye-pihole');
    if (input.missing) return { type: 'error', error: 'Instance not found', error_code: 404 };
    if (method === 'GET') return { type: 'sync', metadata: { config: { ...box.config } } };
    if (method === 'PATCH') {
      for (const [key, value] of Object.entries(body.config as Record<string, string>)) {
        if (value === '') delete box.config[key]; else box.config[key] = value;
      }
      events.push(`patch:${JSON.stringify(body.config)}`);
      return { type: 'sync' };
    }
    throw new Error(`unexpected ${method}`);
  };
  const propagation = loadSource('lib/market/propagation.ts', (name) => name === '@/lib/incus/server' ? { incusRequest } : {});
  const pihole = loadSource('lib/infrastructure/pihole-timezone.ts', (name) => ({
    '@/lib/incus/server': { incusRequest },
    '@/lib/incus/snapshot': {
      containerState: async () => box.state,
      restartContainer: async (_name: string, options: { reason?: string }) => {
        events.push(`restart:${options.reason}:TZ=${box.config['environment.TZ']}`);
        box.state = 'Stopped';
        if (input.restartFails) throw new Error('Container youeye-pihole could not start after its stop: proxy busy');
        box.state = 'Running';
      },
      startContainer: async () => { events.push('start'); box.state = 'Running'; },
      waitForRunning: async () => {},
    },
    '@/lib/market/propagation': propagation,
    '@/lib/market/update-admission': { withPlatformLifecycle: async (work: () => unknown) => {
      await input.admitted;
      events.push('lifecycle');
      try { return await work(); } finally { events.push('lifecycle-end'); }
    } },
    '@/lib/updates/auto-settings': { readPlatformTimezone: async () => 'Europe/Berlin' },
    './health-checks': { waitForPiHole: async () => { events.push('health'); return input.health ? await input.health : input.healthy ?? true; } },
    './system-images': { SYSTEM_IMAGES: { pihole: { containerName: 'youeye-pihole' } } },
    './system-container-lock': systemContainerLock,
  } as Record<string, unknown>)[name] ?? {});
  return { box, events, module: pihole };
}

test("a System update's rebuilt Pi-hole gets the box's zone before its first start, with no restart owed", async () => {
  const w = piholeWorld({ state: 'Stopped', config: { 'environment.TZ': 'America/New_York', [MARK]: '1' } });
  assert.equal(await w.module.setPiholeTimezoneBeforeStart('youeye-pihole'), 'Europe/Berlin');
  assert.equal(w.box.config['environment.TZ'], 'Europe/Berlin');
  assert.equal(w.box.config[MARK], undefined);
  assert.ok(!w.events.some(e => e.startsWith('restart') || e === 'start'), w.events.join());
});

test('Pi-hole holds the zone only with no restart owed; no Pi-hole has nothing to move', async () => {
  assert.equal(await piholeWorld({ config: { 'environment.TZ': 'Europe/Berlin' } }).module.piholeHoldsTimezone('Europe/Berlin'), true);
  assert.equal(await piholeWorld().module.piholeHoldsTimezone('Europe/Berlin'), false);
  assert.equal(await piholeWorld({ config: { 'environment.TZ': 'Europe/Berlin', [MARK]: '1' } }).module.piholeHoldsTimezone('Europe/Berlin'), false);
  assert.equal(await piholeWorld({ missing: true }).module.piholeHoldsTimezone('Europe/Berlin'), true);
});

test('a running Pi-hole is written, restarted once on the zone under the platform lifecycle, and checked', async () => {
  const w = piholeWorld();
  assert.equal(await w.module.movePiholeToTimezone('Europe/Berlin'), 'restarted');
  assert.deepEqual(w.events, [
    'lifecycle',
    `patch:${JSON.stringify({ 'environment.TZ': 'Europe/Berlin', [MARK]: '1' })}`,
    'restart:time zone move:TZ=Europe/Berlin',
    `patch:${JSON.stringify({ [MARK]: '' })}`,
    'health',
    'lifecycle-end',
  ]);
  assert.equal(w.box.state, 'Running');
  assert.equal(await w.module.piholeHoldsTimezone('Europe/Berlin'), true);

  // A zone written before whose restart never happened: restarted, nothing written again.
  const owed = piholeWorld({ config: { 'environment.TZ': 'Europe/Berlin', [MARK]: '1' } });
  assert.equal(await owed.module.movePiholeToTimezone('Europe/Berlin'), 'restarted');
  assert.deepEqual(owed.events.filter(e => e.startsWith('restart')), ['restart:time zone move:TZ=Europe/Berlin']);
  assert.equal(owed.box.config[MARK], undefined);
});

test('a restart that stops Pi-hole and fails to start it starts it again, and the restart stays owed', async () => {
  const w = piholeWorld({ restartFails: true });
  await assert.rejects(w.module.movePiholeToTimezone('Europe/Berlin'), /could not start after its stop/);
  assert.equal(w.box.state, 'Running', 'never left stopped');
  assert.ok(w.events.includes('start'), w.events.join());
  assert.equal(w.box.config[MARK], '1', 'the next night restarts it again');
  assert.equal(w.events.at(-1), 'lifecycle-end');
});

test('a stopped Pi-hole is written and reads the zone at its next start; no restart', async () => {
  const w = piholeWorld({ state: 'Stopped' });
  assert.equal(await w.module.movePiholeToTimezone('Europe/Berlin'), 'stopped');
  assert.equal(w.box.config['environment.TZ'], 'Europe/Berlin');
  assert.equal(w.box.config[MARK], undefined);
  assert.equal(w.box.state, 'Stopped');
  assert.ok(!w.events.some(e => e.startsWith('restart') || e === 'start' || e === 'health'), w.events.join());
});

test('a Pi-hole that restarted on the zone but does not answer yet is reported, and not restarted again', async () => {
  const w = piholeWorld({ healthy: false });
  await assert.rejects(w.module.movePiholeToTimezone('Europe/Berlin'), /restarted on Europe\/Berlin, but its DNS did not answer/);
  assert.equal(w.box.config[MARK], undefined);
  assert.equal(await w.module.piholeHoldsTimezone('Europe/Berlin'), true);

  // Frozen (or a state that can't be read): written, the restart stays owed.
  const frozen = piholeWorld({ state: 'Frozen' });
  await assert.rejects(frozen.module.movePiholeToTimezone('Europe/Berlin'), /it is Frozen/);
  assert.equal(frozen.box.config[MARK], '1');
});

test('the move never runs beside a System update of Pi-hole, and a System update or a backup read waits for the move', async () => {
  // A System update holds Pi-hole: the move does nothing and the next night tries again.
  const during = piholeWorld();
  let endUpdate!: () => void;
  const update = systemContainerLock.withSystemContainerLock('youeye-pihole', () => new Promise<void>(done => { endUpdate = done; }));
  await assert.rejects(during.module.movePiholeToTimezone('Europe/Berlin'), /Pi-hole is busy \(a System update of it, or a backup reading it\)/);
  assert.deepEqual(during.events, []);
  assert.equal(during.box.config['environment.TZ'], 'America/New_York');
  endUpdate();
  await update;
  assert.equal(systemContainerLock.systemContainerBusy('youeye-pihole'), false);

  // A move that runs holds Pi-hole until it is back and answering.
  let answer!: (ok: boolean) => void;
  const w = piholeWorld({ health: new Promise<boolean>(done => { answer = done; }) });
  const moving = w.module.movePiholeToTimezone('Europe/Berlin');
  const order: string[] = [];
  await new Promise(resolve => setImmediate(resolve));
  const waiting = systemContainerLock.withSystemContainerLock('youeye-pihole', () => { order.push(`update after ${w.events.at(-1)}`); });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, []);
  answer(true);
  assert.equal(await moving, 'restarted');
  await waiting;
  assert.deepEqual(order, ['update after health'], 'only once Pi-hole is back and answering');

  // The updater and the backup's read of Pi-hole's config take the lock.
  const updater = readFileSync(path.join(root, 'src/lib/infrastructure/system-updater.ts'), 'utf8');
  assert.match(updater, /if \(options\.dryRun\) return update\(\);[\s\S]{0,200}return withSystemContainerLock\(containerName, update\);/);
  const backup = readFileSync(path.join(root, 'src/lib/backup/core-backup.ts'), 'utf8');
  assert.match(backup, /await withSystemContainerLock\('youeye-pihole', \(\) => execShell\(\s*'youeye-pihole',\s*'cat \/etc\/pihole\/pihole\.toml'/);
});


test('a move that waited for an update which wrote the zone already restarts nothing', async () => {
  let admit!: () => void;
  const w = piholeWorld({ admitted: new Promise<void>(done => { admit = done; }) });
  // The move passes its busy check and waits at the platform lifecycle; an update takes Pi-hole meanwhile.
  const moving = w.module.movePiholeToTimezone('Europe/Berlin');
  let endUpdate!: () => void;
  const update = systemContainerLock.withSystemContainerLock('youeye-pihole', async () => {
    await new Promise<void>(done => { endUpdate = done; });
    w.box.config['environment.TZ'] = 'Europe/Berlin';
  });
  admit();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(w.events, ['lifecycle'], 'the move waits for the update');
  endUpdate();
  await update;
  assert.equal(await moving, 'held');
  assert.ok(!w.events.some(e => e.startsWith('restart') || e.startsWith('patch')), w.events.join());
});

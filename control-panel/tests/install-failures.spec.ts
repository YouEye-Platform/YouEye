/** What a failed install says and leaves: the engine over a fake Incus (fixtures/engine-world.ts). */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { deployError, deployFailureMessage, imageOrCreate, markDeployPhase, type DeployPhase, type DeployReason } from '../src/lib/infrastructure/deploy-error';
import { PIN, appFixture } from './fixtures/app-format';
import { engineWorld, type EngineWorldOptions } from './fixtures/engine-world';

const operations = mkdtempSync(path.join(tmpdir(), 'install-failures-'));
process.env.YOUEYE_INSTALL_OPERATIONS_DIR = operations;
after(() => rmSync(operations, { recursive: true, force: true }));

const SECRET = 'made-up-secret-in-the-error';
const PASSWORD = 'made-up-generated-password';
const CONFIG = { data: ['/config'], files: [{ path: '/config/demo.conf', template: 'mode = home\n' }] };

/** Install and keep what a person can read of it: the events and the final error, as saved on the box. */
async function installed(options: EngineWorldOptions, signal?: AbortSignal) {
  const tracker = await import('../src/lib/market/install-tracker');
  const world = engineWorld(options);
  const appId = options.manifest.metadata.id;
  const error = await world.install('user-admin', signal);
  tracker.startTracking(appId, 'Demo');
  for (const event of world.events) tracker.trackEvent(appId, event);
  tracker.finishTracking(appId, error ?? undefined);
  const text = readFileSync(path.join(operations, `${appId}.json`), 'utf8');
  return { world, error, text, saved: JSON.parse(text) as { error?: string; events: typeof world.events },
    log: tracker.describeErrorChainForLog(error) };
}

const cases: Array<{ name: string; at: 'image' | 'create' | 'configure' | 'start' | 'read-back'; text: string; phase: DeployPhase; reason: DeployReason }> = [
  { name: 'an image its registry does not have', at: 'image', phase: 'image', reason: 'not-found',
    text: 'Failed creating instance from image: Failed getting remote image info: Failed to run: skopeo inspect docker://ghcr.io/example/demo: manifest unknown' },
  { name: 'an image that does not fit', at: 'image', phase: 'image', reason: 'no-space',
    text: 'Failed creating instance from image: Unpack failed: write /layer: no space left on device' },
  { name: 'a container the box refuses', at: 'create', phase: 'create', reason: 'refused', text: 'Instance "app-demo" already exists' },
  { name: 'a container that cannot be made for an unknown reason', at: 'create', phase: 'create', reason: 'unknown', text: 'Something odd' },
  { name: 'a file that cannot be written', at: 'configure', phase: 'configure', reason: 'unknown', text: 'The file could not be sent' },
  { name: 'a full box while its files are written', at: 'configure', phase: 'configure', reason: 'no-space', text: 'ENOSPC: no space left on device' },
  { name: 'a box that does not confirm the container', at: 'read-back', phase: 'read-back', reason: 'unknown', text: 'Bad answer' },
  { name: 'a container that does not start', at: 'start', phase: 'start', reason: 'refused', text: 'Failed to exec: permission denied' },
];

for (const { name, at, text, phase, reason } of cases) {
  test(`the event, the saved operation and the final error name it: ${name}`, async () => {
    const run = await installed({ manifest: appFixture(at === 'configure' ? CONFIG : {}),
      fail: { at, error: `${text} (token ${SECRET})` } });
    const sentence = deployFailureMessage('app-demo', phase, reason);
    assert.equal(run.saved.error, sentence);
    const event = run.world.events.find((candidate) => candidate.status === 'error' && candidate.errorContext?.phase);
    assert.equal(event?.message, sentence);
    assert.deepEqual([event?.errorContext?.phase, event?.errorContext?.reason], [phase, reason]);
    const saved = run.saved.events.find((candidate) => candidate.errorContext?.phase);
    assert.deepEqual([saved?.message, saved?.errorContext?.phase, saved?.errorContext?.reason], [sentence, phase, reason]);
    assert.ok(!run.text.includes(SECRET) && !JSON.stringify(run.world.events).includes(SECRET), 'Incus\'s own text is shown to nobody');
    assert.ok(run.log.includes(SECRET), 'the log keeps the cause');
  });
}


test('an earlier operation that still runs, and a container that never runs, are named too', async () => {
  const busy = await installed({ manifest: appFixture(), fail: { at: 'earlier-operation' } });
  assert.equal(busy.saved.error, deployFailureMessage('app-demo', 'create', 'busy'));
  const stuck = await installed({ manifest: appFixture(), fail: { at: 'never-runs' } });
  assert.equal(stuck.saved.error, deployFailureMessage('app-demo', 'start', 'timeout'));
});

test('the reason comes from the lists, whatever the box or the registry wrote', () => {
  const reason = (phase: DeployPhase, text: string) => {
    const error = deployError('app-demo', markDeployPhase(phase, new Error(text)));
    assert.equal(error.phase, phase);
    return error.reason;
  };
  assert.equal(reason('image', 'Failed getting remote image info: dial tcp: lookup ghcr.io: i/o timeout'), 'timeout');
  assert.equal(reason('image', 'Failed getting remote image info: unauthorized'), 'refused');
  assert.equal(reason('image', 'write /var/lib/incus: no space left on device'), 'no-space');
  assert.equal(reason('create', 'Creating app-demo timed out after 60 s'), 'timeout');
  assert.equal(reason('create', 'Storage volume "media" not found'), 'not-found');
  assert.equal(reason('start', 'Instance is busy running a "stop" operation'), 'busy');
  assert.equal(reason('start', 'Something else'), 'unknown');
  // Hexadecimal digests hold any digits: 401 in one is no refusal.
  assert.equal(reason('image', `Something odd with ${'401'.repeat(22)}`), 'unknown');
  const where = imageOrCreate(true);
  assert.equal(where(new Error('Failed getting remote image info: Failed to run: skopeo inspect docker://ghcr.io/x: manifest unknown')), 'image');
  assert.equal(where(new Error('Storage pool not found')), 'create');
  assert.equal(imageOrCreate(false)(new Error('not found')), 'create');
  assert.equal(deployError('app-demo', new Error('no part')).phase, 'configure');
});

test('a phase or reason that is not on the lists is not kept', async () => {
  const tracker = await import('../src/lib/market/install-tracker');
  tracker.startTracking('demo', 'Demo');
  tracker.trackEvent('demo', { step: 1, totalSteps: 2, message: 'Failed', status: 'error',
    errorContext: { phase: SECRET as never, reason: SECRET as never } });
  tracker.finishTracking('demo', new Error('x'));
  assert.ok(!readFileSync(path.join(operations, 'demo.json'), 'utf8').includes(SECRET));
});

const jobApp = () => appFixture({ jobs: [{ name: 'page', image: `ghcr.io/example/page${PIN}`, command: ['/bin/page'], when: ['install'],
  env: { ADMIN: '${secret.admin_password}' } }] });

test('a failed job says its own line: in the event, the saved operation and the final error', async () => {
  const run = await installed({ manifest: jobApp(), job: { exitCode: 3,
    stdout: `starting ${SECRET}\nyoueye-message: The folder is not empty\n`, stderr: 'trace\n' } });
  assert.deepEqual(run.world.state.commands.map((entry) => entry.command), [['/bin/page']]);
  assert.equal(run.saved.error, 'The job page failed: The folder is not empty');
  const event = run.saved.events.find((candidate) => candidate.status === 'error' && candidate.message.startsWith('The job'));
  assert.equal(event?.message, 'The job page failed: The folder is not empty');
  assert.ok(!run.text.includes(SECRET) && !JSON.stringify(run.saved.error).includes('trace'));
});

test('a failed job without the line, or with a secret in it, says only its name', async () => {
  for (const stdout of [`starting ${SECRET}\n`, `youeye-message: Sign in with ${PASSWORD}\n${SECRET}\n`]) {
    const run = await installed({ manifest: jobApp(), job: { exitCode: 3, stdout } });
    assert.equal(run.saved.error, 'The job page failed');
    assert.ok(run.saved.events.some((event) => event.status === 'error' && event.message === 'The job page failed'));
    assert.ok(!run.text.includes(SECRET) && !run.text.includes(PASSWORD));
  }
});

test('a job whose container cannot be made names that container and the part', async () => {
  const run = await installed({ manifest: jobApp(), fail: { at: 'create', error: `odd ${SECRET}` } });
  assert.equal(run.saved.error, deployFailureMessage('app-demo-page', 'create', 'unknown'));
  assert.ok(!run.text.includes(SECRET));
});

test('after a failed first install another administrator installs the app and owns it', async () => {
  const world = engineWorld({ manifest: appFixture(), fail: { at: 'start', error: 'permission denied' } });
  assert.ok(await world.install('user-a'));
  assert.equal(world.state.policy?.state, 'deleted', 'the failed install leaves no claim on the app');
  assert.equal(world.state.metadata, null);
  assert.equal(world.state.lease, null);
  world.state.fail = null;
  assert.equal(await world.install('user-b'), null);
  assert.equal(world.state.policy?.ownerId, 'user-b');
  assert.equal(world.state.policy?.installationId, '10000000-0000-4000-8000-000000000002', 'a new installation, not the failed one');
  assert.equal(world.state.instances.get('app-demo')?.status, 'Running');
});

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AppJobError, IDLE_INIT, JOB_TAG, deleteLeftoverJobs, installJobs, jobContainerName, jobVolumes, jobsFor, lastLines, runAppJob,
  startAroundJobs, type AppJobDeps, type AppJobRun,
} from '../src/lib/market/app-jobs';
import type { JobSpec, StorageVolumeMeta } from '../src/lib/market/types';

// A job runs in a container made for the run (the app's tags plus the job tag, no autostart), on an idle init, by
// exec with its timeout, and the container is deleted whatever the outcome. Incus here is a fake that keeps instances.

const owner = { appId: 'notes', installationId: 'inst-1' };
const job = (changes: Partial<JobSpec> = {}): JobSpec => ({
  name: 'migrate', image: 'docker.io/library/busybox@sha256:' + 'a'.repeat(64), environment: { MODE: 'up' },
  data: [{ path: '/srv', mainPath: '/data' }], when: ['install', 'update'], timeout: 30_000, ...changes,
});

type Instance = { config: Record<string, string>; running: boolean };
function fakeIncus(options: {
  imageConfig?: Record<string, string>;
  exec?: (argv: string[]) => { exitCode: number; stdout: string; stderr: string } | Error;
  existing?: Record<string, Record<string, string>>;
  noShell?: boolean;
} = {}) {
  const instances = new Map<string, Instance>(Object.entries(options.existing ?? {}).map(([name, config]) => [name, { config, running: false }]));
  const events: string[] = [];
  const execs: Array<{ name: string; argv: string[]; options: Record<string, unknown> }> = [];
  let now = 0;
  const deps: AppJobDeps = {
    async deploy(manifest, _host, nic, opts) {
      assert.equal(manifest.autostart, false);
      assert.equal(opts.start, false);
      assert.deepEqual(opts.owner, owner);
      assert.ok(nic.eth0, 'the job has the app NIC');
      events.push(`create:${manifest.containerName}`);
      instances.set(manifest.containerName, { running: false, config: {
        'user.youeye.app_id': opts.owner.appId, 'user.youeye.installation_id': opts.owner.installationId,
        'boot.autostart': 'false', ...opts.config, ...(options.imageConfig ?? { 'oci.entrypoint': '/entrypoint.sh migrate', 'oci.cwd': '/app', 'oci.uid': '1000', 'oci.gid': '1000' }),
        ...Object.fromEntries(Object.entries(manifest.environment).map(([k, v]) => [`environment.${k}`, v])),
      } });
    },
    async request<T>(method: string, path: string, body?: unknown) {
      const name = decodeURIComponent(path.split('/')[3] ?? '');
      const instance = instances.get(name);
      if (method === 'GET' && path === '/1.0/instances?recursion=1') {
        return { type: 'sync', metadata: [...instances].map(([n, i]) => ({ name: n, config: i.config })) as T };
      }
      if (!instance) return { type: 'error', error: 'Instance not found' };
      if (method === 'GET') return { type: 'sync', metadata: { config: instance.config } as T };
      if (method === 'PATCH') {
        Object.assign(instance.config, (body as { config: Record<string, string> }).config);
        events.push(`patch:${name}:${instance.config['oci.entrypoint']}`);
        return { type: 'sync' };
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
    async wait(answer) {
      if (answer.type === 'error') throw new Error(answer.error ?? 'Incus refused');
      return answer.metadata;
    },
    async start(name) { events.push(`start:${name}`); instances.get(name)!.running = true; },
    async waitExec() { return { shell: !options.noShell }; },
    async exec(name, argv, opts) {
      execs.push({ name, argv, options: opts });
      events.push(`exec:${name}`);
      now += 2000;
      const answer = options.exec?.(argv) ?? { exitCode: 0, stdout: 'migrated\n', stderr: '' };
      if (answer instanceof Error) throw answer;
      return answer;
    },
    async readConfig(name) { return instances.get(name)?.config ?? null; },
    async remove(name, by) {
      const instance = instances.get(name);
      if (!instance) return 'absent';
      assert.equal(instance.config['user.youeye.installation_id'], by.installationId, 'only this installation\'s instance is deleted');
      events.push(`delete:${name}`);
      instances.delete(name);
      return 'deleted';
    },
    now: () => now,
  };
  return { deps, instances, events, execs };
}

const run = (changes: Partial<AppJobRun> = {}): AppJobRun => ({
  owner, job: job(), image: job().image, environment: { MODE: 'up' },
  volumes: [{ kind: 'custom', pool: 'default', source: 'notes-data', container: '/srv', readOnly: false }],
  nic: { eth0: { type: 'nic', network: 'ye-app-1' } }, secrets: [], ...changes,
});

test('a job that exits 0: made with the job tag, run on the idle init as the image\'s user and directory, then deleted', async () => {
  const incus = fakeIncus();
  const result = await runAppJob(run(), incus.deps);
  assert.deepEqual(result, { exitCode: 0, output: 'migrated', seconds: 2 });
  assert.deepEqual(incus.events, [
    'create:app-notes-migrate',
    `patch:app-notes-migrate:/bin/sh -c '${IDLE_INIT}'`,
    'start:app-notes-migrate',
    'exec:app-notes-migrate',
    'delete:app-notes-migrate',
  ]);
  // The image's own entrypoint and command, as its user, in its directory, with the job's timeout.
  assert.deepEqual(incus.execs[0].argv, ['/entrypoint.sh', 'migrate']);
  assert.deepEqual(incus.execs[0].options, { timeout: 30_000, user: 1000, group: 1000, workingDir: '/app' });
  assert.equal(incus.instances.size, 0);
});

test('the manifest\'s command wins over the image\'s; an image with neither fails with a hint and is deleted', async () => {
  const incus = fakeIncus();
  await runAppJob(run({ command: ['/bin/migrate', '--yes'] }), incus.deps);
  assert.deepEqual(incus.execs[0].argv, ['/bin/migrate', '--yes']);

  const bare = fakeIncus({ imageConfig: {} });
  await assert.rejects(runAppJob(run(), bare.deps), /names no command: give the job a command/);
  assert.equal(bare.instances.size, 0);
  assert.deepEqual(bare.execs, []);
});

test('a job that exits 1 throws with its last lines of output; the container is deleted', async () => {
  const lines = Array.from({ length: 80 }, (_, i) => `line ${i}`).join('\n');
  const incus = fakeIncus({ exec: () => ({ exitCode: 1, stdout: lines, stderr: 'boom' }) });
  await assert.rejects(runAppJob(run(), incus.deps), (error: unknown) => {
    assert.ok(error instanceof AppJobError);
    assert.match(error.message, /The job migrate exited with status 1/);
    const output = error.output.split('\n');
    assert.equal(output.length, 50);
    assert.equal(output.at(-1), 'boom');
    assert.equal(output[0], 'line 31');
    return true;
  });
  assert.deepEqual(incus.events.at(-1), 'delete:app-notes-migrate');
  assert.equal(incus.instances.size, 0);
});

test('a job past its timeout throws, and is deleted', async () => {
  const incus = fakeIncus({ exec: () => new Error('Command timed out after 30000ms') });
  await assert.rejects(runAppJob(run(), incus.deps), /The job migrate did not finish within 30 s/);
  assert.equal(incus.instances.size, 0);
});

test('an image without /bin/sh cannot run as a job: the error says so and the container goes', async () => {
  const incus = fakeIncus({ noShell: true });
  await assert.rejects(runAppJob(run(), incus.deps), /needs \/bin\/sh to run as a job/);
  assert.equal(incus.instances.size, 0);
});

test('a leftover of this installation\'s own job goes first; any other instance of that name is refused and kept', async () => {
  const leftover = { 'user.youeye.app_id': 'notes', 'user.youeye.installation_id': 'inst-1', [JOB_TAG]: 'migrate' };
  const incus = fakeIncus({ existing: { 'app-notes-migrate': leftover } });
  await runAppJob(run(), incus.deps);
  assert.deepEqual(incus.events.slice(0, 2), ['delete:app-notes-migrate', 'create:app-notes-migrate']);

  for (const config of [
    { 'user.youeye.app_id': 'notes', 'user.youeye.installation_id': 'inst-1' },
    { 'user.youeye.app_id': 'notes-migrate', 'user.youeye.installation_id': 'other' },
    { ...leftover, 'user.youeye.installation_id': 'inst-0' },
  ]) {
    const foreign = fakeIncus({ existing: { 'app-notes-migrate': config } });
    await assert.rejects(runAppJob(run(), foreign.deps), /already exists and is not this app's job/);
    assert.deepEqual(foreign.events, []);
    assert.ok(foreign.instances.has('app-notes-migrate'));
  }
});

test('leftover jobs: only this installation\'s job-tagged instances are deleted', async () => {
  const tagged = (installationId: string, extra: Record<string, string> = {}) => ({
    'user.youeye.app_id': 'notes', 'user.youeye.installation_id': installationId, ...extra });
  const incus = fakeIncus({ existing: {
    'app-notes-migrate': tagged('inst-1', { [JOB_TAG]: 'migrate' }),
    'app-notes': tagged('inst-1'),
    'app-notes-seed': tagged('inst-0', { [JOB_TAG]: 'seed' }),
  } });
  assert.deepEqual(await deleteLeftoverJobs(owner, incus.deps), ['app-notes-migrate']);
  assert.deepEqual([...incus.instances.keys()].sort(), ['app-notes', 'app-notes-seed']);
});

test('which jobs run: install ones at install, update ones at an update and when an install\'s data came back', () => {
  const manifest = { jobs: [job({ name: 'seed', when: ['install'] }), job({ name: 'migrate', when: ['update'] }), job({ name: 'both' })] };
  assert.deepEqual(jobsFor(manifest, 'install').map((j) => j.name), ['seed', 'both']);
  assert.deepEqual(jobsFor(manifest, 'update').map((j) => j.name), ['migrate', 'both']);
  assert.deepEqual(installJobs(manifest, false).map((j) => j.name), ['seed', 'both']);
  // A restore or a keep-data reinstall: the data is past what an install job sets up.
  assert.deepEqual(installJobs(manifest, true).map((j) => j.name), ['migrate', 'both']);
  assert.deepEqual(jobsFor({}, 'update'), []);
});

test('a job mounts main\'s recorded volumes at its own paths; a path main has no volume at is refused', () => {
  const volume = { name: 'notes-data', pool: 'default', containerName: 'app-notes', containerPath: '/data' } as StorageVolumeMeta;
  assert.deepEqual(jobVolumes(job(), [volume]),
    [{ kind: 'custom', pool: 'default', source: 'notes-data', container: '/srv', readOnly: false }]);
  assert.deepEqual(jobVolumes(job(), [{ ...volume, sourcePath: 'app' }])[0].source, 'notes-data/app');
  assert.throws(() => jobVolumes(job({ data: [{ path: '/x', mainPath: '/other' }] }), [volume]), /mounts \/other, which main has no volume at/);
});

test('an update with jobs: the other containers start and are healthy, then the jobs, then main', async () => {
  const events: string[] = [];
  const input = (jobs: string[], failing?: string) => ({
    order: ['app-x-db', 'app-x-redis', 'app-x-main'], main: 'app-x-main', jobs,
    start: async (name: string) => { events.push(`start:${name}`); },
    waitHealthy: async (name: string) => { events.push(`healthy:${name}`); },
    runJob: async (name: string) => {
      events.push(`job:${name}`);
      if (name === failing) throw new AppJobError(`The job ${name} exited with status 1`, '');
    },
  });
  await startAroundJobs(input(['migrate', 'index']));
  assert.deepEqual(events, ['start:app-x-db', 'start:app-x-redis', 'healthy:app-x-db', 'healthy:app-x-redis',
    'job:migrate', 'job:index', 'start:app-x-main']);

  // A failing job stops the update there: main is never started, and the error reaches the transaction (rollback).
  events.length = 0;
  await assert.rejects(startAroundJobs(input(['migrate', 'index'], 'migrate')), /exited with status 1/);
  assert.deepEqual(events.at(-1), 'job:migrate');
  assert.ok(!events.includes('start:app-x-main'));

  // Without jobs: the start order as before, health waited for afterwards by the updater.
  events.length = 0;
  await startAroundJobs(input([]));
  assert.deepEqual(events, ['start:app-x-db', 'start:app-x-redis', 'start:app-x-main']);
});

test('lastLines keeps the tail', () => {
  assert.equal(lastLines('a\nb\nc\n\n', 2), 'b\nc');
});

test('install: the gateway\'s doorways are added before the first job, which may dial the database by them', async () => {
  const { readFile } = await import('node:fs/promises');
  const engine = await readFile(new URL('../src/lib/market/engine.ts', import.meta.url), 'utf8');
  const block = engine.indexOf('if (isPrimary && manifest.jobs?.length) {');
  assert.ok(block > 0, 'the install runs the jobs at main\'s turn');
  const doorways = engine.indexOf('if (appBridgeName) await addSystemProxyDevices(appId, await systemServices());', block);
  const jobs = engine.indexOf('step = await runInstallJobs(', block);
  const deploy = engine.indexOf('Deploying ${containerName}...', block);
  assert.ok(doorways > block && doorways < jobs, 'doorways before the jobs');
  assert.ok(jobs < deploy, 'jobs before main is deployed');
  // The same services as every container's doorways, the shared database among them.
  assert.match(engine, /const systemServices = \(\) => getSystemServices\(\{\s+needsSharedDb: \(manifest\.database\?\.mode \?\? 'none'\) === 'shared',/);
});

test('the record names the jobs\' images at install and update, so the image prune keeps them between runs', async () => {
  const { readFile } = await import('node:fs/promises');
  const read = (file: string) => readFile(new URL(`../src/lib/market/${file}`, import.meta.url), 'utf8');
  const engine = await read('engine.ts');
  assert.equal(engine.match(/jobImages: \[\.\.\.new Set\(manifest\.jobs\.map\(\(job\) => job\.image\)\)\]/g)?.length, 2,
    'the install record, before and after the containers');
  const updater = await read('updater.ts');
  assert.match(updater, /installMeta\.jobImages = \[\.\.\.new Set\(manifest\.jobs\.map\(\(job\) => job\.image\)\)\];\s+\} else \{\s+delete installMeta\.jobContainers;\s+delete installMeta\.jobImages;/);
  assert.match(await read('../incus/image-prune.ts'), /&& !jobImages\.has\(storedOCIReference\(image\.properties\) \?\? ''\)/);
});

test('install: the jobs\' containers go on the install\'s record with the app\'s before the first create', async () => {
  const { readFile } = await import('node:fs/promises');
  const engine = await readFile(new URL('../src/lib/market/engine.ts', import.meta.url), 'utf8');
  const recorded = engine.indexOf('recordInstallContainers(appId, [');
  assert.ok(recorded > 0, 'the install records its instances');
  // A Control Panel restart during a job's create leaves its cleanup that name to wait out (install-tracker.ts).
  assert.match(engine.slice(recorded, recorded + 400), /\.\.\.\(manifest\.jobs \?\? \[\]\)\.map\(\(job\) => `app-\$\{appId\}-\$\{job\.name\}`\)/);
  assert.equal(jobContainerName('app', 'job'), 'app-app-job', 'the same name the job is made under');
  assert.ok(recorded < engine.indexOf('for (const containerSpec of installStartOrder(manifest)) {', recorded), 'before the creates');
});

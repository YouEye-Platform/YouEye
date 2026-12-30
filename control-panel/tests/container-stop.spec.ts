import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fakeIncus, loadSnapshot, ociApp, ociImageMetadata } from './fixtures/update-provider-harness';
import { appStopScript } from '../src/lib/incus/snapshot';
import { normalStopSignal, stopFactsFromImageMetadata } from '../src/lib/incus/oci-image-volumes';

const SRC = join(import.meta.dirname, '../src');

test('a stop is clean, with a 60 s default and 120 s for a database, and does nothing to a stopped container', async () => {
  const incus = fakeIncus();
  incus.addInstance('app-a', 'Running');
  incus.addInstance('app-b', 'Stopped');
  const snapshot = loadSnapshot(incus);
  assert.equal(snapshot.stopTimeoutSec(), 60);
  assert.equal(snapshot.stopTimeoutSec('app'), 60);
  assert.equal(snapshot.stopTimeoutSec('database'), 120);
  await snapshot.stopContainer('app-a');
  await snapshot.stopContainer('app-b');
  incus.instances.get('app-a')!.status = 'Running';
  await snapshot.stopContainer('app-a', { timeoutSec: 120 });
  assert.deepEqual(incus.log, ['stop:app-a:60', 'stop:app-a:120']);
});

test('the DHCP clients of a running container\'s connection NICs end before its stop and its restart, not before a kill', async () => {
  const incus = fakeIncus();
  const devices = {
    eth0: { type: 'nic', network: 'yeapp1' },
    'net-jellyfin': { type: 'nic', network: 'yeapp2', name: 'eth-0123456789a' },
    root: { type: 'disk', path: '/', pool: 'default' },
  };
  incus.addInstance('app-seerr', 'Running', { devices });
  incus.addInstance('app-plain', 'Running');
  incus.addInstance('app-stopped', 'Stopped', { devices });
  const snapshot = loadSnapshot(incus);
  await snapshot.stopContainer('app-seerr');
  await snapshot.stopContainer('app-plain');
  await snapshot.stopContainer('app-stopped');
  assert.deepEqual(incus.log, ['dhcp-stop:app-seerr', 'stop:app-seerr:60', 'stop:app-plain:60'],
    'before the stop request; no exec without a connection NIC or in a stopped container');

  incus.log.length = 0;
  incus.instances.get('app-seerr')!.status = 'Running';
  await snapshot.forceStopContainer('app-seerr');
  incus.instances.get('app-seerr')!.status = 'Running';
  await snapshot.restartContainer('app-seerr');
  assert.deepEqual(incus.log, ['kill:app-seerr', 'dhcp-stop:app-seerr', 'stop:app-seerr:60', 'start:app-seerr'],
    'a kill is never held up by the client: nothing is ended first');
});

test('a clean stop that times out throws and never kills', async () => {
  const incus = fakeIncus();
  incus.addInstance('app-a', 'Running');
  incus.stuck.add('app-a');
  const snapshot = loadSnapshot(incus);
  await assert.rejects(snapshot.stopContainer('app-a', { timeoutSec: 5 }), (error: any) =>
    error instanceof snapshot.ContainerStopTimeoutError && error.container === 'app-a' && error.timeoutSec === 5);
  assert.deepEqual(incus.log, ['stop:app-a:5']);
  assert.equal(incus.instances.get('app-a')!.status, 'Running');
});

test('a clean restart that times out fails without a kill and leaves the container running', async () => {
  const incus = fakeIncus();
  incus.addInstance('app-a', 'Running');
  incus.stuck.add('app-a');
  const snapshot = loadSnapshot(incus);
  await assert.rejects(snapshot.restartContainer('app-a', { timeoutSec: 30, clean: true }), (error: any) =>
    error instanceof snapshot.ContainerStopTimeoutError && error.timeoutSec === 30);
  assert.ok(!incus.log.some((line: string) => line.startsWith('kill:') || line.startsWith('start:')), incus.log.join(' '));
  assert.equal(incus.instances.get('app-a')!.status, 'Running');
  // The same restart without `clean` forces the stop after the timeout.
  const forced = fakeIncus();
  forced.addInstance('app-a', 'Running');
  forced.stuck.add('app-a');
  await loadSnapshot(forced).restartContainer('app-a', { timeoutSec: 30 });
  assert.ok(forced.log.includes('kill:app-a'), forced.log.join(' '));
});

test('a stop that Incus refuses is not a timeout: the container keeps its whole time to stop', async () => {
  const incus = fakeIncus();
  incus.addInstance('app-a', 'Running');
  incus.refused.add('app-a');
  const snapshot = loadSnapshot(incus);
  // Still running when the time is up: only then is it a timeout.
  await assert.rejects(snapshot.stopContainer('app-a', { timeoutSec: 60 }), (error: any) =>
    error instanceof snapshot.ContainerStopTimeoutError && error.timeoutSec === 60);
  assert.equal(incus.clock.t, 60_000, 'the timeout is reported after the timeout, not after 0 s');
  // The refused stop never reached the container: it is asked again every 5 s, each time with the time that is left.
  assert.deepEqual(incus.log, [60, 55, 50, 45, 40, 35, 30, 25, 20, 15, 10, 5].map(left => `stop:app-a:${left}`));

  // It stops meanwhile (the other operation's stop went through): a clean stop, no error.
  const started = incus.clock.t;
  const states = incus.incusRequest;
  let reads = 0;
  const stopping = loadSnapshot({ ...incus, incusRequest: async (method: string, url: string, body?: unknown) => {
    if (method === 'GET' && url.endsWith('/state') && ++reads === 4) incus.instances.get('app-a')!.status = 'Stopped';
    return states(method, url, body);
  } });
  await stopping.stopContainer('app-a', { timeoutSec: 60 });
  assert.ok(incus.clock.t - started < 60_000);
});

test('a refused stop is asked again: the container gets its shutdown signal once Incus is free, and is not killed', async (t) => {
  const incus = fakeIncus();
  incus.addInstance('app-a', 'Running');
  incus.refused.add('app-a');
  t.mock.method(console, 'warn', () => assert.fail('nothing to warn about: it stopped cleanly'));
  // The other operation on the instance ends 12 s in.
  const request = incus.incusRequest;
  const snapshot = loadSnapshot({ ...incus, incusRequest: async (method: string, url: string, body?: unknown) => {
    if (incus.clock.t >= 12_000) incus.refused.delete('app-a');
    return request(method, url, body);
  } });
  await snapshot.stopContainerOrForce('app-a', { timeoutSec: 60 });
  assert.deepEqual(incus.log, ['stop:app-a:60', 'stop:app-a:55', 'stop:app-a:50', 'stop:app-a:45']);
  assert.equal(incus.instances.get('app-a')!.status, 'Stopped');
  assert.equal(incus.clock.t, 15_000);

  // A stop that Incus took is not asked twice: a container that ignores it is only waited for. Incus answers at once
  // and the container keeps running, so the wait polls it for the whole timeout.
  incus.addInstance('app-b', 'Running');
  incus.log.length = 0;
  const ignored = loadSnapshot({ ...incus, incusRequest: async (method: string, url: string, body?: any) => {
    if (method === 'PUT' && url.endsWith('/app-b/state')) {
      incus.log.push(`stop:app-b:${body.timeout}`);
      return { type: 'sync', status_code: 200 };
    }
    return request(method, url, body);
  } });
  const asked = incus.clock.t;
  await assert.rejects(ignored.stopContainer('app-b', { timeoutSec: 30 }), /did not stop within 30 s/);
  assert.equal(incus.clock.t - asked, 30_000, 'waited for its whole timeout');
  assert.deepEqual(incus.log, ['stop:app-b:30']);
});

test('a refused stop is forced only after the timeout, and a container that vanished rethrows the refusal', async (t) => {
  const incus = fakeIncus();
  incus.addInstance('app-a', 'Running');
  incus.refused.add('app-a');
  t.mock.method(console, 'warn', () => {});
  const snapshot = loadSnapshot(incus);
  await snapshot.stopContainerOrForce('app-a', { timeoutSec: 60 });
  assert.deepEqual(incus.log.filter(entry => !entry.startsWith('stop:')), ['kill:app-a']);
  assert.equal(incus.log.at(-1), 'kill:app-a', 'killed last, after every clean stop that was asked');
  assert.equal(incus.log.length, 13);
  assert.equal(incus.clock.t, 60_000, 'not killed at once');

  incus.addInstance('app-b', 'Running');
  incus.refused.add('app-b');
  const request = incus.incusRequest;
  const gone = loadSnapshot({ ...incus, incusRequest: async (method: string, url: string, body?: unknown) => {
    const response = await request(method, url, body);
    if (method === 'PUT') incus.instances.delete('app-b');
    return response;
  } });
  await assert.rejects(gone.stopContainerOrForce('app-b'), /could not be stopped: Instance is busy/);
  assert.deepEqual(incus.log.slice(13), ['stop:app-b:60'], 'never forced');
});

test("a stop that must succeed (the owner's stop) is clean first, then forced with a warning", async (t) => {
  const incus = fakeIncus();
  incus.addInstance('app-a', 'Running');
  incus.addInstance('app-b', 'Running');
  incus.stuck.add('app-b');
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (message: string) => { warnings.push(message); });
  const snapshot = loadSnapshot(incus);
  await snapshot.stopContainerOrForce('app-a');
  await snapshot.stopContainerOrForce('app-b', { timeoutSec: 120 });
  assert.deepEqual(incus.log, ['stop:app-a:60', 'stop:app-b:120', 'kill:app-b']);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /app-b did not stop cleanly within 120 s; forcing/);
});

test("the owner's stop and restart stop each container cleanly with its role's timeout before any forced stop", () => {
  const source = readFileSync(join(SRC, 'lib/apps/lifecycle.ts'), 'utf8');
  assert.doesNotMatch(source, /changeContainerState\(container\.name, 'stop'/);
  assert.match(source, /await stopContainerOrForce\(container\.name, \{ timeoutSec: stopTimeoutSec\(container\.role\) \}\)/);
  assert.equal(source.match(/await stopContainerCleanly\(container\)/g)?.length, 3, 'the app stopped, the app restarted, one of its containers restarted');
});

// ─── An OCI app's own stop (LXC's init gives it one second) ─────────────────────────────────────────────────────

const PG_IMAGE = 'a1'.repeat(32);
const APP_IMAGE = 'b2'.repeat(32);

test('an OCI database under LXC\'s init gets its image\'s stop signal and its whole time; it stops with its app', async () => {
  const incus = fakeIncus();
  incus.imageMetadata.set(PG_IMAGE, ociImageMetadata('SIGINT'));
  incus.addInstance('app-immich-postgres', 'Running', { config: ociApp(PG_IMAGE) });
  const snapshot = loadSnapshot(incus);
  await snapshot.stopContainer('app-immich-postgres', { timeoutSec: snapshot.stopTimeoutSec('database') });
  // No Incus stop: that one is LXC's init sending SIGTERM to every process and SIGKILL a second later.
  assert.deepEqual(incus.log, ['app-stop:app-immich-postgres:INT:120']);
  assert.equal(incus.instances.get('app-immich-postgres')!.status, 'Stopped');
});

test('an app that leaves other processes running, or does not exit in time, is then stopped by Incus as before', async () => {
  const incus = fakeIncus();
  incus.imageMetadata.set(APP_IMAGE, ociImageMetadata(undefined, ['tini', '--', 'start.sh']));
  incus.addInstance('app-immich-ml', 'Running', { config: ociApp(APP_IMAGE, 'tini -- /bin/bash -c start.sh') });
  incus.addInstance('app-slow', 'Running', { config: ociApp(APP_IMAGE, 'node server.js') });
  incus.appStops.set('app-immich-ml', 'orphans');
  incus.appStops.set('app-slow', 'hangs');
  const snapshot = loadSnapshot(incus);
  await snapshot.stopContainer('app-immich-ml');
  await snapshot.stopContainer('app-slow', { timeoutSec: 30 });
  // No STOPSIGNAL in the image: SIGTERM, as Docker.
  assert.deepEqual(incus.log, ['app-stop:app-immich-ml:TERM:60', 'stop:app-immich-ml:60', 'app-stop:app-slow:TERM:30', 'stop:app-slow:30']);
  assert.deepEqual(incus.warnings, ["[incus] app-slow's app did not exit within 30 s of SIGTERM; stopping the container"]);
});

test('a database that stops with its app waits for Incus to finish that stop: no Incus stop over it, and the restart starts it', async () => {
  const incus = fakeIncus();
  incus.imageMetadata.set(PG_IMAGE, ociImageMetadata('SIGINT'));
  incus.addInstance('app-immich-postgres', 'Running', { config: ociApp(PG_IMAGE) });
  // As seen live: Incus reads the container Stopped at once, then cannot read it ("Invalid PID -1") until it has
  // finished the stop, which its `instance-shutdown` event says (1.8 s after the app's exit).
  incus.appStops.set('app-immich-postgres', 'settles');
  const snapshot = loadSnapshot(incus);
  await snapshot.restartContainer('app-immich-postgres', { timeoutSec: 120 });
  assert.deepEqual(incus.log.filter(e => e.includes('postgres')),
    ['app-stop:app-immich-postgres:INT:120', 'start:app-immich-postgres']);
  assert.equal(incus.instances.get('app-immich-postgres')!.status, 'Running');
  assert.equal(incus.instances.get('app-immich-postgres')!.settling, undefined, 'started only once Incus had finished the stop');
  assert.deepEqual(incus.warnings, []);
  assert.equal(incus.events.subscribers.size, 0, 'the event stream is closed after the stop');

  // Without Incus's events: the container must read Stopped for 3 s.
  const quiet = fakeIncus();
  quiet.events.down = true;
  quiet.imageMetadata.set(PG_IMAGE, ociImageMetadata('SIGINT'));
  quiet.addInstance('app-immich-postgres', 'Running', { config: ociApp(PG_IMAGE) });
  quiet.appStops.set('app-immich-postgres', 'settles');
  await loadSnapshot(quiet).restartContainer('app-immich-postgres', { timeoutSec: 120 });
  assert.deepEqual(quiet.log.filter(e => e.includes('postgres')),
    ['app-stop:app-immich-postgres:INT:120', 'start:app-immich-postgres']);
  assert.equal(quiet.instances.get('app-immich-postgres')!.settling, undefined);
});

test('Incus\'s own stop alone: a system container, an image with its own init, an image with no shell', async () => {
  const incus = fakeIncus();
  incus.imageMetadata.set(APP_IMAGE, ociImageMetadata('SIGQUIT', ['/init']));
  incus.addInstance('youeye-ui', 'Running');
  incus.addInstance('app-s6', 'Running', { config: { ...ociApp(APP_IMAGE, '/init'), 'oci.entrypoint': '' } });
  incus.addInstance('app-distroless', 'Running', { config: ociApp(APP_IMAGE, '/app/server') });
  incus.appStops.set('app-distroless', 'no-shell');
  const snapshot = loadSnapshot(incus);
  await snapshot.stopContainer('youeye-ui');
  await snapshot.stopContainer('app-s6');
  await snapshot.stopContainer('app-distroless');
  assert.deepEqual(incus.log, ['stop:youeye-ui:60', 'stop:app-s6:60', 'stop:app-distroless:60']);
  assert.deepEqual(incus.warnings, []);
});

test('a container Incus restarts by itself (boot.autorestart) is stopped through Incus, never signalled', async () => {
  // Its app's own exit would only have Incus start it again within seconds (a platform system container: Caddy,
  // PostgreSQL, Pointer), so a stop, a restart and the stop before a rebuild or a rename are Incus's.
  const incus = fakeIncus();
  incus.imageMetadata.set(PG_IMAGE, ociImageMetadata('SIGINT'));
  incus.addInstance('youeye-postgres', 'Running', { config: { ...ociApp(PG_IMAGE), 'boot.autorestart': 'true' } });
  incus.addInstance('youeye-caddy', 'Running', { config: { ...ociApp(APP_IMAGE, 'caddy run'), 'boot.autorestart': 'TRUE' } });
  incus.addInstance('app-immich-postgres', 'Running', { config: { ...ociApp(PG_IMAGE), 'boot.autorestart': 'false' } });
  const snapshot = loadSnapshot(incus);
  assert.equal(await snapshot.appStopSignal('youeye-postgres'), null);
  await snapshot.stopContainer('youeye-postgres', { timeoutSec: snapshot.stopTimeoutSec('database') });
  await snapshot.restartContainer('youeye-caddy');
  await snapshot.stopContainer('app-immich-postgres', { timeoutSec: 120 });
  assert.deepEqual(incus.log, ['stop:youeye-postgres:120', 'stop:youeye-caddy:60', 'start:youeye-caddy',
    'app-stop:app-immich-postgres:INT:120'], 'a key set false is no key');
  assert.equal(incus.instances.get('youeye-postgres')!.status, 'Stopped');
});

test('an image whose metadata is gone stops with SIGTERM; the stop signal is read once per image', async () => {
  const incus = fakeIncus();
  incus.addInstance('app-pruned', 'Running', { config: ociApp('c3'.repeat(32), 'node server.js') });
  incus.addInstance('app-immich-server', 'Running', { config: ociApp(APP_IMAGE, 'tini -- start.sh') });
  incus.addInstance('app-immich-ml', 'Running', { config: ociApp(APP_IMAGE, 'tini -- start.sh') });
  incus.imageMetadata.set(APP_IMAGE, ociImageMetadata('SIGQUIT', ['tini']));
  const snapshot = loadSnapshot(incus);
  await snapshot.stopContainer('app-pruned');
  await snapshot.stopContainer('app-immich-server');
  await snapshot.stopContainer('app-immich-ml');
  assert.deepEqual(incus.log, ['app-stop:app-pruned:TERM:60', 'app-stop:app-immich-server:QUIT:60', 'app-stop:app-immich-ml:QUIT:60']);
  // A read that failed is tried again at the next stop; one that worked is kept.
  incus.instances.get('app-pruned')!.status = 'Running';
  await snapshot.stopContainer('app-pruned');
  assert.deepEqual(incus.metadataReads, ['c3'.repeat(32), APP_IMAGE, 'c3'.repeat(32)]);
});

test('an image\'s STOPSIGNAL as kill takes it, from umoci\'s config.json', () => {
  assert.deepEqual(stopFactsFromImageMetadata(ociImageMetadata('SIGINT')), { stopSignal: 'INT',
    entrypoint: '/usr/local/bin/docker-entrypoint.sh' });
  assert.equal(normalStopSignal('SIGQUIT'), 'QUIT');
  assert.equal(normalStopSignal('3'), 'QUIT');
  assert.equal(normalStopSignal('sigterm'), 'TERM');
  assert.equal(normalStopSignal('SIGRTMIN+3'), 'TERM', 'a signal we do not know ends nothing cleanly: TERM');
  assert.equal(normalStopSignal(undefined), 'TERM');
  assert.throws(() => appStopScript('TERM; reboot', 60), /Invalid stop signal/);
});

/**
 * The stop script in a real shell and a real process tree: a new PID namespace whose PID 1 stands for LXC's init.
 * Programs are copies of dash named for what they play (a `postgres` postmaster with a backend, an app), each trapping
 * the signals to record which one came. Needs `unshare` (root); skipped where there is none.
 */
const canUnshare = spawnSync('unshare', ['-pf', '--mount-proc', 'true']).status === 0 && existsSync('/bin/dash');
test('the stop script in a real process tree: CHECKPOINT and SIGINT for the postmaster, the image\'s signal for an app',
  { skip: canUnshare ? false : 'needs unshare -pf --mount-proc as root' }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'ye-app-stop-'));
    try {
      for (const name of ['postgres', 'app']) copyFileSync('/bin/dash', join(dir, name));
      writeFileSync(join(dir, 'psql'), `#!/bin/sh\necho "$@" > ${dir}/checkpoint\n`);
      chmodSync(join(dir, 'psql'), 0o755);
      const run = (child: string, signal: string, seconds: number) => {
        writeFileSync(join(dir, 'stop.sh'), appStopScript(signal, seconds));
        // PID 1 starts the app, then the stop script in a subshell (as Incus's exec), then kills what is left (as LXC's init).
        // A shell's background job starts with SIGINT ignored; LXC's init starts the app with it default.
        const init = `env --default-signal=INT ${child} & sleep 0.3; (POSTGRES_USER=immich PATH=${dir}:$PATH dash ${dir}/stop.sh; echo $? > ${dir}/exit); kill -KILL -1 2>/dev/null; true`;
        const result = spawnSync('unshare', ['-pf', '--mount-proc', 'dash', '-c', init], { timeout: 20_000, killSignal: 'SIGKILL' });
        assert.equal(result.status, 0, result.stderr.toString());
        const read = (name: string) => existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8').trim() : null;
        const outcome = { exit: read('exit'), signal: read('got'), checkpoint: read('checkpoint') };
        for (const name of ['exit', 'got', 'checkpoint']) rmSync(join(dir, name), { force: true });
        return outcome;
      };
      const trapping = (who: string, inner = '') => `${dir}/${who} -c 'trap "echo INT > ${dir}/got; exit 0" INT; `
        + `trap "echo TERM > ${dir}/got; exit 0" TERM; ${inner} sleep 30 & wait'`;
      // The postmaster (a postgres whose parent is none) with a backend: SIGINT whatever the image says, after a CHECKPOINT.
      assert.deepEqual(run(trapping('postgres', `${dir}/postgres -c "sleep 30" &`), 'TERM', 10),
        { exit: '0', signal: 'INT', checkpoint: '-X -U immich -d postgres -Atqc CHECKPOINT' });
      // An app: the image's signal to PID 1's child, no CHECKPOINT.
      assert.deepEqual(run(trapping('app'), 'TERM', 10), { exit: '0', signal: 'TERM', checkpoint: null });
      // An app that ignores it: still running when the time is up.
      assert.deepEqual(run(`${dir}/app -c 'trap "" TERM; while :; do sleep 1; done'`, 'TERM', 1),
        { exit: '2', signal: null, checkpoint: null });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

// Run: node --import tsx --test tests/pointer-oci-runtime.spec.ts
// YouEye AI in its own OCI container: its image from its release files, its configuration file, the identity record
// on the system bridge, and an update that keeps the old container until the new one is accepted.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { systemDnsmasq } from '../src/lib/incus/static-ips';
import {
  POINTER_CONTAINER, POINTER_PREVIOUS, pointerEnvironment, pointerEnvironmentFile, pointerImageAssets, pointerImageDigest,
  pointerManifest, recoverPointerRuntime, replacePointerRuntime, setPointerAutostart, stagePointerImage, writePointerFile,
  POINTER_SETTLE_POLL_MS, pointerSettleRetryDelay, settlePointerPass, stopPointerSettle,
  type PointerIncus,
} from '../src/lib/pointer/runtime';
import type { VerifiedProductRelease } from '../src/lib/releases/product-release';

const DIGEST = `sha256:${'d'.repeat(64)}`;
const IMAGE = { name: 'image.tar', sha256: 'a'.repeat(64), size_bytes: 1234 };
const JSON_ASSET = { name: 'image.json', sha256: 'b'.repeat(64), size_bytes: 200 };
const imageJSON = (over: Record<string, unknown> = {}) => Buffer.from(JSON.stringify({
  schema: 'youeye.app-image.v1', file: 'image.tar', digest: DIGEST, sha256: IMAGE.sha256, size: IMAGE.size_bytes, ...over,
}));

function release(assets = [IMAGE, JSON_ASSET]): VerifiedProductRelease {
  return {
    release: { product: 'pointer', version: '0.8.0-1', tag: 'v0.8.0-1' },
    build: { kind: 'native', assets },
    repository: 'https://example.test/Pointer',
    manifestSHA256: 'c'.repeat(64),
  } as unknown as VerifiedProductRelease;
}

test('the system bridge answers the identity name with Caddy and keeps it across subnets', () => {
  const first = systemDnsmasq('server=10.9.9.9', '10.1.2', 'ID.Example.Test');
  assert.match(first, /^host-record=youeye-api\.youeye,10\.1\.2\.19\nhost-record=youeye-caddy\.youeye,10\.1\.2\.13\n/);
  assert.match(first, /\nhost-record=id\.example\.test,10\.1\.2\.13\nserver=10\.9\.9\.9$/);
  assert.equal(systemDnsmasq(first, '10.1.2'), first, 'a write without a name keeps the record');
  const moved = systemDnsmasq(first, '10.7.8');
  assert.match(moved, /\nhost-record=id\.example\.test,10\.7\.8\.13\n/);
  assert.doesNotMatch(moved, /10\.1\.2\./);
  const renamed = systemDnsmasq(first, '10.1.2', 'identity.new.test');
  assert.match(renamed, /host-record=identity\.new\.test,10\.1\.2\.13/);
  assert.doesNotMatch(renamed, /id\.example\.test/);
  assert.doesNotMatch(systemDnsmasq(first, '10.1.2', null), /example/);
  for (const bad of ['', 'bad host', 'youeye-ui.youeye', '-x.test', 'a..b']) {
    assert.throws(() => systemDnsmasq('', '10.1.2', bad), /Invalid identity host/);
  }
});

test('a release without an image is refused, and image.json must describe its image.tar', () => {
  assert.throws(() => pointerImageAssets(release([IMAGE])), /has no container image/);
  assert.equal(pointerImageDigest(imageJSON(), IMAGE), DIGEST);
  assert.throws(() => pointerImageDigest(imageJSON({ sha256: 'f'.repeat(64) }), IMAGE), /another image\.tar/);
  assert.throws(() => pointerImageDigest(imageJSON({ size: 1 }), IMAGE), /another image\.tar/);
  assert.throws(() => pointerImageDigest(imageJSON({ digest: 'sha256:short' }), IMAGE), /does not name an image/);
  assert.throws(() => pointerImageDigest(Buffer.from('nope'), IMAGE), /not JSON/);
});

test('the image is staged by its digest from the release file, checked by the release', async () => {
  const calls: string[] = [];
  const staged = await stagePointerImage(release(), {
    downloadJSON: async (_selected, name) => { calls.push(`json ${name}`); return imageJSON(); },
    downloadTo: async (_selected, name, path, max) => { calls.push(`to ${name} ${path} ${max}`); return IMAGE.size_bytes; },
    stage: async (file, options) => {
      assert.equal(file.image, `youeye-pointer@${DIGEST}`);
      assert.equal(file.imageFile.sha256, IMAGE.sha256);
      assert.equal(file.imageFile.size, IMAGE.size_bytes);
      const written = await options!.deps!.download!('ignored', '/tmp/x/image.tar', IMAGE.size_bytes);
      assert.deepEqual(written, { bytes: IMAGE.size_bytes, sha256: IMAGE.sha256 });
      return { fingerprint: 'e'.repeat(64), reference: file.image, loaded: true };
    },
    receipt: () => ({ manifestBase64: 'receipt' }) as never,
  });
  assert.deepEqual(calls, ['json image.json', `to image.tar /tmp/x/image.tar ${IMAGE.size_bytes}`]);
  assert.equal(staged.fingerprint, 'e'.repeat(64));
  assert.equal(staged.reference, `youeye-pointer@${DIGEST}`);
  assert.equal(staged.imageSHA256, IMAGE.sha256);
  assert.equal(staged.releaseSHA256, 'c'.repeat(64));
});

test('the container mounts its folder read-only and its state writable, and starts only once configured', () => {
  const manifest = pointerManifest({ reference: `youeye-pointer@${DIGEST}`, fingerprint: 'e'.repeat(64) });
  assert.equal(manifest.containerName, 'youeye-pointer');
  assert.equal(manifest.imageFingerprint, 'e'.repeat(64));
  assert.equal(manifest.autostart, false);
  assert.deepEqual(manifest.environment, { NODE_EXTRA_CA_CERTS: '/etc/youeye-pointer/ca-bundle.crt' });
  assert.deepEqual(manifest.volumes, [
    { kind: 'bind', host: '/var/lib/youeye/pointer/runtime', container: '/var/lib/pointer' },
    { kind: 'bind', host: '/var/lib/youeye/pointer/etc', container: '/etc/youeye-pointer', readOnly: true },
  ]);
});

test('the configuration file holds what Bun reads back as it is, and the migration runs at start', () => {
  const values = pointerEnvironment({
    databaseUrl: 'postgresql://youeye:p%24w@youeye-postgres.youeye:5432/pointer', jwtSecret: 'a$b', encryptionSecret: 'c',
    issuer: 'https://id.example.test', jwksUrl: 'https://id.example.test/oauth/jwks', audience: 'aud', subject: 'sub',
    build: { version: '0.8.0', commit: 'abc', branch: 'bad value; rm' },
  });
  assert.equal(values.POINTER_MIGRATE_ON_START, 'pointer');
  assert.equal(values.POINTER_COMPONENT_VERSION, '0.8.0');
  assert.equal(values.POINTER_BUILD_BRANCH, undefined, 'a build field with other characters is left out');
  const text = pointerEnvironmentFile(values);
  assert.match(text, /^JWT_SECRET="a\\\$b"$/m);
  assert.match(text, /^MANAGED_SERVICE_PRINCIPAL_NAME="YouEye managed applications"$/m);
  assert.throws(() => pointerEnvironmentFile({ A: 'x"y' }), /can't hold/);
  assert.throws(() => pointerEnvironmentFile({ A: 'x\ny' }), /can't hold/);
  assert.throws(() => pointerEnvironmentFile({ 'a-b': 'x' }), /Invalid/);
});

test('a folder file is written whole with its mode, and an equal one is left alone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pointer-etc-'));
  try {
    const folder = join(root, 'etc');
    assert.equal(await writePointerFile('pointer.env', 'A="1"\n', 0o600, folder), true);
    assert.equal(await writePointerFile('pointer.env', 'A="1"\n', 0o600, folder), false);
    assert.equal(await readFile(join(folder, 'pointer.env'), 'utf8'), 'A="1"\n');
    assert.equal((await stat(join(folder, 'pointer.env'))).mode & 0o777, 0o600);
    assert.equal((await stat(folder)).mode & 0o777, 0o700);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

type Box = Map<string, { config: Record<string, string>; devices: Record<string, Record<string, string>>; state: string }>;

function fakeIncus(box: Box, log: string[]): PointerIncus {
  const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));
  return {
    read: async (name) => { const found = box.get(name); return found ? copy({ config: found.config, devices: found.devices }) : null; },
    put: async (name, instance) => { const found = box.get(name)!; found.config = copy(instance.config); found.devices = copy(instance.devices); log.push(`put ${name}`); },
    rename: async (from, to) => { box.set(to, box.get(from)!); box.delete(from); log.push(`rename ${from} ${to}`); },
    remove: async (name) => { box.delete(name); log.push(`remove ${name}`); },
    stop: async (name) => { box.get(name)!.state = 'Stopped'; log.push(`stop ${name}`); },
    start: async (name) => { box.get(name)!.state = 'Running'; log.push(`start ${name}`); },
    state: async (name) => box.get(name)?.state ?? 'Absent',
  };
}

function running(uuid: string) {
  return { config: { 'boot.autostart': 'true', 'volatile.uuid': uuid }, devices: { eth0: { type: 'nic', network: 'incusbr0', name: 'eth0', 'ipv4.address': '10.1.2.17' } }, state: 'Running' };
}

test('an update keeps the old container stopped and held until the new one is accepted, then removes it', async () => {
  const box: Box = new Map([[POINTER_CONTAINER, running('old')]]);
  const log: string[] = [];
  const incus = fakeIncus(box, log);
  await replacePointerRuntime(async () => {
    const previous = box.get(POINTER_PREVIOUS)!;
    assert.equal(previous.state, 'Stopped');
    assert.deepEqual(previous.devices.eth0, { type: 'none' }, 'the NIC is masked: its address and its DHCP lease are free for the new container');
    assert.equal(JSON.parse(previous.config['user.youeye.held-eth0'])['ipv4.address'], '10.1.2.17');
    assert.equal(previous.config['boot.autostart'], 'false');
    box.set(POINTER_CONTAINER, { ...running('new'), state: 'Stopped' });
  }, async () => { box.get(POINTER_CONTAINER)!.state = 'Running'; }, { incus });
  assert.deepEqual([...box.keys()], [POINTER_CONTAINER]);
  assert.equal(box.get(POINTER_CONTAINER)!.config['volatile.uuid'], 'new');
  assert.deepEqual(log, [`stop ${POINTER_CONTAINER}`, `put ${POINTER_CONTAINER}`, `rename ${POINTER_CONTAINER} ${POINTER_PREVIOUS}`, `remove ${POINTER_PREVIOUS}`]);
});

test('a failed update puts the old container back as it was and starts it', async () => {
  const box: Box = new Map([[POINTER_CONTAINER, running('old')]]);
  const incus = fakeIncus(box, []);
  await assert.rejects(replacePointerRuntime(async () => {
    box.set(POINTER_CONTAINER, { ...running('new'), state: 'Stopped' });
  }, async () => { throw new Error('YouEye AI service did not become ready'); }, { incus }), /did not become ready/);
  assert.deepEqual([...box.keys()], [POINTER_CONTAINER]);
  const back = box.get(POINTER_CONTAINER)!;
  assert.equal(back.config['volatile.uuid'], 'old');
  assert.equal(back.state, 'Running');
  assert.equal(back.config['boot.autostart'], 'true');
  assert.deepEqual(back.devices.eth0, { type: 'nic', network: 'incusbr0', name: 'eth0', 'ipv4.address': '10.1.2.17' });
  assert.ok(!Object.keys(back.config).some((key) => key.startsWith('user.youeye.held')));
});

test('a cut update held with the masked NIC gets its whole eth0 back', async () => {
  const eth0 = { type: 'nic', network: 'incusbr0', name: 'eth0', 'ipv4.address': '10.1.2.17', 'security.acls': 'ye-pointer' };
  const held = () => ({ state: 'Stopped', config: { 'volatile.uuid': 'old', 'boot.autostart': 'false', 'user.youeye.held-autostart': 'true', 'user.youeye.held-eth0': JSON.stringify(eth0) }, devices: { eth0: { type: 'none' } } });
  let box: Box = new Map([[POINTER_PREVIOUS, held()], [POINTER_CONTAINER, { ...running('new'), state: 'Stopped' }]]);
  assert.equal(await recoverPointerRuntime(async () => null, { incus: fakeIncus(box, []) }), 'restored-previous');
  assert.deepEqual(box.get(POINTER_CONTAINER)!.devices.eth0, eth0);
  assert.equal(box.get(POINTER_CONTAINER)!.state, 'Running');
  box = new Map([[POINTER_CONTAINER, held()]]);
  assert.equal(await recoverPointerRuntime(async () => null, { incus: fakeIncus(box, []) }), 'released-held');
  assert.deepEqual(box.get(POINTER_CONTAINER)!.devices.eth0, eth0);
  assert.ok(!Object.keys(box.get(POINTER_CONTAINER)!.config).some((key) => key.startsWith('user.youeye.held')));
});

test('an update refuses to start over an unsettled one, or with no container, saying so by its code', async () => {
  const box: Box = new Map([[POINTER_CONTAINER, running('new')], [POINTER_PREVIOUS, running('old')]]);
  await assert.rejects(replacePointerRuntime(async () => {}, async () => {}, { incus: fakeIncus(box, []) }),
    { message: /not settled/, code: 'pointer-update-refused' });
  await assert.rejects(replacePointerRuntime(async () => {}, async () => {}, { incus: fakeIncus(new Map(), []) }),
    { message: /no container to update/, code: 'pointer-update-refused' });
  assert.equal(box.get(POINTER_CONTAINER)!.state, 'Running', 'nothing was touched');
});

test('a failed update whose old container cannot be put back says so by its code; one put back throws the failure', async () => {
  const box: Box = new Map([[POINTER_CONTAINER, running('old')]]);
  const incus = fakeIncus(box, []);
  await assert.rejects(replacePointerRuntime(async () => { throw new Error('the image did not start'); }, async () => {}, { incus }),
    (error: Error & { code?: string }) => error.message === 'the image did not start' && error.code === undefined);
  assert.equal(box.get(POINTER_CONTAINER)!.config['volatile.uuid'], 'old');
  const stuck = fakeIncus(box, []);
  const rename = stuck.rename;
  stuck.rename = async (from, to) => { if (to === POINTER_CONTAINER) throw new Error('rename refused'); return rename(from, to); };
  await assert.rejects(replacePointerRuntime(async () => { throw new Error('not ready'); }, async () => {}, { incus: stuck }),
    { message: /^not ready; the previous YouEye AI could not be put back: rename refused$/, code: 'pointer-not-put-back' });
});

test('a cut update keeps the new container only when the installed record names it', async () => {
  const held = () => ({ ...running('old'), state: 'Stopped', config: { 'volatile.uuid': 'old', 'boot.autostart': 'false', 'user.youeye.held-autostart': 'true', 'user.youeye.held-ipv4': '10.1.2.17' }, devices: { eth0: { type: 'nic', network: 'incusbr0', name: 'eth0' } } });
  let box: Box = new Map([[POINTER_CONTAINER, running('new')], [POINTER_PREVIOUS, held()]]);
  assert.equal(await recoverPointerRuntime(async () => 'new', { incus: fakeIncus(box, []) }), 'kept-new');
  assert.deepEqual([...box.keys()], [POINTER_CONTAINER]);

  box = new Map([[POINTER_CONTAINER, running('new')], [POINTER_PREVIOUS, held()]]);
  assert.equal(await recoverPointerRuntime(async () => 'old', { incus: fakeIncus(box, []) }), 'restored-previous');
  assert.equal(box.get(POINTER_CONTAINER)!.config['volatile.uuid'], 'old');
  assert.equal(box.get(POINTER_CONTAINER)!.state, 'Running');
  assert.equal(box.get(POINTER_CONTAINER)!.devices.eth0['ipv4.address'], '10.1.2.17');

  box = new Map([[POINTER_PREVIOUS, held()]]);
  assert.equal(await recoverPointerRuntime(async () => null, { incus: fakeIncus(box, []) }), 'restored-previous');
  assert.equal(box.get(POINTER_CONTAINER)!.state, 'Running');

  box = new Map([[POINTER_CONTAINER, running('x')]]);
  assert.equal(await recoverPointerRuntime(async () => null, { incus: fakeIncus(box, []) }), 'none');
});

test('a container left held with no previous (cut before the rename, or in a putting back) gets back what was taken', async () => {
  const heldHere = () => ({ state: 'Stopped', config: { 'volatile.uuid': 'old', 'boot.autostart': 'false', 'user.youeye.held-autostart': 'true', 'user.youeye.held-ipv4': '10.1.2.17' }, devices: { eth0: { type: 'nic', network: 'incusbr0', name: 'eth0' } } });
  const box: Box = new Map([[POINTER_CONTAINER, heldHere()]]);
  const log: string[] = [];
  assert.equal(await recoverPointerRuntime(async () => null, { incus: fakeIncus(box, log) }), 'released-held');
  const back = box.get(POINTER_CONTAINER)!;
  assert.equal(back.devices.eth0['ipv4.address'], '10.1.2.17');
  assert.equal(back.config['boot.autostart'], 'true');
  assert.equal(back.state, 'Running', 'it ran before the update: it runs again');
  assert.ok(!Object.keys(back.config).some((key) => key.startsWith('user.youeye.held')));
  assert.deepEqual(log, [`put ${POINTER_CONTAINER}`, `start ${POINTER_CONTAINER}`]);
  // Settled: the next pass does nothing.
  assert.equal(await recoverPointerRuntime(async () => null, { incus: fakeIncus(box, log) }), 'none');
  // One that had no autostart (YouEye AI waiting for setup) gets its address back and stays stopped.
  const waiting = heldHere();
  waiting.config['user.youeye.held-autostart'] = '';
  const quiet: Box = new Map([[POINTER_CONTAINER, waiting]]);
  assert.equal(await recoverPointerRuntime(async () => null, { incus: fakeIncus(quiet, []) }), 'released-held');
  assert.equal(quiet.get(POINTER_CONTAINER)!.state, 'Stopped');
  assert.equal(quiet.get(POINTER_CONTAINER)!.config['boot.autostart'], undefined);
  assert.equal(quiet.get(POINTER_CONTAINER)!.devices.eth0['ipv4.address'], '10.1.2.17');
});

test('every new YouEye AI container gets the platform resource policy, an updated one too', () => {
  const runtime = readFileSync(join(import.meta.dirname, '../src/lib/pointer/runtime.ts'), 'utf8');
  const deploy = runtime.slice(runtime.indexOf('export async function deployPointerContainer'));
  assert.match(deploy.slice(0, deploy.indexOf('\n}\n')), /deployOCIContainer\([\s\S]*applyResourcePolicy\(POINTER_CONTAINER, 'critical'\)/);
  const updater = readFileSync(join(import.meta.dirname, '../src/lib/apps/lxd-updater.ts'), 'utf8');
  assert.match(updater, /await deployPointerContainer\(staged, false\)/);
});

test('the settle is retried with backoff until it succeeds, then looked at again later', async (t) => {
  stopPointerSettle();
  t.after(stopPointerSettle);
  t.mock.method(console, 'warn', () => {});
  let failures = 3;
  const settle = async () => { if (failures-- > 0) throw new Error('YouEye AI is being updated'); return 'kept-new' as const; };
  assert.equal(await settlePointerPass(settle), 30_000);
  assert.equal(await settlePointerPass(settle), 60_000);
  assert.equal(await settlePointerPass(settle), 120_000);
  assert.equal(await settlePointerPass(settle), POINTER_SETTLE_POLL_MS);
  assert.equal(await settlePointerPass(settle), POINTER_SETTLE_POLL_MS);
  assert.equal(pointerSettleRetryDelay(20), 30 * 60_000);
  // Started at the beginning of the platform's start, before the app-update journals it does not wait for.
  const instrumentation = readFileSync(join(import.meta.dirname, '../src/instrumentation.ts'), 'utf8');
  assert.ok(instrumentation.indexOf('startPointerSettle()') > 0);
  assert.ok(instrumentation.indexOf('startPointerSettle()') < instrumentation.indexOf('await reconcileAppUpdateOperations()'));
});

test('autostart is set and read back', async () => {
  const box: Box = new Map([[POINTER_CONTAINER, { ...running('x'), config: { 'boot.autostart': 'false' } }]]);
  await setPointerAutostart(true, { incus: fakeIncus(box, []) });
  assert.equal(box.get(POINTER_CONTAINER)!.config['boot.autostart'], 'true');
});

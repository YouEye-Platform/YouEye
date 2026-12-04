// Run: node --import tsx --test tests/names-fallback.spec.ts
// The box certificate for the YouEye Names name (names-fallback.json) with a
// fake Caddy: on keeps the stored certificate, off restores it, every loading
// path goes through the one helper, and Control Panel start applies the file.
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';

const testRoot = mkdtempSync(path.join(tmpdir(), 'youeye-names-fallback-'));
process.env.YOUEYE_NAMES_DATA_DIR = path.join(testRoot, 'state');
after(() => rmSync(testRoot, { recursive: true, force: true }));

let fallback: typeof import('../src/lib/youeye-names/fallback');
let state: typeof import('../src/lib/youeye-names/state');

before(async () => {
  fallback = await import('../src/lib/youeye-names/fallback');
  state = await import('../src/lib/youeye-names/state');
});

const FQDN = 'calm-river.ui.bingo';
const DOMAINS = [FQDN, `*.${FQDN}`];
const stored = { certPem: 'names-chain', keyPem: 'names-key', domains: DOMAINS };

async function activeName(fqdn = FQDN, status: 'healthy' | 'released' = 'healthy') {
  await state.writeNamesLifecycleState({
    schemaVersion: 1,
    service: { id: 'youeye-names-official', canonicalOrigin: 'https://names.test', apiVersion: 'v1', managedZone: 'ui.bingo' },
    name: fqdn.split('.')[0], fqdn, status, provisioning: null, termsVersion: '2026-08-20',
    certificateTransparencyAcceptedAt: '2026-09-01T00:00:00.000Z',
    certificate: { fingerprint: 'o'.repeat(64), provider: 'letsencrypt', issuedAt: '2026-09-01T00:00:00.000Z', expiresAt: '2026-12-01T00:00:00.000Z' },
    lastBrokerContactAt: null, lastHeartbeatAt: null, nextCheckAt: null, lastError: null,
  });
}

function fakeCaddy() {
  const calls: string[] = [];
  let serves: string | 'box-ca' = 'names-key';
  const io: import('../src/lib/youeye-names/fallback').FallbackCaddy = {
    loadExternalCert: async (_cert, key) => { calls.push(`load:${key}`); serves = key; },
    removeExternalCert: async () => { calls.push('remove'); serves = 'box-ca'; },
    servesExternalCert: async () => serves !== 'box-ca',
  };
  return { io, calls, serves: () => serves, set: (value: string) => { serves = value; } };
}

beforeEach(() => {
  rmSync(path.join(testRoot, 'state'), { recursive: true, force: true });
});

test('on keeps the stored certificate; off loads it again', async () => {
  await activeName();
  const caddy = fakeCaddy();
  const on = await fallback.setNamesFallback(true, 'owner', async () => stored, caddy.io, () => new Date('2026-11-30T10:00:00.000Z'));
  assert.equal(on.on, true);
  assert.equal(on.reason, 'owner');
  assert.equal(on.since, '2026-11-30T10:00:00.000Z');
  assert.equal(caddy.serves(), 'box-ca');
  assert.deepEqual(caddy.calls, ['remove'], 'only Caddy changes: nothing deletes the stored certificate');
  const file = statSync(fallback.NAMES_FALLBACK_FILE_PATH);
  assert.equal(file.mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(fallback.NAMES_FALLBACK_FILE_PATH, 'utf8')).fqdn, FQDN);

  // On twice is one switch.
  await fallback.setNamesFallback(true, 'owner', async () => stored, caddy.io);
  assert.deepEqual(caddy.calls, ['remove']);

  const off = await fallback.setNamesFallback(false, 'owner', async () => stored, caddy.io);
  assert.equal(off.on, false);
  assert.equal(off.since, null);
  assert.equal(caddy.serves(), 'names-key');
});

test('an owner choice over an automatic switch stays the owner’s', async () => {
  await activeName();
  const caddy = fakeCaddy();
  await fallback.setNamesFallback(true, 'expiring', async () => stored, caddy.io);
  const owner = await fallback.setNamesFallback(true, 'owner', async () => stored, caddy.io);
  assert.equal(owner.reason, 'owner');
  const again = await fallback.setNamesFallback(true, 'expiring', async () => stored, caddy.io);
  assert.equal(again.reason, 'owner');
});

test('without an active Names name, or without its stored certificate, the switch is refused', async () => {
  const caddy = fakeCaddy();
  await assert.rejects(fallback.setNamesFallback(true, 'owner', async () => stored, caddy.io), { code: 'names_not_active' });
  await activeName(FQDN, 'released');
  await assert.rejects(fallback.setNamesFallback(true, 'owner', async () => stored, caddy.io), { code: 'names_not_active' });
  await activeName();
  await fallback.setNamesFallback(true, 'owner', async () => stored, caddy.io);
  await assert.rejects(
    fallback.setNamesFallback(false, 'owner', async () => ({ ...stored, domains: ['other.example.test'] }), caddy.io),
    { code: 'names_certificate_missing' },
  );
  assert.equal(caddy.serves(), 'box-ca', 'still on');
  assert.equal((await fallback.namesFallbackFor())?.state.on, true);
});

test('the loading helper holds the Names certificate while the box certificate is in use', async () => {
  await activeName();
  const caddy = fakeCaddy();
  assert.equal(await fallback.loadCertificateIntoCaddy('c', 'k1', DOMAINS, caddy.io), true);
  assert.equal(caddy.serves(), 'k1');
  await fallback.setNamesFallback(true, 'owner', async () => stored, caddy.io);
  assert.equal(await fallback.loadCertificateIntoCaddy('c', 'k2', DOMAINS, caddy.io), false);
  assert.equal(caddy.serves(), 'box-ca');
  // Another name's certificate (a new domain) is loaded as before.
  assert.equal(await fallback.loadCertificateIntoCaddy('c', 'k3', ['box.example.test', '*.box.example.test'], caddy.io), true);
  assert.equal(caddy.serves(), 'k3');
});

test('a choice made for another name, or with the name released, holds nothing', async () => {
  await activeName();
  const caddy = fakeCaddy();
  await fallback.setNamesFallback(true, 'owner', async () => stored, caddy.io);
  await activeName('quiet-forest.ui.bingo');
  assert.equal(await fallback.loadCertificateIntoCaddy('c', 'k', ['quiet-forest.ui.bingo', '*.quiet-forest.ui.bingo'], caddy.io), true);
  assert.equal((await fallback.namesFallbackFor())?.state.on, false);
  await activeName(FQDN, 'released');
  assert.equal(await fallback.namesFallbackHolds(DOMAINS), false);
});

test('a damaged or unsafe file is ignored (the Names certificate is served as before)', async () => {
  await activeName();
  const caddy = fakeCaddy();
  await fallback.setNamesFallback(true, 'owner', async () => stored, caddy.io);
  chmodSync(fallback.NAMES_FALLBACK_FILE_PATH, 0o644);
  assert.equal(await fallback.namesFallbackHolds(DOMAINS), false);
  chmodSync(fallback.NAMES_FALLBACK_FILE_PATH, 0o600);
  writeFileSync(fallback.NAMES_FALLBACK_FILE_PATH, '{"schemaVersion":1,"on":"yes"}');
  assert.equal(await fallback.namesFallbackHolds(DOMAINS), false);
  await assert.rejects(fallback.readNamesFallbackFile(), /fallback_state_invalid/);
});

test('Control Panel start applies the file to Caddy', async () => {
  await activeName();
  const caddy = fakeCaddy();
  assert.equal(await fallback.applyNamesFallback(caddy.io), false, 'no file: nothing to do');
  await fallback.setNamesFallback(true, 'owner', async () => stored, caddy.io);
  // A restart between the file and Caddy (or an older Control Panel's renewal) left the Names certificate loaded.
  caddy.set('names-key');
  assert.equal(await fallback.applyNamesFallback(caddy.io), true);
  assert.equal(caddy.serves(), 'box-ca');
  assert.equal(await fallback.applyNamesFallback(caddy.io), false, 'already applied: Caddy is not touched');
  assert.deepEqual(caddy.calls.filter((call) => call === 'remove').length, 2);
});

// Every path that puts the stored Names certificate back into Caddy goes through the helper.
test('each Names loading path uses the helper', () => {
  const root = path.join(import.meta.dirname, '..', 'src');
  const read = (file: string) => readFileSync(path.join(root, file), 'utf8');
  const paths: Record<string, RegExp[]> = {
    'lib/youeye-names/provision.ts': [/loadIntoCaddy: async \(certPem, keyPem, domains\) => \{ await loadCertificateIntoCaddy\(/, /loadCertificateIntoCaddy\(staged\.tls\.certPem/],
    'lib/reconfigure/index.ts': [/loadCertificateIntoCaddy\(stored\.certPem/, /loadCertificateIntoCaddy\(bundle\.tls\.certPem, bundle\.tls\.keyPem, domains\);\n\s+await tlsStorage\.storeCert\(\{\n\s+mode: 'manual'/, /loadCertificateIntoCaddy\(validated\.certificateChain/],
    'app/api/setup/run/route.ts': [/loadCertificateIntoCaddy\(storedCert\.certPem/],
    'lib/backup/full-restore.ts': [/loadCertificateIntoCaddy\(storedCert\.certPem/],
  };
  for (const [file, patterns] of Object.entries(paths)) {
    const source = read(file);
    for (const pattern of patterns) assert.match(source, pattern, `${file} loads the Names certificate through the helper`);
    assert.doesNotMatch(source, /caddy\.loadExternalCert\((stored|storedCert)\./, `${file} has no direct load of a stored certificate`);
  }
  assert.doesNotMatch(read('lib/youeye-names/provision.ts'), /caddy\.loadExternalCert/);
  // Maintenance loads directly only a renewal it decided to serve (and the previous certificate after a failed store).
  assert.doesNotMatch(read('lib/youeye-names/maintenance.ts'), /(?<![.\w])caddy\.loadExternalCert\(/);
  // A copied box drops the source's choice with the rest of its Names authority.
  assert.match(read('lib/copy/platform.ts'), /NAMES_LIFECYCLE_FILE_PATH,NAMES_FALLBACK_FILE_PATH,NAMES_IMPORT_FILE_PATH/);
});

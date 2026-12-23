// Run: node --import tsx --test tests/names-kept-certificate.spec.ts
// A YouEye Name got after setup keeps its certificate apart from the box's own until the Move: one file beside the
// box's TLS files, its key encrypted like the box's own key, read back whole, and dropped at the Move or a release.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

const root = mkdtempSync(path.join(tmpdir(), 'youeye-names-kept-'));
process.env.YOUEYE_TLS_SECRET_DIR = path.join(root, 'tls');
process.env.YOUEYE_DEPLOY_SECRET_FILE = path.join(root, 'deploy-secret');
writeFileSync(process.env.YOUEYE_DEPLOY_SECRET_FILE, 'a deploy secret for this test only');
after(() => rmSync(root, { recursive: true, force: true }));

let storage: typeof import('../src/lib/acme/storage');
before(async () => { storage = await import('../src/lib/acme/storage'); });

const KEY = '-----BEGIN PRIVATE KEY-----\nkept-key-material\n-----END PRIVATE KEY-----';
const CHAIN = '-----BEGIN CERTIFICATE-----\nkept-chain\n-----END CERTIFICATE-----';
const cert = {
  mode: 'manual' as const, certPem: CHAIN, keyPem: KEY, issuer: 'YouEye Names',
  domains: ['calm-river.ui.bingo', '*.calm-river.ui.bingo'], expiresAt: '2027-03-01T00:00:00.000Z', issuedAt: '2026-12-01T00:00:00.000Z',
};

test('a kept certificate reads back whole, its key never in the clear, and goes when dropped', async () => {
  assert.equal(await storage.tlsStorage.getKeptNamesCert(), null);
  await storage.tlsStorage.keepNamesCert(cert);
  const file = path.join(root, 'tls', 'names-kept.json');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /kept-key-material/);
  assert.deepEqual(await storage.tlsStorage.getKeptNamesCert(), cert);
  // A renewal replaces it in place.
  await storage.tlsStorage.keepNamesCert({ ...cert, expiresAt: '2027-06-01T00:00:00.000Z' });
  assert.equal((await storage.tlsStorage.getKeptNamesCert())?.expiresAt, '2027-06-01T00:00:00.000Z');
  await storage.tlsStorage.dropKeptNamesCert();
  assert.equal(await storage.tlsStorage.getKeptNamesCert(), null);
  await storage.tlsStorage.dropKeptNamesCert();
});

test('a kept certificate that is not PEM is refused before anything is written', async () => {
  await assert.rejects(storage.tlsStorage.keepNamesCert({ ...cert, keyPem: 'not a key' }), /not PEM/);
  await assert.rejects(storage.tlsStorage.keepNamesCert({ ...cert, certPem: 'not a certificate' }), /not PEM/);
  assert.equal(await storage.tlsStorage.getKeptNamesCert(), null);
});

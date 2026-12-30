// Which certificate the box shows an AI agent (lib/agents/box-certificate.ts), so Settings asks for the trust step
// only where the agent's computer needs it; and youeye-api's route wants a domain, never a YouEye Name.
// Run: node --import tsx --test tests/box-certificate.spec.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import type { StoredCert } from '../src/lib/acme/storage';
import { boxCertificate, type BoxCertificateReads } from '../src/lib/agents/box-certificate';

const dir = mkdtempSync(path.join(tmpdir(), 'youeye-box-certificate-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const SITE = { host: 'home.example', issuer: 'https://id.home.example' };
const cert = (extra: Partial<StoredCert> = {}): StoredCert => ({
  mode: 'manual', certPem: 'chain', keyPem: 'key', issuer: 'Someone', domains: ['home.example', '*.home.example'],
  notBefore: '2026-01-01T00:00:00.000Z', notAfter: '2027-01-01T00:00:00.000Z', ...extra,
} as StoredCert);
const shown = (stored: StoredCert | null, extra: Partial<BoxCertificateReads> = {}, site = SITE) => boxCertificate(site, {
  stored: async () => stored, fallback: async () => false, root: async () => null, address: () => '192.0.2.10', ...extra,
});
const own = { kind: 'own', sha256: null, address: '192.0.2.10' };

test('a YouEye Name or Let\'s Encrypt: every computer trusts it', async () => {
  assert.deepEqual(await shown(cert({ issuer: 'YouEye Names' })), { kind: 'public' });
  assert.deepEqual(await shown(cert({ mode: 'acme', issuer: "Let's Encrypt" })), { kind: 'public' });
});

test('no stored certificate: the box\'s own, with its fingerprint and address', async () => {
  assert.deepEqual(await shown(null), own);
  const file = path.join(dir, 'root.crt');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '2', '-subj', '/CN=Box CA',
    '-keyout', path.join(dir, 'root.key'), '-out', file], { stdio: 'ignore' });
  const pem = readFileSync(file, 'utf8');
  const printed = execFileSync('openssl', ['x509', '-in', file, '-noout', '-fingerprint', '-sha256'], { encoding: 'utf8' }).trim().split('=')[1];
  assert.deepEqual(await shown(null, { root: async () => pem }), { ...own, sha256: printed }, 'as openssl prints it');
  assert.deepEqual(await shown(null, { root: async () => 'not a certificate' }), own);
  assert.deepEqual(await shown(null, { root: async () => { throw new Error('Caddy is away'); }, address: () => null }), { ...own, address: null });
});

test('a YouEye Name whose certificate could not be renewed shows the box\'s own', async () => {
  const asked: string[][] = [];
  assert.deepEqual(await shown(cert({ issuer: 'YouEye Names' }), { fallback: async domains => { asked.push([...domains]); return true; } }), own);
  assert.deepEqual(asked, [['home.example', '*.home.example']]);
});

test('an uploaded certificate, and one that can\'t be read: only the admin knows who trusts it', async () => {
  assert.deepEqual(await shown(cert()), { kind: 'uploaded' });
  assert.deepEqual(await shown(cert({ domains: ['HOME.example.', 'id.home.example'] })), { kind: 'uploaded' });
  assert.deepEqual(await shown(null, { stored: async () => { throw new Error('unreadable'); } }), { kind: 'uploaded' });
});

test('a certificate that leaves out the domain or YouEye ID\'s address: Caddy shows the box\'s own there', async () => {
  assert.deepEqual(await shown(cert({ domains: ['home.example'] })), own, 'the agent signs in at id.home.example');
  assert.deepEqual(await shown(cert({ domains: ['*.home.example'] })), own, 'a wildcard does not cover the domain itself');
  assert.deepEqual(await shown(cert({ domains: ['home.example', '*.example'] })), own, 'nor a name two levels down');
  assert.deepEqual(await shown(cert(), {}, { ...SITE, issuer: 'https://login.other.example' }), own, 'YouEye ID outside the domain');
});

test('/mcp has youeye-api\'s address on every domain, a YouEye Name or not; none before the box has a domain', async () => {
  const { agentApiDial } = await import('../src/lib/caddy/client');
  const asked: string[] = [];
  const at = (address: string | null) => async (container: string) => { asked.push(container); return address; };
  for (const domain of ['home.example', 'calm-river.names.example', 'box.home.arpa']) {
    assert.equal(await agentApiDial(domain, at('10.45.18.19')), '10.45.18.19:3005', domain);
  }
  assert.deepEqual([...new Set(asked)], ['youeye-api']);
  assert.equal(await agentApiDial('home.example', at(null)), null);
  assert.equal(await agentApiDial('home.example', at('not-an-address')), null);
  assert.equal(await agentApiDial('  ', at('10.45.18.19')), null);
});

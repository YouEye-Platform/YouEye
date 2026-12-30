import { tlsStorage, type StoredCert } from '@/lib/acme/storage';
import { certificateFingerprint, readCaddyRootCertificate } from '@/lib/caddy/root-ca';
import { boxAddress } from '@/lib/market/app-ports';
import { isYouEyeNamesCertForDomain } from '@/lib/youeye-names/box-name';
import { namesFallbackHolds } from '@/lib/youeye-names/fallback';

/**
 * Who must trust what before an agent can connect to the box:
 * - `public`: a YouEye Name or Let's Encrypt: every computer trusts it already;
 * - `own`: the box signs its own certificate: the agent's computer has to trust the box's root first, `sha256` its
 *   fingerprint (null when the root can't be read now), and to find the box's names, which only its own DNS server at
 *   `address` is sure to answer (null while the address is not known);
 * - `uploaded`: the owner's own certificate: only they know who trusts it. Also when the certificate can't be read.
 */
export type BoxCertificate = { kind: 'public' | 'uploaded' } | { kind: 'own'; sha256: string | null; address: string | null };

/** Whether a certificate for `names` covers `host`, by name or by a wildcard one level up. */
function covers(names: readonly string[], host: string): boolean {
  const wanted = host.toLowerCase();
  return names.some(name => {
    const entry = name.trim().toLowerCase().replace(/\.+$/, '');
    return entry === wanted || (entry.startsWith('*.') && wanted.slice(wanted.indexOf('.') + 1) === entry.slice(2));
  });
}

export interface BoxCertificateReads {
  stored: () => Promise<StoredCert | null>;
  /** Whether the box shows its own certificate for a YouEye Name for now (its Names one could not be renewed). */
  fallback: (domains: readonly string[]) => Promise<boolean>;
  root: () => Promise<string | null>;
  address: () => string | null;
}

/**
 * The certificate the box shows agents: at its domain (`host`), where they call, and at YouEye ID's address (`issuer`),
 * where they sign in. A name the stored certificate does not cover gets the box's own from Caddy, so both have to be
 * covered.
 */
export async function boxCertificate(site: { host: string; issuer: string }, overrides: Partial<BoxCertificateReads> = {}): Promise<BoxCertificate> {
  const hosts = [site.host, new URL(site.issuer).hostname];
  const reads: BoxCertificateReads = {
    stored: () => tlsStorage.getCert(), fallback: namesFallbackHolds, root: readCaddyRootCertificate, address: () => boxAddress(), ...overrides,
  };
  let stored: StoredCert | null;
  try {
    stored = await reads.stored();
    if (stored && (!hosts.every(host => covers(stored!.domains, host)) || await reads.fallback(stored.domains))) stored = null;
  } catch {
    return { kind: 'uploaded' };
  }
  if (stored) return { kind: stored.mode === 'acme' || isYouEyeNamesCertForDomain(stored, site.host) ? 'public' : 'uploaded' };
  const root = await reads.root().catch(() => null);
  let sha256: string | null = null;
  try { sha256 = root && certificateFingerprint(root); } catch { /* not a certificate: no fingerprint to compare */ }
  return { kind: 'own', sha256, address: reads.address() };
}

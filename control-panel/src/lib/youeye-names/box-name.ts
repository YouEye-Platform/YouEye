import type { StoredCert } from '@/lib/acme/storage';

function normalizeDomain(value: string): string {
  return value.trim().toLowerCase().replace(/\.+$/, '');
}

/** Whether `cert` is the box's YouEye Names certificate for `domain`. */
export function isYouEyeNamesCertForDomain(cert: StoredCert | null, domain: string): boolean {
  if (!cert) return false;
  if (cert.mode !== 'manual') return false;
  if (cert.issuer.trim().toLowerCase() !== 'youeye names') return false;
  const normalized = normalizeDomain(domain);
  return cert.domains.some((entry) => normalizeDomain(entry) === normalized);
}

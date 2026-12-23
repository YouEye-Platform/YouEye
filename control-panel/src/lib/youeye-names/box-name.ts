import { tlsStorage } from '@/lib/acme/storage';
import { readNamesLifecycleState } from './state';

function normalizeDomain(value: string): string {
  return value.trim().toLowerCase().replace(/\.+$/, '');
}

/** Whether `cert` is the box's YouEye Names certificate for `domain`. */
export function isYouEyeNamesCertForDomain(cert: Awaited<ReturnType<typeof tlsStorage.getCert>>, domain: string): boolean {
  if (!cert) return false;
  if (cert.mode !== 'manual') return false;
  if (cert.issuer.trim().toLowerCase() !== 'youeye names') return false;
  const normalized = normalizeDomain(domain);
  return cert.domains.some((entry) => normalizeDomain(entry) === normalized);
}

/**
 * Whether the box answers at `domain` with a YouEye Name: a lease this box holds (not released) for that name, and
 * its YouEye Names certificate installed. Only such a box serves AI agents at https://<domain>/mcp: their sign-in
 * needs a certificate every computer on the home network already trusts.
 */
export async function boxHasYouEyeName(domain: string, read: {
  lifecycle?: typeof readNamesLifecycleState; cert?: () => ReturnType<typeof tlsStorage.getCert>;
} = {}): Promise<boolean> {
  const normalized = normalizeDomain(domain);
  if (!normalized) return false;
  const lifecycle = await (read.lifecycle ?? readNamesLifecycleState)().catch(() => null);
  if (!lifecycle || lifecycle.status === 'released' || normalizeDomain(lifecycle.fqdn) !== normalized) return false;
  const cert = await (read.cert ?? (() => tlsStorage.getCert()))().catch(() => null);
  return isYouEyeNamesCertForDomain(cert, normalized);
}

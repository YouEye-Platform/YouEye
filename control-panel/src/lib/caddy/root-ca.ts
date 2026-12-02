import { X509Certificate } from 'node:crypto';
import { execShell } from '@/lib/incus/server';

/** How long a read root certificate is reused: the setup pages ask for it on every load. */
export const ROOT_CERTIFICATE_TTL_MS = 60_000;

interface RootCertificateCache { at: number; read: Promise<string | null> }
const cacheKey = Symbol.for('youeye.caddy.rootCertificate');
const holder = globalThis as typeof globalThis & { [cacheKey]?: RootCertificateCache };

/**
 * Caddy's internal root CA (PEM), the certificate the setup surface offers for download; null when absent. One Incus
 * exec per minute at most, shared by concurrent callers; an absent or failed read is not kept.
 */
export async function readCaddyRootCertificate(now = Date.now()): Promise<string | null> {
  const cached = holder[cacheKey];
  if (cached && now - cached.at < ROOT_CERTIFICATE_TTL_MS) return cached.read;
  const entry: RootCertificateCache = { at: now, read: readFromCaddy() };
  holder[cacheKey] = entry;
  const forget = () => { if (holder[cacheKey] === entry) delete holder[cacheKey]; };
  entry.read.then((pem) => { if (!pem) forget(); }, forget);
  return entry.read;
}

async function readFromCaddy(): Promise<string | null> {
  const result = await execShell('youeye-caddy', 'cat /data/caddy/pki/authorities/local/root.crt', { timeout: 10000 });
  if (result.exitCode !== 0 || !result.stdout.trim()) return null;
  return result.stdout;
}

/** SHA-256 of the certificate's DER, as colon-separated uppercase hex (`AA:BB:…`), the format the console shows. */
export function certificateFingerprint(pem: string): string {
  return new X509Certificate(pem).fingerprint256.toUpperCase();
}

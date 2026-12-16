import { X509Certificate } from 'node:crypto';
import { incusDownloadFile, instanceLastStart } from '@/lib/incus/server';

const CADDY = 'youeye-caddy';
const ROOT_PATH = '/data/caddy/pki/authorities/local/root.crt';

interface RootCertificateCache { started: string; read: Promise<string | null> }
const cacheKey = Symbol.for('youeye.caddy.rootCertificate');
const holder = globalThis as typeof globalThis & { [cacheKey]?: RootCertificateCache };

/**
 * Caddy's internal root CA (PEM): the certificate the setup surface offers for download and app proxy connections
 * trust; null when absent. Read once per start of Caddy (its `last_used_at`; Caddy makes its root once and keeps it),
 * shared by concurrent callers; an absent or failed read is not kept. When Incus can't say when Caddy started, the
 * certificate is read without keeping it.
 */
export async function readCaddyRootCertificate(): Promise<string | null> {
  const started = await instanceLastStart(CADDY).catch(() => null);
  const cached = holder[cacheKey];
  if (started && cached?.started === started) return cached.read;
  const read = readFromCaddy();
  if (!started) return read;
  const entry: RootCertificateCache = { started, read };
  holder[cacheKey] = entry;
  const forget = () => { if (holder[cacheKey] === entry) delete holder[cacheKey]; };
  read.then((pem) => { if (!pem) forget(); }, forget);
  return read;
}

async function readFromCaddy(): Promise<string | null> {
  try {
    const pem = (await incusDownloadFile(CADDY, ROOT_PATH)).toString('utf8');
    return pem.includes('BEGIN CERTIFICATE') ? pem : null;
  } catch {
    return null;
  }
}

/** SHA-256 of the certificate's DER, as colon-separated uppercase hex (`AA:BB:…`), the format the console shows. */
export function certificateFingerprint(pem: string): string {
  return new X509Certificate(pem).fingerprint256.toUpperCase();
}

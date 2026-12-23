/**
 * The box certificate for the YouEye Names name.
 *
 * When the Names certificate cannot be renewed (the Names service is down for
 * long) or the owner asks for it, Caddy serves the name and its wildcard with a
 * certificate from the box's own CA instead. The stored Names certificate and
 * key stay where they are (unlike `DELETE /api/tls/status` and reconfigure's
 * `selfsigned` target, which delete them), so turning the fallback off loads
 * them again.
 *
 * The choice lives in `names-fallback.json` next to `lifecycle.json`, with its
 * own small schema; `lifecycle.json` is untouched. An older Control Panel
 * ignores the file: Caddy keeps the box certificate until that Control Panel's
 * next renewal loads the Names certificate again.
 *
 * Every path that loads the stored Names certificate into Caddy goes through
 * `loadCertificateIntoCaddy`, so none of them silently undoes the fallback.
 */
import crypto from 'node:crypto';
import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import * as caddy from '@/lib/caddy/client';
import { IDENTITY_DATA_DIR } from './identity';
import { keepsNameApart } from './kept';
import { readNamesLifecycleState } from './state';

const FALLBACK_FILE = path.join(IDENTITY_DATA_DIR, 'names-fallback.json');

const fallbackSchema = z
  .object({
    schemaVersion: z.literal(1),
    /** The Names name (fqdn) the choice was made for; another name ignores it. */
    fqdn: z.string().min(1).max(253),
    on: z.boolean(),
    /** `expiring`: switched by maintenance in the last day; `owner`: the owner's choice. */
    reason: z.enum(['expiring', 'owner']).nullable(),
    since: z.string().datetime({ offset: true }).nullable(),
    /** The last "renewal is failing" notice, for one certificate (by its expiry). */
    warning: z
      .object({
        stage: z.enum(['days14', 'days3']),
        certificateExpiresAt: z.string().datetime({ offset: true }),
      })
      .strict()
      .nullable(),
  })
  .strict();

export type NamesFallbackState = z.infer<typeof fallbackSchema>;
export type NamesFallbackReason = NonNullable<NamesFallbackState['reason']>;

async function fsyncDirectory(): Promise<void> {
  const handle = await fs.open(IDENTITY_DATA_DIR, fsConstants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** The stored choice, or null when there is none. A damaged or unsafe file throws. */
export async function readNamesFallbackFile(): Promise<NamesFallbackState | null> {
  try {
    const stat = await fs.lstat(FALLBACK_FILE);
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o600) {
      throw new Error('youeye_names_fallback_file_unsafe');
    }
    if (stat.size > 16 * 1024) throw new Error('youeye_names_fallback_file_too_large');
    const value = JSON.parse(await fs.readFile(FALLBACK_FILE, 'utf8')) as unknown;
    const result = fallbackSchema.safeParse(value);
    if (!result.success) throw new Error('youeye_names_fallback_state_invalid');
    return result.data;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    if (error instanceof SyntaxError) throw new Error('youeye_names_fallback_json_invalid');
    throw error;
  }
}

export async function writeNamesFallbackFile(value: NamesFallbackState): Promise<void> {
  const parsed = fallbackSchema.parse(value);
  await fs.mkdir(IDENTITY_DATA_DIR, { recursive: true, mode: 0o700 });
  const temporary = path.join(
    IDENTITY_DATA_DIR,
    `.names-fallback.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`,
  );
  const handle = await fs.open(
    temporary,
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
    0o600,
  );
  try {
    await handle.writeFile(`${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
    await handle.sync();
  } catch (error) {
    await handle.close();
    await fs.unlink(temporary).catch(() => undefined);
    throw error;
  }
  await handle.close();
  await fs.rename(temporary, FALLBACK_FILE);
  await fs.chmod(FALLBACK_FILE, 0o600);
  await fsyncDirectory();
}

/**
 * The choice for the active Names name: off when there is no active name, the
 * file is for another name, or the file can't be read (logged; the Names
 * certificate is then served as before this feature). None for a name that
 * is not the box's address after setup (kept.ts: one waiting for its Move, or one the box moved away from).
 */
export async function namesFallbackFor(): Promise<{ fqdn: string; state: NamesFallbackState } | null> {
  const lifecycle = await readNamesLifecycleState().catch(() => null);
  if (!lifecycle || lifecycle.status === 'released') return null;
  // A name that is not the box's address (got after setup and waiting for its Move, or one the box moved away
  // from): the box's own certificate is never switched for it, whether or not a kept copy reads back.
  if (await keepsNameApart(lifecycle.fqdn).catch(() => false)) return null;
  let file: NamesFallbackState | null;
  try {
    file = await readNamesFallbackFile();
  } catch (error) {
    console.error('[youeye-names/fallback] ignoring names-fallback.json:', error instanceof Error ? error.message : 'unknown');
    return null;
  }
  const state: NamesFallbackState = file && file.fqdn === lifecycle.fqdn
    ? file
    : { schemaVersion: 1, fqdn: lifecycle.fqdn, on: false, reason: null, since: null, warning: null };
  return { fqdn: lifecycle.fqdn, state };
}

/** Is the box certificate in use for these certificate domains? */
export async function namesFallbackHolds(domains: readonly string[]): Promise<boolean> {
  const current = await namesFallbackFor();
  return !!current?.state.on && domains.includes(current.fqdn);
}

/** Caddy operations the fallback needs; tests replace them. */
export interface FallbackCaddy {
  loadExternalCert(certPem: string, keyPem: string, domains: string[]): Promise<void>;
  removeExternalCert(): Promise<void>;
  servesExternalCert(): Promise<boolean>;
}

export const defaultFallbackCaddy: FallbackCaddy = {
  loadExternalCert: (certPem, keyPem, domains) => caddy.loadExternalCert(certPem, keyPem, domains),
  removeExternalCert: () => caddy.removeExternalCert(),
  servesExternalCert: async () => {
    const config = await caddy.getConfig();
    return (config.apps?.tls?.certificates?.load_pem?.length ?? 0) > 0;
  },
};

/**
 * Load a stored certificate into Caddy, unless it is the Names certificate and
 * the box certificate is in use: then Caddy keeps (or gets) the box CA for the
 * name, and the certificate stays stored. Returns whether it was loaded.
 */
export async function loadCertificateIntoCaddy(
  certPem: string,
  keyPem: string,
  domains: string[],
  io: FallbackCaddy = defaultFallbackCaddy,
): Promise<boolean> {
  if (await namesFallbackHolds(domains)) {
    if (await io.servesExternalCert()) await io.removeExternalCert();
    console.log(`[youeye-names/fallback] the box certificate stays in use for ${domains.join(', ')}; the certificate is stored, not loaded`);
    return false;
  }
  await io.loadExternalCert(certPem, keyPem, domains);
  return true;
}

export class NamesFallbackError extends Error {
  constructor(readonly code: 'names_not_active' | 'names_certificate_missing', message: string, readonly status = 409) {
    super(message);
    this.name = 'NamesFallbackError';
  }
}

/** The stored Names certificate, for turning the fallback off. */
export interface StoredNamesCertificate {
  certPem: string;
  keyPem: string;
  domains: string[];
}

/**
 * Turn the box certificate on or off for the active Names name.
 * On: the file first, then Caddy (a restart in between applies the file).
 * Off: the stored Names certificate into Caddy first, then the file.
 */
export async function setNamesFallback(
  on: boolean,
  reason: NamesFallbackReason,
  storedCertificate: () => Promise<StoredNamesCertificate | null>,
  io: FallbackCaddy = defaultFallbackCaddy,
  now: () => Date = () => new Date(),
): Promise<NamesFallbackState> {
  const current = await namesFallbackFor();
  if (!current) throw new NamesFallbackError('names_not_active', 'YouEye Names is not active on this server.');
  if (on) {
    const next: NamesFallbackState = current.state.on
      ? { ...current.state, reason: current.state.reason === 'owner' ? 'owner' : reason }
      : { ...current.state, on: true, reason, since: now().toISOString() };
    await writeNamesFallbackFile(next);
    if (await io.servesExternalCert()) await io.removeExternalCert();
    return next;
  }
  const stored = await storedCertificate();
  if (!stored || !stored.domains.includes(current.fqdn)) {
    throw new NamesFallbackError('names_certificate_missing', 'The YouEye Names certificate is not stored on this server.');
  }
  await io.loadExternalCert(stored.certPem, stored.keyPem, stored.domains);
  const next: NamesFallbackState = { ...current.state, on: false, reason: null, since: null };
  await writeNamesFallbackFile(next);
  return next;
}

/** The new Names certificate is already in Caddy (after a renewal): only the file goes off. */
export async function markNamesFallbackOff(): Promise<void> {
  const current = await namesFallbackFor();
  if (!current?.state.on) return;
  await writeNamesFallbackFile({ ...current.state, on: false, reason: null, since: null });
}

/** Record the last "renewal is failing" notice (no Caddy change). */
export async function recordNamesFallbackWarning(warning: NamesFallbackState['warning']): Promise<void> {
  const current = await namesFallbackFor();
  if (!current) return;
  await writeNamesFallbackFile({ ...current.state, warning });
}

/**
 * At Control Panel start and before each maintenance check: Caddy keeps its
 * config across restarts, but a restart between the file and Caddy (or an
 * older release's renewal after a rollback) can leave them apart. When the
 * file says on, the name is served by the box CA.
 */
export async function applyNamesFallback(io: FallbackCaddy = defaultFallbackCaddy): Promise<boolean> {
  const current = await namesFallbackFor();
  if (!current?.state.on) return false;
  if (!(await io.servesExternalCert())) return false;
  await io.removeExternalCert();
  console.log(`[youeye-names/fallback] the box certificate is in use for ${current.fqdn} (since ${current.state.since ?? 'unknown'})`);
  return true;
}

export const NAMES_FALLBACK_FILE_PATH = FALLBACK_FILE;

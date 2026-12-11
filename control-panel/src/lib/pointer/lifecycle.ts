import { execCommand, incusDownloadFile } from '@/lib/incus/server';
import { CONTAINER_DOMAIN } from '@/lib/market/constants';
import { generatePassword, getOrCreateSecret, readSecret } from '@/lib/infrastructure/secrets';
import { getIdentityConfig } from '@/lib/identity/config';
import { POINTER_PLATFORM_AUDIENCE, POINTER_PLATFORM_SUBJECT } from '@/lib/identity/tokens';
import { caddyTrustBundle } from '@/lib/market/caddy-ca';
import { withAppLifecycle } from '@/lib/market/update-admission';
import { ensurePointerStorage } from './storage';
import { writeSystemDnsmasq } from '@/lib/incus/static-ips';
import { POINTER_MANAGEMENT_BASE } from './client';
import {
  POINTER_APP_DIR, POINTER_CONTAINER, POINTER_ENV_FILE, POINTER_TRUST_FILE, pointerEnvironment, pointerEnvironmentFile,
  pointerIncus, setPointerAutostart, writePointerFile,
} from './runtime';

const POINTER_DATABASE = 'pointer';

async function ensurePointerDatabase(postgresPassword: string) {
  const check = await execCommand('youeye-postgres', [
    '/usr/local/bin/psql', '-U', 'youeye', '-d', 'postgres', '-tAc',
    `SELECT 1 FROM pg_database WHERE datname='${POINTER_DATABASE}'`,
  ], { environment: { PGPASSWORD: postgresPassword }, timeout: 15_000 });
  if (check.exitCode !== 0) throw new Error('Pointer database preflight failed');
  if (check.stdout.trim() !== '1') {
    const created = await execCommand('youeye-postgres', [
      '/usr/local/bin/createdb', '-U', 'youeye', POINTER_DATABASE,
    ], { environment: { PGPASSWORD: postgresPassword }, timeout: 30_000 });
    if (created.exitCode !== 0) throw new Error('Pointer database creation failed');
  }
}

export async function configurePointerService(oldIssuer?: string) {
  return withAppLifecycle('pointer', () => configurePointerServiceUnderLifecycle(oldIssuer));
}

/** The release's own release-manifest.json (in the image), read from the container's files; {} when unreadable. */
async function pointerBuild(): Promise<Record<string, unknown>> {
  try {
    const parsed = JSON.parse((await incusDownloadFile(POINTER_CONTAINER, `${POINTER_APP_DIR}/release-manifest.json`)).toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/**
 * Configure YouEye AI's container and (re)start it: its database, its folder on the host (the managed configuration
 * and the trust bundle), the identity record on the system bridge, an identity transition when the issuer changed, and
 * autostart on. The migration runs in the container's start (POINTER_MIGRATE_ON_START): a failed one stops the
 * container, and `waitForPointer` says so.
 */
async function configurePointerServiceUnderLifecycle(oldIssuer?: string) {
  const postgresPassword = await readSecret('postgres', '.pg_password');
  if (!postgresPassword) throw new Error('PostgreSQL credential is unavailable');
  const [jwtSecret, encryptionSecret, identity] = await Promise.all([
    getOrCreateSecret('pointer', '.jwt_secret', () => generatePassword(64)),
    getOrCreateSecret('pointer', '.encryption_secret', () => generatePassword(64)),
    getIdentityConfig(),
  ]);
  await ensurePointerDatabase(postgresPassword);
  await ensurePointerStorage();
  await writePointerFile(POINTER_TRUST_FILE, await caddyTrustBundle(), 0o644);

  // The system bridge's DNS answers the public identity name with local Caddy's address, so YouEye AI fetches YouEye
  // ID's keys under its public name and certificate without leaving the box (static-ips.ts, systemDnsmasq).
  await writeSystemDnsmasq(new URL(identity.externalUrl).hostname);

  const incus = await pointerIncus();
  const databaseUrl = `postgresql://youeye:${encodeURIComponent(postgresPassword)}@youeye-postgres.${CONTAINER_DOMAIN}:5432/${POINTER_DATABASE}`;
  if (oldIssuer && oldIssuer !== identity.issuer) {
    // Exact local database-owner migration provided by the signed Pointer payload.
    // Its guards retain audience/subject, reject stale old issuers, and write an
    // audit receipt for idempotent retries; no runtime verifier bypass is used.
    // It runs in the container, which runs it on the configuration it has.
    if (await incus.state(POINTER_CONTAINER) !== 'Running') await incus.start(POINTER_CONTAINER);
    const transition = await execCommand(POINTER_CONTAINER, [
      `${POINTER_APP_DIR}/bun`, `${POINTER_APP_DIR}/transition-managed-identity.js`,
      '--expect-database', POINTER_DATABASE,
    ], { environment: {
      DATABASE_URL: databaseUrl,
      POINTER_IDENTITY_TRANSITION: JSON.stringify({
        integrationId: 'youeye-native', oldIssuer, newIssuer: identity.issuer,
        audience: POINTER_PLATFORM_AUDIENCE, subject: POINTER_PLATFORM_SUBJECT,
      }),
    }, timeout: 30_000 });
    if (transition.exitCode !== 0) throw new Error('Pointer identity transition rejected; retry with the exact original identity');
  }

  await writePointerFile(POINTER_ENV_FILE, pointerEnvironmentFile(pointerEnvironment({
    databaseUrl, jwtSecret, encryptionSecret,
    issuer: identity.issuer,
    jwksUrl: `${identity.externalUrl}/oauth/jwks`,
    audience: POINTER_PLATFORM_AUDIENCE,
    subject: POINTER_PLATFORM_SUBJECT,
    // Inside the digest-verified image: readiness reports the deployed build instead of a dev default.
    build: await pointerBuild(),
  })), 0o600);

  await setPointerAutostart(true, { incus });
  // A configured service may already be healthy under the old platform issuer: it always starts again on the file
  // just written, so setup and later domain changes take effect at once.
  if (await incus.state(POINTER_CONTAINER) === 'Running') await incus.stop(POINTER_CONTAINER);
  await incus.start(POINTER_CONTAINER);
}

/**
 * Keep an already-created Pointer container stopped until onboarding supplies the platform domain used by its managed
 * identity issuer: autostart off and stopped. Pointer's standalone defaults fail closed without it, so starting it
 * earlier would only stop again.
 */
export async function deferPointerServiceUntilSetup() {
  const incus = await pointerIncus();
  await setPointerAutostart(false, { incus });
  await incus.stop(POINTER_CONTAINER);
  if (await incus.state(POINTER_CONTAINER) === 'Running') throw new Error('Pointer service could not be deferred until setup');
}

/** Whether YouEye AI answers ready on its management port, from here, within `timeoutMs`. */
export async function waitForPointer(timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${POINTER_MANAGEMENT_BASE}/readyz`, { signal: AbortSignal.timeout(5_000), cache: 'no-store' });
      // Only the status counts; an unread body keeps its keep-alive connection paused.
      await response.body?.cancel().catch(() => undefined);
      if (response.ok) return true;
    } catch { /* not answering yet */ }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  return false;
}

import { setTimeout as delay } from 'node:timers/promises';
import { installedRelease } from '@/lib/releases/installed-release';
import { isPlatformUpdateRefusal, withIndependentCopyExclusion } from '@/lib/market/update-admission';
import { tlsStorage, type StoredCert } from '@/lib/acme/storage';
import * as caddy from '@/lib/caddy/client';
import { withCaddyMutation } from '@/lib/caddy/serial';
import { spineClient } from '@/lib/spine/client';
import { settingsService } from '@/lib/settings';
import { sendNotificationToUI, type NotificationPayload } from '@/lib/health/notification-bridge';
import {
  getCertificateTerms,
  getCurrentCertificate,
  heartbeat,
  NamesBrokerError,
  requestCertificate,
  type CurrentCertificate,
  type HeartbeatInput,
} from './client';
import { sameCertificateInstant, validateCertificateMaterial, type ValidatedCertificate } from './certificate';
import { generateCsr } from './csr';
import {
  readNamesLifecycleState,
  updateNamesLifecycleState,
  type NamesLifecycleState,
} from './state';
import { followNamesJob, markNamesFailure } from './provision';
import { keptForMove, namesCertificateFor, storeNamesCertificate } from './kept';
import {
  applyNamesFallback,
  defaultFallbackCaddy,
  markNamesFallbackOff,
  namesFallbackFor,
  recordNamesFallbackWarning,
  setNamesFallback,
  type FallbackCaddy,
} from './fallback';
import { refreshDnsCheck } from '@/lib/setup/dns-check';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** A healthy name is checked about every 6 hours. */
export const CHECK_INTERVAL_MS = 6 * HOUR_MS;
/** After a failure the next check comes in an hour (or the broker's Retry-After, when longer). */
export const FAILURE_RETRY_MS = HOUR_MS;
/** A longer Retry-After is honoured up to a day, so checks resume in time for the certificate's last day. */
export const MAX_RETRY_AFTER_MS = 24 * HOUR_MS;
/** The loop wakes this often and runs a check once `nextCheckAt` has passed. */
export const LOOP_TICK_MS = 15 * 60 * 1000;
const RENEW_BEFORE_MS = 30 * DAY_MS;
/** In the last day of a certificate that can't be renewed, the box certificate takes over. */
const FALLBACK_BEFORE_MS = DAY_MS;
const WARN_FIRST_MS = 14 * DAY_MS;
const WARN_AGAIN_MS = 3 * DAY_MS;
const CERTIFICATE_WAIT_MS = 10 * 60_000;

/** Everything maintenance does outside lifecycle.json and names-fallback.json; tests replace it. */
export interface NamesMaintenanceIO {
  now(): number;
  /** The name's certificate: the box's own, or the one kept apart while the name waits for the owner's Move. */
  storedCertificate(): Promise<StoredCert | null>;
  store(cert: StoredCert): Promise<void>;
  /** The name waits for the Move (kept.ts): a renewal is kept apart too and never loaded into Caddy. */
  awaitingMove(fqdn: string): Promise<boolean>;
  validate(input: { certificateChain: string; privateKeyPem: string; fqdn: string; allowExpired?: boolean }): ValidatedCertificate;
  currentIp(): Promise<string>;
  caddyHealthy(): Promise<boolean>;
  version(): Promise<string | undefined>;
  heartbeat(name: string, input: HeartbeatInput): Promise<{ csrRequired: boolean }>;
  terms(): Promise<{ version: string }>;
  generateCsr(fqdn: string): Promise<{ keyPem: string; csrPem: string }>;
  requestCertificate(name: string, csrPem: string, termsVersion: string): Promise<void>;
  currentCertificate(name: string): Promise<CurrentCertificate | null>;
  delay(ms: number): Promise<void>;
  caddy: FallbackCaddy;
  notify(payload: NotificationPayload): Promise<void>;
  followJob(): Promise<void>;
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  afterCheck(): Promise<void>;
}

export const defaultNamesMaintenanceIO: NamesMaintenanceIO = {
  now: () => Date.now(),
  storedCertificate: async () => {
    const state = await readNamesLifecycleState();
    return state ? namesCertificateFor(state.fqdn) : tlsStorage.getCert();
  },
  store: (cert) => storeNamesCertificate(cert),
  awaitingMove: async (fqdn) => (await keptForMove(fqdn)) !== null,
  validate: (input) => validateCertificateMaterial(input),
  currentIp: async () => (await spineClient.getMetrics()).primary_ip,
  caddyHealthy: () => caddy.checkHealth(),
  version: async () => (await installedRelease())?.version,
  heartbeat: (name, input) => heartbeat(name, input),
  terms: () => getCertificateTerms(),
  generateCsr: (fqdn) => generateCsr(fqdn),
  requestCertificate: async (name, csrPem, termsVersion) => { await requestCertificate(name, csrPem, termsVersion, true); },
  currentCertificate: (name) => getCurrentCertificate(name),
  delay: (ms) => delay(ms),
  caddy: {
    loadExternalCert: (certPem, keyPem, domains) => withCaddyMutation(() => defaultFallbackCaddy.loadExternalCert(certPem, keyPem, domains)),
    removeExternalCert: () => withCaddyMutation(() => defaultFallbackCaddy.removeExternalCert()),
    servesExternalCert: () => defaultFallbackCaddy.servesExternalCert(),
  },
  notify: async (payload) => { await sendNotificationToUI(payload); },
  followJob: () => followNamesJob(),
  exclusive: (work) => withIndependentCopyExclusion(work),
  // With the heartbeat (the record now holds the box's current address): does the home network's DNS answer it?
  afterCheck: async () => { await refreshDnsCheck(); },
};

let loopStarted = false;
/** `postponed`: a System update owned the platform, and the check waits for the next tick. */
export type NamesCheckOutcome = 'checked' | 'postponed';

/**
 * The check running in this process, and when a postponed check is tried again. Kept on a global: the loop runs in
 * the instrumentation bundle and `check-now` in the route's, and a second check during the first one's certificate
 * wait would request a second certificate (one wait would then take the other's and fail its key check).
 */
interface NamesCheckRun {
  inFlight: Promise<NamesCheckOutcome> | null;
  /** Set when a System update postponed the last check: the loop's next tick runs it again. */
  postponedRetryAt: number | null;
}
const CHECK_RUN = Symbol.for('youeye.names-check-run');
function checkRun(): NamesCheckRun {
  const holder = globalThis as unknown as Record<symbol, NamesCheckRun | undefined>;
  return holder[CHECK_RUN] ??= { inFlight: null, postponedRetryAt: null };
}

async function waitForCertificate(name: string, io: NamesMaintenanceIO) {
  const deadline = io.now() + CERTIFICATE_WAIT_MS;
  let pollDelay = 2_000;
  while (io.now() < deadline) {
    const certificate = await io.currentCertificate(name);
    if (certificate) return certificate;
    await io.delay(pollDelay);
    pollDelay = Math.min(10_000, Math.round(pollDelay * 1.5));
  }
  throw new Error('certificate_not_ready_before_renewal_deadline');
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function longDate(value: string): string {
  return new Date(value).toUTCString().replace(/ \d\d:\d\d:\d\d GMT$/, '');
}

/** How long a broker's Retry-After holds the next check (at most a day). */
function retryAfterMs(retryAfterSeconds: number | null | undefined): number {
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, retryAfterSeconds || 0) * 1000);
}

/** When to try again after a failure: an hour, or the broker's Retry-After when longer (at most a day). */
export function failureRetryMs(error: unknown): number {
  const retryAfterSeconds = error instanceof NamesBrokerError ? error.retryAfterSeconds : 0;
  return Math.max(FAILURE_RETRY_MS, retryAfterMs(retryAfterSeconds));
}

async function notify(io: NamesMaintenanceIO, payload: Omit<NotificationPayload, 'source' | 'userId' | 'actionUrl'>) {
  await io.notify({ ...payload, source: 'system', userId: null, actionUrl: '/settings/network' }).catch((error) => {
    console.warn('[youeye-names/maintenance] notice not delivered:', error instanceof Error ? error.message : 'unknown');
  });
}

/**
 * After a failed check: notices while renewal fails inside the last 14 days,
 * and the box certificate in the last day (or once expired).
 */
async function afterFailure(state: NamesLifecycleState, io: NamesMaintenanceIO): Promise<void> {
  if (!state.certificate) return;
  const expiresAt = state.certificate.expiresAt;
  const left = Date.parse(expiresAt) - io.now();
  const current = await namesFallbackFor();
  if (!current || current.fqdn !== state.fqdn) return;
  const fallback = current.state;

  if (left <= FALLBACK_BEFORE_MS) {
    if (fallback.on) return;
    await setNamesFallback(true, 'expiring', async () => null, io.caddy, () => new Date(io.now()));
    await recordNamesFallbackWarning({ stage: 'days3', certificateExpiresAt: expiresAt });
    await notify(io, {
      type: 'error',
      title: 'The box\u2019s own certificate is in use',
      message: `The YouEye Names certificate for ${state.fqdn} could not be renewed and ${left > 0 ? `expires on ${longDate(expiresAt)}` : 'has expired'}. ` +
        'The box now serves its own certificate for this name: devices that don\u2019t trust the box CA show a warning. ' +
        'YouEye keeps trying every hour and switches back after the next renewal.',
    });
    return;
  }

  const stage = left <= WARN_AGAIN_MS ? 'days3' : left <= WARN_FIRST_MS ? 'days14' : null;
  if (!stage) return;
  const already = fallback.warning?.certificateExpiresAt === expiresAt ? fallback.warning.stage : null;
  if (already === stage || already === 'days3') return;
  await recordNamesFallbackWarning({ stage, certificateExpiresAt: expiresAt });
  await notify(io, {
    type: 'warning',
    title: 'The YouEye Names certificate isn\u2019t renewing',
    message: `The certificate for ${state.fqdn} expires on ${longDate(expiresAt)} and the YouEye Names service can\u2019t be reached to renew it. ` +
      'YouEye keeps trying every hour. In its last day the box serves its own certificate for the name, so the box keeps working.',
  });
}

/**
 * After a renewal: load the new certificate unless the owner keeps the box certificate; end an automatic fallback.
 * A name that waits for its Move only has its kept certificate replaced.
 */
async function activateRenewed(
  fqdn: string,
  certificate: { certPem: string; keyPem: string; domains: string[] },
  previous: StoredCert,
  stored: StoredCert,
  io: NamesMaintenanceIO,
): Promise<void> {
  // Not the box's address yet: the renewal is kept apart, and Caddy keeps the box's own certificate.
  if (await io.awaitingMove(fqdn)) {
    await io.store(stored);
    return;
  }
  const current = await namesFallbackFor();
  const fallback = current?.fqdn === fqdn ? current.state : null;
  const held = !!fallback?.on && fallback.reason === 'owner';
  if (!held) await io.caddy.loadExternalCert(certificate.certPem, certificate.keyPem, certificate.domains);
  try {
    await io.store(stored);
  } catch (error) {
    if (!held) {
      if (fallback?.on) await io.caddy.removeExternalCert().catch(() => undefined);
      else await io.caddy.loadExternalCert(previous.certPem, previous.keyPem, previous.domains).catch(() => undefined);
    }
    throw error;
  }
  if (fallback?.on && !held) {
    await markNamesFallbackOff();
    await notify(io, {
      type: 'success',
      title: 'The YouEye Names certificate is back',
      message: `The certificate for ${fqdn} was renewed and is in use again, until ${longDate(stored.expiresAt)}.`,
    });
  }
  if (fallback?.warning) await recordNamesFallbackWarning(null);
}

/** A renewal requested under the hold, waited for outside it, and installed under it again. */
interface PendingRenewal {
  state: NamesLifecycleState;
  generated: { keyPem: string; csrPem: string };
  heartbeatError: unknown;
  /** The broker answered the request. False while it is being sent: a System update may cut it off after the broker
   * got it, so a renewal taken up again sends the same CSR again (the broker answers a repeat with the same job). */
  requested: boolean;
}

/**
 * A renewal requested (or being sent) when a System update postponed the check: the next check of this process sends
 * the same request again if it may not have arrived, then waits for and installs that certificate (its key is only
 * here) instead of requesting another. Shared by the route bundles and the loop; a Control Panel restart forgets it,
 * and the next check then requests again.
 */
const KEPT_RENEWAL = Symbol.for('youeye.names-kept-renewal');
function keptRenewal(): { value: PendingRenewal | null } {
  const holder = globalThis as unknown as Record<symbol, { value: PendingRenewal | null } | undefined>;
  return holder[KEPT_RENEWAL] ??= { value: null };
}

/** What a check found under its first hold: the state it began with and the certificate it serves. */
interface InspectedCheck {
  state: NamesLifecycleState;
  activeCertificate: ValidatedCertificate;
  renewalNeeded: boolean;
}

/** Under the hold: the stored certificate is the one the state records. */
async function inspectHealthyCheck(state: NamesLifecycleState, io: NamesMaintenanceIO): Promise<InspectedCheck> {
  if (!state.certificate) throw new Error('youeye_names_certificate_state_missing');
  const stored = await io.storedCertificate();
  if (!stored || !stored.domains.includes(state.fqdn)) {
    throw new Error('youeye_names_active_certificate_missing');
  }
  const activeCertificate = io.validate({
    certificateChain: stored.certPem,
    privateKeyPem: stored.keyPem,
    fqdn: state.fqdn,
    allowExpired: true,
  });
  if (
    activeCertificate.fingerprint !== state.certificate.fingerprint ||
    !sameCertificateInstant(activeCertificate.expiresAt, state.certificate.expiresAt)
  ) {
    throw new Error('youeye_names_active_certificate_state_mismatch');
  }
  return { state, activeCertificate, renewalNeeded: Date.parse(stored.expiresAt) - io.now() <= RENEW_BEFORE_MS };
}

/** The name a check began with is still the box's, and not released or in setup. */
function stillThisName(current: NamesLifecycleState | null, state: NamesLifecycleState): current is NamesLifecycleState {
  return !!current && current.name === state.name && current.fqdn === state.fqdn
    && current.status !== 'released' && current.status !== 'provisioning';
}

/**
 * Outside any hold: send the heartbeat, and when a renewal is due request it (status `renewing`), or take up the one a
 * System update postponed. Each broker call takes its own short hold for each try (client.ts), and each state write
 * its own, so a slow or hanging broker never keeps a System update waiting (Spine waits at most 60 s for the
 * platform). Returns the pending renewal, or null when the check is complete.
 */
async function beginHealthyCheck(
  inspected: InspectedCheck,
  io: NamesMaintenanceIO,
  track: (pending: PendingRenewal) => void,
): Promise<PendingRenewal | null> {
  const { state, activeCertificate, renewalNeeded } = inspected;
  // A failed heartbeat is recorded, but a due renewal is still tried.
  let heartbeatError: unknown = null;
  let csrRequired = false;
  try {
    const caddyHealthy = await io.caddyHealthy();
    const result = await io.heartbeat(state.name, {
      currentIp: await io.currentIp(),
      certificateFingerprint: activeCertificate.brokerFingerprint,
      certificateExpiresAt: state.certificate!.expiresAt,
      youeyeVersion: await io.version(),
      caddyStatus: caddyHealthy ? 'healthy' : 'unavailable',
      renewalNeeded,
    });
    csrRequired = result.csrRequired;
    const contactedAt = iso(io.now());
    await io.exclusive(() => updateNamesLifecycleState((current) => (stillThisName(current, state) ? {
      ...current,
      lastBrokerContactAt: contactedAt,
      lastHeartbeatAt: contactedAt,
    } : current)));
  } catch (error) {
    // A System update refused the heartbeat: the whole check waits for it.
    if (isPlatformUpdateRefusal(error)) throw error;
    heartbeatError = error;
    console.warn('[youeye-names/maintenance] heartbeat failed:', error instanceof Error ? error.message : 'unknown');
  }

  if (renewalNeeded || csrRequired) {
    const terms = await io.terms();
    if (!state.termsVersion || state.termsVersion !== terms.version) {
      throw new NamesBrokerError({ status: 409, code: 'certificate_terms_version_required' });
    }
    const kept = keptRenewal().value;
    keptRenewal().value = null;
    if (kept && state.status === 'renewing' && kept.state.name === state.name && kept.state.fqdn === state.fqdn) {
      const pending: PendingRenewal = { state, generated: kept.generated, heartbeatError, requested: kept.requested };
      track(pending);
      if (!pending.requested) {
        console.log(`[youeye-names/maintenance] the renewal of ${state.fqdn} cut off by the System update is sent again with the same key`);
        await io.requestCertificate(state.name, pending.generated.csrPem, terms.version);
        pending.requested = true;
      } else {
        console.log(`[youeye-names/maintenance] the renewal of ${state.fqdn} requested before the System update goes on; no new request`);
      }
      return pending;
    }
    const renewing = await io.exclusive(async () => {
      if (!stillThisName(await readNamesLifecycleState(), state)) return false;
      await updateNamesLifecycleState((current) => ({ ...current, status: 'renewing' }));
      return true;
    });
    if (!renewing) {
      console.warn(`[youeye-names/maintenance] the renewal of ${state.fqdn} is no longer wanted (the name changed during the check); nothing requested`);
      return null;
    }
    const pending: PendingRenewal = { state, generated: await io.generateCsr(state.fqdn), heartbeatError, requested: false };
    // Tracked before it is sent: a System update refusing a retry keeps this key for the next check.
    track(pending);
    await io.requestCertificate(state.name, pending.generated.csrPem, terms.version);
    pending.requested = true;
    return pending;
  }
  await io.exclusive(() => endCheck(heartbeatError, io));
  return null;
}

/**
 * Under the hold again, after the wait: install the issued certificate, if the name is still the one being renewed
 * (it may have been released or changed meanwhile: then nothing is installed).
 */
async function finishRenewal(pending: PendingRenewal, issued: CurrentCertificate, io: NamesMaintenanceIO): Promise<void> {
  const { state, generated } = pending;
  const current = await readNamesLifecycleState();
  if (!current || current.name !== state.name || current.fqdn !== state.fqdn || current.status !== 'renewing') {
    console.warn(`[youeye-names/maintenance] the renewal of ${state.fqdn} is no longer wanted (the name changed during the wait); nothing installed`);
    return;
  }
  const stored = await io.storedCertificate();
  if (!stored || !stored.domains.includes(state.fqdn)) {
    throw new Error('youeye_names_active_certificate_missing');
  }
  const validated = io.validate({
    certificateChain: issued.certificateChain,
    privateKeyPem: generated.keyPem,
    fqdn: state.fqdn,
  });
  if (
    validated.brokerFingerprint !== issued.fingerprint ||
    !sameCertificateInstant(validated.expiresAt, issued.expiresAt)
  ) {
    throw new Error('youeye_names_certificate_metadata_mismatch');
  }
  await activateRenewed(
    state.fqdn,
    { certPem: validated.certificateChain, keyPem: generated.keyPem, domains: [...validated.domains] },
    stored,
    {
      mode: 'manual',
      certPem: validated.certificateChain,
      keyPem: generated.keyPem,
      issuer: 'YouEye Names',
      domains: [...validated.domains],
      expiresAt: validated.expiresAt,
      issuedAt: validated.issuedAt,
    },
    io,
  );
  await updateNamesLifecycleState((latest) => ({
    ...latest,
    status: 'healthy',
    certificate: {
      fingerprint: validated.fingerprint,
      provider: issued.provider,
      issuedAt: validated.issuedAt,
      expiresAt: validated.expiresAt,
    },
    lastBrokerContactAt: iso(io.now()),
  }));
  await endCheck(pending.heartbeatError, io);
}

/** The end of a check: a failed heartbeat fails it; otherwise the next check in 6 hours. */
async function endCheck(heartbeatError: unknown, io: NamesMaintenanceIO): Promise<void> {
  if (heartbeatError) throw heartbeatError;
  await updateNamesLifecycleState((current) => ({
    ...current,
    status: current.status === 'attention' || current.status === 'renewing' ? 'healthy' : current.status,
    nextCheckAt: iso(io.now() + CHECK_INTERVAL_MS),
    lastError: null,
  }));
}

/**
 * Run one lease heartbeat and, when due, an atomic certificate replacement. The work gives way to a System update:
 * it holds the platform's admission (`io.exclusive`) only for its own reads and writes of the box's state and for the
 * install, never during a broker call (each try takes its own short hold, client.ts) or the up-to-10-minute wait for
 * the certificate. A refusal because an update owns the platform postpones the check: no failure is recorded, and the
 * loop's next tick (within 15 minutes) tries again, also when the check was asked for before it was due. Returns `postponed`
 * then. One check runs at a time in the Control Panel: a second caller joins it.
 */
export async function runNamesMaintenance(io: NamesMaintenanceIO = defaultNamesMaintenanceIO): Promise<NamesCheckOutcome> {
  const run = checkRun();
  if (run.inFlight) return run.inFlight;
  run.postponedRetryAt = null;
  const current = (async (): Promise<NamesCheckOutcome> => {
    let checked: NamesLifecycleState | null = null;
    let pending: PendingRenewal | null = null;
    try {
      const inspected = await io.exclusive(async () => {
        const state = await readNamesLifecycleState();
        if (!state || state.status === 'released') return null;
        // Setup's job records its own failures (and retries sooner); it takes its own holds.
        if (state.status === 'provisioning') return 'provisioning' as const;
        // The file is the truth for Caddy (a restart or an older release's renewal may have loaded the Names certificate).
        await applyNamesFallback(io.caddy).catch((error) => {
          console.error('[youeye-names/maintenance] applying the box certificate choice failed:', error instanceof Error ? error.message : 'unknown');
        });
        checked = state;
        return await inspectHealthyCheck(state, io);
      });
      if (inspected === 'provisioning') {
        await io.followJob();
        return 'checked';
      }
      if (!inspected) return 'checked';
      const begun = await beginHealthyCheck(inspected, io, (tracked) => { pending = tracked; });
      if (!begun) return 'checked';
      const issued = await waitForCertificate(begun.state.name, io);
      await io.exclusive(() => finishRenewal(begun, issued, io));
      return 'checked';
    } catch (error) {
      if (isPlatformUpdateRefusal(error)) {
        // A renewal already requested (or cut off while sent) is taken up again with its key, not requested anew
        // (one more issuance each time).
        if (pending) keptRenewal().value = pending;
        run.postponedRetryAt = io.now();
        console.log('[youeye-names/maintenance] a System update is running; the check is postponed to the next tick (within 15 minutes)');
        return 'postponed';
      }
      if (!checked) throw error;
      const state: NamesLifecycleState = checked;
      await io.exclusive(async () => {
        // A name released and replaced (or set up again) during the check is not this check's to mark: setup records
        // its own failures. A check never begins on a name in setup.
        const onFile = await readNamesLifecycleState().catch(() => null);
        if (onFile && (onFile.name !== state.name || onFile.fqdn !== state.fqdn || onFile.status === 'provisioning')) {
          console.warn(`[youeye-names/maintenance] the check of ${state.fqdn} failed after the name changed; the new name is left as it is`);
          return;
        }
        await markNamesFailure(error, { now: io.now(), retryMs: failureRetryMs(error) });
        // A renewal may have succeeded before the failure (a failed heartbeat): judge by the certificate now stored.
        const latest = (await readNamesLifecycleState().catch(() => null)) ?? state;
        await afterFailure(latest, io).catch((fallbackError) => {
          console.error('[youeye-names/maintenance] the box certificate could not be switched on:', fallbackError instanceof Error ? fallbackError.message : 'unknown');
        });
      }).catch((recordError) => {
        if (!isPlatformUpdateRefusal(recordError)) throw recordError;
        run.postponedRetryAt = io.now();
        console.log('[youeye-names/maintenance] a System update is running; the failure is recorded at the next check');
      });
      throw error;
    }
  })();
  run.inFlight = current;
  try {
    return await current;
  } finally {
    if (run.inFlight === current) run.inFlight = null;
    await io.afterCheck().catch(() => undefined);
  }
}

/**
 * Is a check due? Once a postponed check's retry time or `nextCheckAt` has passed, or it is missing, or it is
 * further away than any wait this code writes (a clock that jumped back): a
 * healthy interval, or the broker's Retry-After when the last error has one.
 */
export async function namesMaintenanceDue(now: number): Promise<boolean> {
  const state = await readNamesLifecycleState();
  if (!state || state.status === 'released') return false;
  // A check a System update postponed is tried again at the next tick, even one asked for before it was due.
  const postponed = checkRun().postponedRetryAt;
  if (postponed !== null && postponed <= now) return true;
  const next = state.nextCheckAt ? Date.parse(state.nextCheckAt) : Number.NaN;
  if (!Number.isFinite(next)) return true;
  const longestWait = Math.max(CHECK_INTERVAL_MS, retryAfterMs(state.lastError?.retryAfterSeconds));
  return next <= now || next - now > longestWait + LOOP_TICK_MS;
}

/** One loop tick: a check when one is due. */
export async function runDueNamesMaintenance(io: NamesMaintenanceIO = defaultNamesMaintenanceIO): Promise<boolean> {
  if (!(await namesMaintenanceDue(io.now()))) return false;
  await runNamesMaintenance(io);
  return true;
}

/**
 * A Names job interrupted by a restart during setup resumes at once (same key,
 * CSR and request) instead of after the first maintenance delay.
 */
export async function resumeNamesJobAtStart(): Promise<boolean> {
  const state = await readNamesLifecycleState();
  if (state?.status !== 'provisioning') return false;
  if ((await settingsService.getRaw()).setup_completed === true) return false;
  await followNamesJob();
  return true;
}

export function startNamesMaintenanceLoop(): void {
  if (loopStarted || process.env.YOUEYE_NAMES_MAINTENANCE_ENABLED === 'false') return;
  loopStarted = true;
  void resumeNamesJobAtStart().catch((error) => {
    console.error('[youeye-names/maintenance] resuming the setup certificate failed:', error instanceof Error ? error.message : 'unknown');
  });
  void applyNamesFallback(defaultNamesMaintenanceIO.caddy).catch((error) => {
    console.error('[youeye-names/maintenance] applying the box certificate choice failed:', error instanceof Error ? error.message : 'unknown');
  });
  const initialDelay = 90_000 + Math.floor(Math.random() * 60_000);
  setTimeout(() => {
    void runNamesMaintenance().catch((error) => {
      console.error('[youeye-names/maintenance] initial check failed:', error instanceof Error ? error.message : 'unknown');
    });
  }, initialDelay);
  setInterval(() => {
    void runDueNamesMaintenance().catch((error) => {
      console.error('[youeye-names/maintenance] check failed:', error instanceof Error ? error.message : 'unknown');
    });
  }, LOOP_TICK_MS);
}

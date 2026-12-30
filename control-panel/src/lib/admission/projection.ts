import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { getAdmissionSnapshot, getAdmissionSnapshots } from './store';
import { ensureIdentitySchema, identityRows as rows, identitySql as sql, identityStatementRows as statementRows }
  from '@/lib/identity/store';
import type { AdmissionLeaseRenewal, AdmissionPolicy, AdmissionPrincipal, AdmissionProjection } from '../../../../shared/admission';
import { ADMISSION_RENEW_PATH, admissionProjectionDigest } from '../../../../shared/admission-digest';
import { IdentityOperationMissingError, identityOperation } from '@/lib/identity/internal-api';
import { reconcileAdmissionLogouts } from './logout';
import { isAdmissionPolicy, isUuid } from '../../../../shared/admission';
import { awaitsStartAdmission } from './start-pending';
import { dropPendingForwardAuthDecisions } from '../identity/forward-auth-cache';

function bridgeToken(): string | null {
  try { return readFileSync('/etc/youeye/ui-bridge-token', 'utf8').trim(); }
  catch { return process.env.UI_BRIDGE_TOKEN || null; }
}
// One round at a time per process: Next.js may load this module more than once (instrumentation and route bundles).
const runningKey = Symbol.for('youeye.admission-projection-running');
const runningState = globalThis as typeof globalThis & { [runningKey]?: Promise<void> | null };
/** Joins the round under way; `afresh` waits for it and then has a round that sees what was bound since it began. */
export async function reconcileAdmissionProjections(options: { afresh?: boolean } = {}): Promise<void> {
  const current = runningState[runningKey];
  if (current && !options.afresh) return current;
  if (current) {
    await current.catch(() => undefined);
    return reconcileAdmissionProjections();
  }
  const round = reconcile();
  runningState[runningKey] = round;
  try { await round; } finally { if (runningState[runningKey] === round) runningState[runningKey] = null; }
}

/**
 * A lease is renewed in the round that finds it with less than this left (leases last 60 s and rounds come every 20 s,
 * so every round renews it, a round that fails leaves 20 s, and an extra round soon after a renewal renews nothing).
 */
export const RENEW_BELOW_MS = 45_000;

/** What the UI applied in full for an app, in this process: renewals send only the lease while it stays the same. */
interface Sent { challenge: string; installationId: string; revision: number; digest: string; leaseEndsAt: number }
const sentKey = Symbol.for('youeye.admission-projection-sent');
const sentState = globalThis as typeof globalThis & { [sentKey]?: Map<string, Sent> };
const sent = sentState[sentKey] ??= new Map<string, Sent>();
/** The UI challenge whose UI has no renew route (an older dashboard during an update): every lease goes in full. */
let noRenewRoute: string | null = null;

type Snapshot = { policy: AdmissionPolicy; principals: AdmissionPrincipal[]; reconciled: boolean };
/** A projection with its lease; `reservedAt` (this process's monotonic clock) was taken before the lease was made. */
type Reserved = { policy: AdmissionPolicy; principals: AdmissionPrincipal[]; sequence: number; issuedAt: number;
  expiresAt: number; reservedAt: number };
interface Bridge { base: string; headers: Record<string, string>; challenge: string }

async function reconcile() {
  await reconcileAdmissionLogouts();
  const token = bridgeToken();
  if (!token) throw new Error('Admission bridge is not configured');
  const base = process.env.UI_INTERNAL_URL || 'http://youeye-ui.youeye:3000';
  const headers = { 'X-UI-Bridge-Token': token, 'Content-Type': 'application/json' };
  const challengeResponse = await fetch(`${base}/api/ui-bridge/admission`, {
    headers, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5_000),
  });
  if (!challengeResponse.ok) throw new Error(`Admission bridge challenge failed (${challengeResponse.status})`);
  const { challenge, schemaVersion } = await challengeResponse.json();
  if (schemaVersion !== 1 || !isUuid(challenge)) throw new Error('Unsupported admission bridge');
  const bridge: Bridge = { base, headers, challenge };

  let snapshots: Snapshot[];
  try {
    snapshots = await getAdmissionSnapshots();
  } catch (error) {
    // An older YouEye ID beside this Control Panel: one app at a time, as it was.
    if (error instanceof IdentityOperationMissingError) return reconcileOneByOne(bridge);
    throw error;
  }
  const now = performance.now();
  const listed = new Set<string>();
  const full: Snapshot[] = [];
  const renewals: Array<{ snapshot: Snapshot; digest: string }> = [];
  let peopleChanged = false;
  for (const snapshot of snapshots) {
    const { policy } = snapshot;
    if (!isAdmissionPolicy(policy)) continue;
    listed.add(policy.appId);
    // Not bound since this Control Panel started (busy or failing): it stays pending until it is.
    if (awaitsStartAdmission(policy.appId)) continue;
    const digest = admissionProjectionDigest(policy, snapshot.principals);
    const last = sent.get(policy.appId);
    if (last && (last.installationId !== policy.installationId || last.revision !== policy.revision || last.digest !== digest)) peopleChanged = true;
    if (!last || !snapshot.reconciled || last.challenge !== challenge || last.installationId !== policy.installationId
      || last.revision !== policy.revision || last.digest !== digest) full.push(snapshot);
    else if (last.leaseEndsAt - now < RENEW_BELOW_MS) renewals.push({ snapshot, digest });
  }
  // Who may open an app changed (not this process's first round): Drive's folders of apps' own files follow.
  if (peopleChanged || [...sent.keys()].some(appId => !listed.has(appId))) {
    void import('@/lib/drive/keeper').then(({ requestDriveReconcile }) => requestDriveReconcile()).catch(() => undefined);
    void import('@/lib/market/notify-keeper').then(({ requestNotifyPass }) => requestNotifyPass()).catch(() => undefined);
  }
  for (const appId of [...sent.keys()]) if (!listed.has(appId)) sent.delete(appId);

  // Changed or new apps first (a revocation is never held up by the renewals), in full, each acknowledged.
  await sendAllInFull(bridge, full);
  // Unchanged apps: their leases in one reservation and one request, no policy or people sent again. One the UI did
  // not renew goes in full in the same round.
  if (!renewals.length) return;
  const renewed = await renewLeases(bridge, renewals).catch(() => new Set<string>());
  await sendAllInFull(bridge, renewals.map(({ snapshot }) => snapshot)
    .filter((snapshot) => !renewed.has(snapshot.policy.appId)));
}

async function sendAllInFull(bridge: Bridge, full: Snapshot[]): Promise<void> {
  if (!full.length) return;
  const reservedAt = performance.now();
  const leases = await reserveProjectionLeases(full.map(({ policy }) => ({
    installationId: policy.installationId, revision: policy.revision })));
  for (const snapshot of full) {
    const lease = leases.find(l => l.installationId === snapshot.policy.installationId && l.revision === snapshot.policy.revision);
    // A newer revision meanwhile: the next round sends it.
    if (!lease) { sent.delete(snapshot.policy.appId); continue; }
    await sendInFull(bridge, { policy: snapshot.policy, principals: snapshot.principals, sequence: lease.sequence,
      issuedAt: lease.issuedAt, expiresAt: lease.expiresAt, reservedAt });
  }
}

/** The apps whose leases the UI renewed. */
async function renewLeases(bridge: Bridge, renewals: Array<{ snapshot: Snapshot; digest: string }>): Promise<Set<string>> {
  if (noRenewRoute === bridge.challenge) return new Set();
  const reservedAt = performance.now();
  const leases = await reserveProjectionLeases(renewals.map(({ snapshot: { policy } }) => ({
    installationId: policy.installationId, revision: policy.revision })));
  const body: AdmissionLeaseRenewal[] = [];
  for (const { snapshot: { policy }, digest } of renewals) {
    const lease = leases.find(l => l.installationId === policy.installationId && l.revision === policy.revision);
    if (lease) body.push({ appId: policy.appId, installationId: policy.installationId, revision: policy.revision, digest,
      sequence: lease.sequence, issuedAt: lease.issuedAt, expiresAt: lease.expiresAt });
  }
  if (!body.length) return new Set();
  const response = await fetch(`${bridge.base}${ADMISSION_RENEW_PATH}`, {
    method: 'POST', headers: bridge.headers, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5_000),
    body: JSON.stringify({ schemaVersion: 1, challenge: bridge.challenge, leases: body }),
  });
  if (response.status === 404 || response.status === 405) {
    noRenewRoute = bridge.challenge;
    return new Set();
  }
  if (!response.ok) throw new Error(`Lease renewal rejected (${response.status})`);
  const answer = await response.json() as { challenge?: unknown; renewed?: unknown };
  if (answer.challenge !== bridge.challenge || !Array.isArray(answer.renewed)) throw new Error('Lease renewal answer mismatch');
  const renewed = new Set(answer.renewed.filter((appId): appId is string => typeof appId === 'string'));
  for (const lease of body) {
    const last = sent.get(lease.appId);
    if (renewed.has(lease.appId) && last) last.leaseEndsAt = reservedAt + (lease.expiresAt - lease.issuedAt);
    else sent.delete(lease.appId);
  }
  return renewed;
}

/** One projection in full; acknowledged, or marked pending when the UI refused it. */
async function sendInFull(bridge: Bridge, reserved: Reserved): Promise<void> {
  const { policy, principals } = reserved;
  const payload: AdmissionProjection = {
    schemaVersion: 1, challenge: bridge.challenge, policy, principals, sequence: reserved.sequence,
    issuedAt: reserved.issuedAt, expiresAt: reserved.expiresAt,
  };
  sent.delete(policy.appId);
  try {
    const response = await fetch(`${bridge.base}/api/ui-bridge/admission`, {
      method: 'POST', headers: bridge.headers, body: JSON.stringify(payload), cache: 'no-store',
      redirect: 'error', signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`Projection rejected (${response.status})`);
    const ack = await response.json();
    if (ack.challenge !== bridge.challenge || ack.installationId !== policy.installationId
      || ack.revision !== policy.revision || ack.sequence !== payload.sequence) throw new Error('Projection acknowledgement mismatch');
    if (!Array.isArray(ack.mappings)) throw new Error('Missing principal mapping acknowledgement');
    const leaseEndsAt = reserved.reservedAt + (payload.expiresAt - payload.issuedAt);
    await acknowledgeProjection(policy.installationId, policy.revision, principals.map(p => p.id), ack.mappings);
    // The people as the UI applied them: each with the UI account it answered, or none. Once acknowledged, the mappings
    // are this side's too, so the next snapshot hashes the same and is only renewed.
    const accounts = new Map((ack.mappings as Array<{ identityId?: unknown; uiUserId?: unknown }>)
      .map(mapping => [mapping.identityId, mapping.uiUserId]));
    const applied = principals.map(principal => ({ ...principal,
      uiUserId: typeof accounts.get(principal.id) === 'string' ? accounts.get(principal.id) as string : null }));
    sent.set(policy.appId, { challenge: bridge.challenge, installationId: policy.installationId, revision: policy.revision,
      digest: admissionProjectionDigest(policy, applied), leaseEndsAt });
  } catch {
    await projectionPending(policy.installationId, policy.revision);
  }
}

/** Every app, each with its own reservation and request: for a YouEye ID that has no batched reads yet. */
async function reconcileOneByOne(bridge: Bridge): Promise<void> {
  for (const appId of await projectionApps()) {
    if (awaitsStartAdmission(appId)) continue;
    const reservedAt = performance.now();
    const reserved = await reserveProjection(appId);
    if (!reserved) continue;
    await sendInFull(bridge, { ...reserved, reservedAt });
  }
}

async function projectionAppsHere(): Promise<string[]> {
  await ensureIdentitySchema();
  return (await rows<{ app_id: string }>(`SELECT app_id FROM admission_policies ORDER BY app_id`)).map(row => row.app_id);
}

/** The app's snapshot with a lease on its revision; null when there is none (or the snapshot is stale). */
async function reserveProjectionHere(appId: string): Promise<{ policy: AdmissionPolicy; principals: AdmissionPrincipal[];
  sequence: number; issuedAt: number; expiresAt: number } | null> {
  const snapshot = await getAdmissionSnapshot(appId);
  const policy = snapshot?.policy;
  if (!isAdmissionPolicy(policy)) return null;
  // Reservation is conditional on the snapshot's revision. A stale load can
  // neither issue a new lease nor extend the revocation propagation window.
  const [reservation] = await rows<{ sequence: number; issued: number; expires: number }>(`
    UPDATE admission_outbox SET lease_sequence = lease_sequence + 1, lease_expires_at = now() + interval '60 seconds'
    WHERE installation_id = ${sql(policy.installationId)}::uuid AND revision = ${sql(policy.revision)}
    RETURNING lease_sequence AS sequence, floor(extract(epoch FROM now()) * 1000)::bigint AS issued,
      floor(extract(epoch FROM lease_expires_at) * 1000)::bigint AS expires`);
  if (!reservation) return null;
  return { policy, principals: snapshot!.principals, sequence: Number(reservation.sequence),
    issuedAt: Number(reservation.issued), expiresAt: Number(reservation.expires) };
}

/**
 * Leases for many apps in one statement, each conditional on its revision as reserveProjection's: an app whose revision
 * moved on since it was read gets none (and is sent at its new revision next round).
 */
async function reserveProjectionLeasesHere(wanted: Array<{ installationId: unknown; revision: unknown }>): Promise<Array<{
  installationId: string; revision: number; sequence: number; issuedAt: number; expiresAt: number }>> {
  if (!Array.isArray(wanted)) throw new Error('Lease reservations are a list');
  const valid = wanted.filter((item): item is { installationId: string; revision: number } =>
    isUuid(item?.installationId) && Number.isSafeInteger(item?.revision) && (item.revision as number) > 0);
  if (valid.length !== wanted.length) throw new Error('Invalid lease reservation');
  if (!valid.length) return [];
  const values = valid.map(item => `(${sql(item.installationId)}::uuid, ${sql(item.revision)}::bigint)`).join(', ');
  const reserved = await rows<{ installation_id: string; revision: number; sequence: number; issued: number; expires: number }>(`
    UPDATE admission_outbox o SET lease_sequence = o.lease_sequence + 1, lease_expires_at = now() + interval '60 seconds'
    FROM (VALUES ${values}) AS wanted(installation_id, revision)
    WHERE o.installation_id = wanted.installation_id AND o.revision = wanted.revision
    RETURNING o.installation_id::text AS installation_id, o.revision, o.lease_sequence AS sequence,
      floor(extract(epoch FROM now()) * 1000)::bigint AS issued,
      floor(extract(epoch FROM o.lease_expires_at) * 1000)::bigint AS expires`);
  return reserved.map(row => ({ installationId: row.installation_id, revision: Number(row.revision),
    sequence: Number(row.sequence), issuedAt: Number(row.issued), expiresAt: Number(row.expires) }));
}

/** The UI applied the revision: its principal mappings (never changed once bound) and the acknowledgement. */
async function acknowledgeProjectionHere(installationId: string, revision: number, principalIds: string[],
  mappings: Array<{ identityId?: unknown; uiUserId?: unknown }>): Promise<void> {
  for (const mapping of mappings) {
    if (!isUuid(mapping.identityId) || !isUuid(mapping.uiUserId)
      || !principalIds.includes(mapping.identityId)) throw new Error('Invalid principal mapping');
    // Written once, when the person is first mapped: a mapping already there is only read (every round sends it).
    let bound = await statementRows<{ ui_user_id: string }>(`
      inserted AS (
        INSERT INTO admission_ui_mappings (identity_id, ui_user_id)
        VALUES (${sql(mapping.identityId)}::uuid, ${sql(mapping.uiUserId)}::uuid)
        ON CONFLICT (identity_id) DO NOTHING RETURNING ui_user_id
      )`, `SELECT ui_user_id::text AS ui_user_id FROM inserted
      UNION ALL
      SELECT ui_user_id::text FROM admission_ui_mappings WHERE identity_id = ${sql(mapping.identityId)}::uuid`);
    // A mapping another round inserted at the same moment is not in this statement's snapshot: read it once more.
    if (!bound.length) {
      bound = await rows<{ ui_user_id: string }>(`SELECT ui_user_id::text AS ui_user_id FROM admission_ui_mappings
        WHERE identity_id = ${sql(mapping.identityId)}::uuid`);
    }
    if (!bound.length) throw new Error('Principal mapping was not saved');
    if (bound.some(row => row.ui_user_id !== mapping.uiUserId)) throw new Error('Immutable principal mapping conflict');
  }
  // Written only when it changes: an app already acknowledged at this revision, with no error, is left alone (the
  // projection sends every app every 20 s; only the lease, in reserveProjection, is renewed each time).
  const acknowledged = await statementRows<{ newly: boolean }>(`
    before AS (SELECT acknowledged_revision FROM admission_outbox
      WHERE installation_id = ${sql(installationId)}::uuid AND revision = ${sql(revision)}),
    changed AS (
      UPDATE admission_outbox o SET acknowledged_revision = ${sql(revision)}, last_error = NULL
      FROM before
      WHERE o.installation_id = ${sql(installationId)}::uuid AND o.revision = ${sql(revision)}
        AND (o.acknowledged_revision <> o.revision OR o.last_error IS NOT NULL)
      RETURNING before.acknowledged_revision <> o.revision AS newly
    )`, 'SELECT newly FROM changed');
  // Newly acknowledged: a "pending" answer forward auth keeps for this app would deny it for 10 s more. Forward auth
  // runs in YouEye ID, where this operation runs too, so its cache is this process's.
  if (acknowledged.some(row => row.newly)) dropPendingForwardAuthDecisions();
}

async function projectionPendingHere(installationId: string, revision: number): Promise<void> {
  // Once: a UI that stays away fails every round, and the row already says so (updated_at: since when).
  await rows(`UPDATE admission_outbox SET last_error = 'UI projection pending', updated_at = now()
    WHERE installation_id = ${sql(installationId)}::uuid AND revision = ${sql(revision)}
      AND last_error IS DISTINCT FROM 'UI projection pending'
    RETURNING installation_id`);
}

async function admissionReconciliationStateHere(appId?: string): Promise<'applied' | 'pending'> {
  await ensureIdentitySchema();
  const pending = await rows<{ app_id: string }>(`
    SELECT p.app_id FROM admission_outbox o JOIN admission_policies p USING (installation_id)
    WHERE o.acknowledged_revision <> o.revision ${appId ? `AND p.app_id = ${sql(appId)}` : ''}`);
  return pending.length ? 'pending' : 'applied';
}
export function startAdmissionProjectionLoop() {
  const run = () => void reconcileAdmissionProjections().catch(() => {
    console.warn('[admission] UI projection pending; unknown and expired leases deny locally');
  });
  run();
  return setInterval(run, 20_000);
}

// YouEye ID's internal API (lib/identity/internal-api.ts): the rows are YouEye ID's; the UI bridge is the Control Panel's.
export const admissionReconciliationState = identityOperation('admission.admissionReconciliationState', admissionReconciliationStateHere);
const projectionApps = identityOperation('admission.projectionApps', projectionAppsHere);
const reserveProjection = identityOperation('admission.reserveProjection', reserveProjectionHere);
const reserveProjectionLeases = identityOperation('admission.reserveProjectionLeases', reserveProjectionLeasesHere);
const acknowledgeProjection = identityOperation('admission.acknowledgeProjection', acknowledgeProjectionHere);
const projectionPending = identityOperation('admission.projectionPending', projectionPendingHere);

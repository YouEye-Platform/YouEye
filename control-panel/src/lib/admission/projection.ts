import { readFileSync } from 'node:fs';
import { getAdmissionSnapshot } from './store';
import { ensureIdentitySchema, identityRows as rows, identitySql as sql, identityStatementRows as statementRows }
  from '@/lib/identity/store';
import type { AdmissionPolicy, AdmissionPrincipal, AdmissionProjection } from '../../../../shared/admission';
import { identityOperation } from '@/lib/identity/internal-api';
import { reconcileAdmissionLogouts } from './logout';
import { isAdmissionPolicy, isUuid } from '../../../../shared/admission';
import { awaitsStartAdmission } from './start-pending';
import { dropPendingForwardAuthDecisions } from '../identity/forward-auth-cache';

function bridgeToken(): string | null {
  try { return readFileSync('/etc/youeye/ui-bridge-token', 'utf8').trim(); }
  catch { return process.env.UI_BRIDGE_TOKEN || null; }
}
let running: Promise<void> | null = null;
export async function reconcileAdmissionProjections(): Promise<void> {
  if (running) return running;
  running = reconcile();
  try { await running; } finally { running = null; }
}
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
  for (const appId of await projectionApps()) {
    // Not bound since this Control Panel started (busy or failing): it stays pending until it is.
    if (awaitsStartAdmission(appId)) continue;
    const reserved = await reserveProjection(appId);
    if (!reserved) continue;
    const { policy, principals } = reserved;
    const payload: AdmissionProjection = {
      schemaVersion: 1, challenge, policy, principals, sequence: reserved.sequence,
      issuedAt: reserved.issuedAt, expiresAt: reserved.expiresAt,
    };
    try {
      const response = await fetch(`${base}/api/ui-bridge/admission`, {
        method: 'POST', headers, body: JSON.stringify(payload), cache: 'no-store',
        redirect: 'error', signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) throw new Error(`Projection rejected (${response.status})`);
      const ack = await response.json();
      if (ack.challenge !== challenge || ack.installationId !== policy.installationId
        || ack.revision !== policy.revision || ack.sequence !== payload.sequence) throw new Error('Projection acknowledgement mismatch');
      if (!Array.isArray(ack.mappings)) throw new Error('Missing principal mapping acknowledgement');
      await acknowledgeProjection(policy.installationId, policy.revision, principals.map(p => p.id), ack.mappings);
    } catch {
      await projectionPending(policy.installationId, policy.revision);
    }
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
const acknowledgeProjection = identityOperation('admission.acknowledgeProjection', acknowledgeProjectionHere);
const projectionPending = identityOperation('admission.projectionPending', projectionPendingHere);

import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { db, ensureSchema } from '@/db';
import { admissionProjections, users } from '@/db/schema';
import { eq, sql } from 'drizzle-orm';
import { AdmissionLeaseStore, type AdmissionDecision, type AdmissionProjection } from '../../../../shared/admission';

// Route bundles share one authority per process. Nothing is restored as an
// active lease from disk; CP must push against this boot's challenge.
const runtime = globalThis as typeof globalThis & { youeyeAdmissionLeases?: AdmissionLeaseStore };
export const admissionLeases = runtime.youeyeAdmissionLeases ??=
  new AdmissionLeaseStore(randomUUID(), () => performance.now());

export function evaluateLocalAdmission(appId: string, identityUserId: string): AdmissionDecision {
  return admissionLeases.evaluate(appId, identityUserId);
}
export async function evaluateUiUserAdmission(appId: string, uiUserId: string): Promise<AdmissionDecision> {
  await ensureSchema();
  const [user] = await db.select({ identityId: users.identityId }).from(users).where(eq(users.id, uiUserId)).limit(1);
  return evaluateLocalAdmission(appId, user?.identityId ?? '');
}

/** The lease fields of a projection: renewed every round, so they alone never rewrite the stored receipt. */
const LEASE_FIELDS = sql.raw(`ARRAY['challenge','sequence','issuedAt','expiresAt']`);
const projectionChanged = sql`${admissionProjections.installationId} IS DISTINCT FROM excluded.installation_id
  OR ${admissionProjections.revision} IS DISTINCT FROM excluded.revision
  OR (${admissionProjections.snapshot} - ${LEASE_FIELDS}) IS DISTINCT FROM (excluded.snapshot - ${LEASE_FIELDS})`;

/**
 * Keeps the durable receipt of an applied projection. It is rewritten only when the projection changed (installation,
 * revision, policy or people): the Control Panel renews every app's lease every 20 s, and the lease (challenge,
 * sequence, times) lives in this process's memory (admissionLeases), never read back from this row.
 */
export async function saveProjectionReceipt(payload: AdmissionProjection): Promise<void> {
  await db.insert(admissionProjections).values({
    appId: payload.policy.appId, installationId: payload.policy.installationId,
    revision: String(payload.policy.revision), snapshot: payload,
  }).onConflictDoUpdate({ target: admissionProjections.appId, set: {
    installationId: payload.policy.installationId, revision: String(payload.policy.revision), snapshot: payload,
  }, setWhere: projectionChanged });
}

/**
 * The digest of an admission projection's content (policy and people), for lease renewals (AdmissionLeaseStore.renew):
 * the Control Panel renews a lease only while the content it last sent in full is unchanged, and the UI only while it
 * holds that same content. Server side only (node:crypto); shared/admission.ts stays free of it for the browser.
 */
import { createHash } from 'node:crypto';
import type { AdmissionPolicy, AdmissionPrincipal } from './admission';

/** The UI's route for lease renewals (the Control Panel's admission projection). */
export const ADMISSION_RENEW_PATH = '/api/ui-bridge/admission/renew';

/** sha256 of the canonical JSON of the policy and the people (keys sorted, people by id). */
export function admissionProjectionDigest(policy: AdmissionPolicy, principals: readonly AdmissionPrincipal[]): string {
  const people = [...principals].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return createHash('sha256').update(canonicalJson({ policy, principals: people })).digest('hex');
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(item => item === undefined ? 'null' : canonicalJson(item)).join(',')}]`;
  const entries = Object.keys(value as Record<string, unknown>).sort()
    .filter(key => (value as Record<string, unknown>)[key] !== undefined)
    .map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`);
  return `{${entries.join(',')}}`;
}

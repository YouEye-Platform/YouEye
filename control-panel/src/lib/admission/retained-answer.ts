import type { AdmissionPolicy, AdmissionPrincipal } from '../../../../shared/admission';
import type { InstallMetadata } from '../market/types';
import type { SessionPayload } from '@/lib/auth/session';

/**
 * Who may adopt an app's retained data: the active owner of its kept policy, the actor the install
 * resolves (`admissionAdministrator`: the signed-in administrator, or the appliance owner for a CLI or PAM session),
 * among the principals of the same snapshot the install checks (`prepareRetainedAdoption`). One rule, so the CLI and
 * the Market dialog get the same answer from `GET /api/market/app/<id>/retained` as from the install.
 */
export function isActiveRetainedOwner(
  policy: Pick<AdmissionPolicy, 'ownerId'> | null | undefined, principals: AdmissionPrincipal[], actorId: string | null,
): boolean {
  const actor = actorId ? principals.find((principal) => principal.id === actorId) : undefined;
  return Boolean(policy && actor && policy.ownerId === actor.id && actor.active && !actor.deleted);
}

export const RETAINED_ADOPTION_MESSAGE = 'Retained data belongs to its original data owners. '
  + 'Only the active app owner can explicitly adopt the original app version.';

export interface RetainedAnswerDeps {
  retained(appId: string): Promise<InstallMetadata | null>;
  snapshot(appId: string): Promise<{ policy: AdmissionPolicy; principals: AdmissionPrincipal[] } | null>;
  administrator(session: SessionPayload): Promise<string | null>;
}

async function serverDeps(): Promise<RetainedAnswerDeps> {
  const [{ readRetainedInstallMetadata }, { getAdmissionSnapshot }, { admissionAdministrator }] = await Promise.all([
    import('@/lib/market/metadata'), import('./store'), import('./management'),
  ]);
  return { retained: readRetainedInstallMetadata, snapshot: getAdmissionSnapshot, administrator: admissionAdministrator };
}

/** The retained route's answer for an administrator's session. */
export async function retainedDataAnswer(appId: string, session: SessionPayload, deps?: RetainedAnswerDeps) {
  const use = deps ?? await serverDeps();
  const retained = await use.retained(appId);
  const snapshot = await use.snapshot(appId);
  const policy = snapshot?.policy ?? null;
  // A reinstall keeps the policy an earlier install left (retained data or not): the install dialog's
  // "Only <site> users" switch starts from it, so leaving the switch alone keeps it.
  // Its mode lets the dialog say who keeps access; the dialog's household choice is hidden then.
  const existingAccess = policy ? { publicAccess: policy.publicAccess === true, mode: policy.mode } : null;
  if (!retained) return { retained: false as const, existingAccess };
  const actorId = await use.administrator(session);
  // The ports the kept record had open: the dialog starts from them, as the reinstall does where nothing is chosen.
  const ports = (Array.isArray(retained.ports) ? retained.ports : []).map(({ name, container, protocol, host, source }) =>
    ({ name, container, protocol, host, source }));
  return {
    retained: true as const, version: retained.installedVersion, existingAccess, ports,
    canAdopt: policy?.state === 'retained' && policy.installationId === retained.installationId
      && isActiveRetainedOwner(policy, snapshot?.principals ?? [], actorId)
      && retained.retainedRoots?.state === 'ready',
    message: RETAINED_ADOPTION_MESSAGE,
  };
}

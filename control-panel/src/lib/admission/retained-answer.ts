import { incompleteDataMessage } from '../market/missing-data';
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
  /** Whether the kept policy is an "everyone" nobody chose (`unchosenEveryone`). */
  unchosen(appId: string): Promise<boolean>;
  /** The names of people and groups, as Access settings show them. */
  names(appId: string): Promise<{ users: Array<{ id: string; label: string; active?: boolean }>; groups: Array<{ id: string; label: string }> }>;
}

async function serverDeps(): Promise<RetainedAnswerDeps> {
  const [{ readRetainedInstallMetadata }, { getAdmissionSnapshot, unchosenEveryone }, { admissionAdministrator, admissionManagementData }] = await Promise.all([
    import('@/lib/market/metadata'), import('./store'), import('./management'),
  ]);
  return { retained: readRetainedInstallMetadata, snapshot: getAdmissionSnapshot, administrator: admissionAdministrator,
    unchosen: unchosenEveryone, names: admissionManagementData };
}

/**
 * What the reinstall dialog says about a kept policy: its mode, whether an install with YouEye sign-in makes it
 * "Only me" (an "everyone" nobody chose), and the people or groups it names, by name (an id no longer known is left
 * out). Null unless the app was removed keeping its data: any other record starts over with this install, so the
 * dialog offers its own choice.
 */
async function keptAccess(appId: string, policy: AdmissionPolicy | null, use: RetainedAnswerDeps) {
  if (policy?.state !== 'retained') return null;
  const base = { publicAccess: policy.publicAccess === true, mode: policy.mode };
  if (policy.mode === 'all_users') return { ...base, onlyMeAtInstall: await use.unchosen(appId) };
  if (policy.mode !== 'users' && policy.mode !== 'groups') return base;
  const known = await use.names(appId);
  // A deactivated person cannot sign in, so is not listed as keeping access.
  const list: Array<{ id: string; label: string }> = policy.mode === 'users'
    ? known.users.filter((user) => user.active !== false) : known.groups;
  const ids = policy.mode === 'users' ? policy.userIds : policy.groupIds;
  return { ...base, people: ids.flatMap((id) => list.filter((entry) => entry.id === id).map((entry) => entry.label)) };
}

/** The retained route's answer for an administrator's session. */
export async function retainedDataAnswer(appId: string, session: SessionPayload, deps?: RetainedAnswerDeps) {
  const use = deps ?? await serverDeps();
  const retained = await use.retained(appId);
  const snapshot = await use.snapshot(appId);
  const policy = snapshot?.policy ?? null;
  // A reinstall over kept data keeps its policy: the install dialog's
  // "Only <site> users" switch starts from it, so leaving the switch alone keeps it.
  // Its mode lets the dialog say who keeps access; the dialog's household choice is hidden then.
  const existingAccess = await keptAccess(appId, policy, use);
  if (!retained) return { retained: false as const, existingAccess };
  if (retained.missingData) return {
    retained: true as const, canAdopt: false, existingAccess, missingData: retained.missingData,
    message: incompleteDataMessage(appId, retained.missingData),
  };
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

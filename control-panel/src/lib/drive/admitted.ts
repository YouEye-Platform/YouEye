import { evaluateAdmission, type AdmissionPolicy, type AdmissionPrincipal } from '../../../../shared/admission';

/**
 * Who each app admits (YouEye ID ids), by its policy and the people as YouEye ID has them now: Drive's config and the
 * door for apps' own files go by it. A policy the dashboard has not acknowledged yet counts as it is (every policy is
 * unacknowledged for a moment after a change of anyone, and after a Control Panel start): someone taken out goes at
 * once, and everyone else keeps the app and what they have open in it. A stopped app's own policy is `pending`: it
 * admits nobody until it starts again.
 */
export function admittedByApp(
  snapshots: ReadonlyArray<{ policy: AdmissionPolicy; principals: readonly AdmissionPrincipal[] }>,
): Map<string, string[]> {
  return new Map(snapshots.map(({ policy, principals }) => [policy.appId,
    principals.filter(principal => evaluateAdmission(policy, principal).allowed).map(principal => principal.id)]));
}

/** The same for now; it throws while YouEye ID can't say. */
export async function admittedNow(): Promise<Map<string, string[]>> {
  return admittedByApp(await (await import('@/lib/admission/store')).getAdmissionSnapshots());
}

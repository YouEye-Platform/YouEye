import type { AdmissionLeaseStore } from '../../../../shared/admission';

/**
 * The renewals a dashboard grants (the renew route): a lease of a projection it holds unchanged
 * (`AdmissionLeaseStore.renew`) whose people still have the dashboard accounts it was applied with and no deletion
 * recorded since; the full route maps accounts and checks deletions every time it applies. A person who signed in for
 * the first time, an account removed or made again, or an identity deleted meanwhile: not renewed, so the Control Panel
 * sends that app in full, which maps the accounts again or refuses.
 */
export function grantRenewals(
  store: AdmissionLeaseStore,
  challenge: unknown,
  leases: unknown[],
  accounts: Array<{ id: string; identityId: string | null }>,
  deletedIdentities: Iterable<string>,
): string[] {
  const accountOf = new Map<string, string>();
  for (const account of accounts) if (account.identityId) accountOf.set(account.identityId, account.id);
  const deleted = new Set(deletedIdentities);
  const renewed: string[] = [];
  for (const lease of leases) {
    const appId = (lease as { appId?: unknown } | null)?.appId;
    if (typeof appId !== 'string') continue;
    const held = store.snapshot(appId);
    if (!held || held.principals.some(principal => (accountOf.get(principal.id) ?? null) !== principal.uiUserId
      || (!principal.deleted && deleted.has(principal.id)))) continue;
    if (store.renew(challenge, lease)) renewed.push(appId);
  }
  return renewed;
}

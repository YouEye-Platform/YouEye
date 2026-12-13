import { readInstalledAppManifest } from './frozen-manifest';
import { updateForwardAuthEnabled } from './installed-apps';
import { readInstallMetadata, saveInstallMetadata } from './metadata';
import { gateOnlyReason, youeyeSignInOn, type GateOnlyReason } from './public-access';
import { OFFICIAL_MARKET_SOURCE_ID, sourceTakesPublicAccess } from './source';
import { withAppLifecycle } from './update-admission';
import { appHosts } from './app-routes';
import { isGateBypassList, type GateBypassEntry } from '@/lib/admission/gate-bypass';

/**
 * The installed side of the "Only <site> users" switch: why an installed app must stay for users only
 * (from its frozen manifest and the source it was installed from), and the install record's `forwardAuthEnabled`,
 * written with every change of the switch for older readers.
 */
export async function installedGateOnlyReason(appId: string): Promise<GateOnlyReason | null> {
  const metadata = await readInstallMetadata(appId);
  if (!metadata) return null;
  // Without a readable model the lock cannot be decided: refuse opening (the safe side).
  const manifest = await readInstalledAppManifest(appId).catch(() => null);
  if (!manifest) return 'no-sign-in';
  return gateOnlyReason(manifest, sourceTakesPublicAccess(metadata.sourceId ?? OFFICIAL_MARKET_SOURCE_ID), youeyeSignInOn(metadata));
}

/**
 * What the Access settings say next to the switch: the lock, the app's address, whether YouEye ID signs in, and the
 * paths the gate lets through on the app's own key (the install record's list, as forward auth has it).
 */
export async function installedAccessFacts(appId: string): Promise<{
  gateOnly: GateOnlyReason | null; host: string | null; hosts: string[]; youEyeSignIn: boolean; siteName: string;
  gateBypass: GateBypassEntry[];
  /** The app offers "Sign in with YouEye (its own login off)": whether it is on. Null when the app has no such choice. */
  youeyeSignInOnly: { on: boolean } | null;
}> {
  const metadata = await readInstallMetadata(appId);
  const { getPlatformContext } = await import('./platform-env');
  const siteName = await getPlatformContext().then((context) => context.siteName || 'YouEye', () => 'YouEye');
  return {
    gateOnly: await installedGateOnlyReason(appId),
    host: metadata?.subdomain && metadata.domain ? `${metadata.subdomain}.${metadata.domain}` : null,
    // Every web address of the app (its own and its other ones, `routes:`): the switch applies to all of them.
    hosts: metadata ? appHosts(metadata) : [],
    youEyeSignIn: Boolean(metadata?.enableSSO),
    siteName,
    gateBypass: isGateBypassList(metadata?.gateBypass) ? metadata.gateBypass : [],
    youeyeSignInOnly: metadata?.gateBypass?.length ? { on: youeyeSignInOn(metadata) } : null,
  };
}

/**
 * Dual-write after the policy changed: the record's `forwardAuthEnabled` is "only users" for apps without their own
 * YouEye ID login, as an install writes it. Apps with their own login keep their old optional-gate flag (the
 * independent copy and the sign-in switch read it with that meaning). Returns whether the record changed.
 */
export async function recordOnlyUsers(appId: string, onlyUsers: boolean): Promise<boolean> {
  return withAppLifecycle(appId, async () => {
    const metadata = await readInstallMetadata(appId);
    if (!metadata || metadata.enableSSO || metadata.selectedIntegrations?.includes('youeye-id')) return false;
    if (metadata.forwardAuthEnabled === onlyUsers && metadata.protectWithAccountLogin === onlyUsers) return false;
    metadata.forwardAuthEnabled = onlyUsers;
    metadata.protectWithAccountLogin = onlyUsers;
    await saveInstallMetadata(metadata);
    await updateForwardAuthEnabled(appId, onlyUsers);
    return true;
  });
}

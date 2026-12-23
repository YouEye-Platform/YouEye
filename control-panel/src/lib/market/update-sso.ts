/**
 * An app update and the app's YouEye ID client. A release that adds, changes or drops `sso.backchannel_logout` gives
 * an installed app's client the new back-channel logout URI (or none), so signing out of YouEye ID reaches the app
 * without a reinstall. One journaled step; a rollback writes the URI the client had before (the recovery plan holds it).
 */
import type { AppManifest, InstallMetadata } from './types';

/** The journal step that set the client's back-channel logout URI during an update. */
export const SSO_BACKCHANNEL_STEP = 'set-sso-backchannel-logout';

/** The client, its URI and its issuer kind before the update, kept in the recovery plan. */
export interface SsoBackchannelBefore {
  clientId: string;
  uri: string | null;
  /** `identity_clients.public_issuer` (update-sign-in.ts `set-sso-issuer`); absent in plans written before it. */
  publicIssuer?: boolean;
}

export interface BackchannelLogoutChange extends SsoBackchannelBefore {
  /** The URI the new release gives the client; null drops it. */
  next: string | null;
}

/** The URI a release registers for an installed app, as at install (`engine.ts`) and sign-in (`sign-in.ts`). */
export function releaseBackchannelLogoutUri(
  manifest: Pick<AppManifest, 'sso'>,
  meta: Pick<InstallMetadata, 'subdomain' | 'domain'>,
): string | null {
  const path = manifest.sso?.backchannel_logout_path;
  return path ? `https://${meta.subdomain}.${meta.domain}${path}` : null;
}

export interface UpdateSsoIO {
  client(clientId: string): Promise<{ backchannel_logout_uri: string | null; public_issuer?: boolean } | null>;
  set(clientId: string, uri: string | null): Promise<void>;
  /** Writes the old value back as it was, unchecked: it is what the client had. */
  restore(clientId: string, uri: string | null): Promise<void>;
}

const runtimeIO: UpdateSsoIO = {
  client: async (clientId) => (await import('@/lib/identity/store')).getClient(clientId),
  set: async (clientId, uri) => (await import('@/lib/identity/provider')).setOAuthClientBackchannelLogout(clientId, uri),
  restore: async (clientId, uri) => (await import('@/lib/identity/store')).setClientBackchannelLogoutUri(clientId, uri),
};

/**
 * The app's YouEye ID client and its URI now; null when the app has none (sign-in off, or never set up): such an app
 * gets the release's URI when sign-in is turned on (`sign-in.ts`).
 */
export async function ssoBackchannelBefore(
  meta: Pick<InstallMetadata, 'enableSSO' | 'ssoClientId' | 'ssoSlug'>,
  io: Pick<UpdateSsoIO, 'client'> = runtimeIO,
): Promise<SsoBackchannelBefore | null> {
  const clientId = meta.ssoClientId || meta.ssoSlug;
  if (!meta.enableSSO || !clientId) return null;
  const client = await io.client(clientId);
  return client ? { clientId, uri: client.backchannel_logout_uri ?? null, publicIssuer: client.public_issuer === true } : null;
}

/** What the update changes on the client, or null when the release gives the URI it has (or the app has no client). */
export function backchannelLogoutChange(
  before: SsoBackchannelBefore | null,
  manifest: Pick<AppManifest, 'sso'>,
  meta: Pick<InstallMetadata, 'subdomain' | 'domain'>,
): BackchannelLogoutChange | null {
  if (!before) return null;
  const next = releaseBackchannelLogoutUri(manifest, meta);
  return next === before.uri ? null : { clientId: before.clientId, uri: before.uri, next };
}

export async function applyBackchannelLogoutChange(change: BackchannelLogoutChange, io: UpdateSsoIO = runtimeIO): Promise<void> {
  await io.set(change.clientId, change.next);
}

/**
 * Rollback: when the update's journal names the step (done or only intended), the client gets its URI from before.
 * Plans written before this release have no `before` and never held the step.
 */
export async function restoreBackchannelLogout(
  record: { steps: ReadonlyArray<{ id?: string }> },
  before: SsoBackchannelBefore | null | undefined,
  io: Pick<UpdateSsoIO, 'client' | 'restore'> = runtimeIO,
): Promise<boolean> {
  if (!before || !record.steps.some((step) => step.id === SSO_BACKCHANNEL_STEP)) return false;
  // A client removed meanwhile (sign-in turned off) stays removed.
  const client = await io.client(before.clientId);
  if (!client || client.backchannel_logout_uri === before.uri) return false;
  await io.restore(before.clientId, before.uri);
  const restored = await io.client(before.clientId);
  if (restored && restored.backchannel_logout_uri !== before.uri) throw new Error('The previous back-channel logout address did not persist');
  return true;
}

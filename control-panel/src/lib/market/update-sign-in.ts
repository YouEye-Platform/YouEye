/**
 * An app update and YouEye ID sign-in the new release asks for.
 *
 * - A release that adds `sso:` to an app installed without it (its sign-in needs no `setup/sso.yaml`) gives the app
 *   its client as an install with sign-in does: the client and its admission binding (`create-sso-client`), the box's
 *   CA bundle mounted read-only with the CA variables (`stage-identity-trust`, `attach-identity-trust`), and the
 *   identity doorway and egress rule (`open-identity-path`). Journaled steps; a rollback removes the client (and with
 *   it the binding), a bundle this update staged, and the identity doorway with the egress rule as it was (the app had
 *   no sign-in); the restored containers have their old devices. An app whose sign-in needs a setup file keeps it
 *   off: the owner turns it on in Settings → Apps, as before.
 * - A release that sets or clears `sso.public_issuer` changes the issuer kind of the app's existing client
 *   (`set-sso-issuer`); a rollback writes the old kind back.
 */
import type { AppManifest, InstallMetadata } from './types';
import type { SsoClient } from './setup-context';

export const SSO_CLIENT_STEP = 'create-sso-client';
export const IDENTITY_TRUST_STEP = 'stage-identity-trust';
export const ATTACH_IDENTITY_TRUST_STEP = 'attach-identity-trust';
export const OPEN_IDENTITY_PATH_STEP = 'open-identity-path';
export const SSO_ISSUER_STEP = 'set-sso-issuer';

/** The read-only mount of the box's CA bundle an update adds to each OCI container (the install names it `volume<n>`). */
export const TRUST_DEVICE = 'youeye-trust';
/** The variables an install points at the bundle in an app that signs in with YouEye ID, unless the manifest sets them. */
export const TRUST_VARIABLES = ['SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE', 'NODE_EXTRA_CA_CERTS'] as const;

/** The client id of an app's YouEye ID client: the same at install (`engine.ts`) and at the sign-in switch. */
export function appClientId(appId: string): string {
  return `youeye-app-${appId}`;
}

/**
 * Whether the update gives the app sign-in: the release adds `sso:` (the installed one had none), the app has no
 * client, and its sign-in needs no setup file (one that does stays off until the owner turns it on).
 */
export function updateAddsSignIn(
  old: Pick<AppManifest, 'sso'>,
  target: Pick<AppManifest, 'sso' | 'setups'>,
  meta: Pick<InstallMetadata, 'enableSSO'>,
): boolean {
  return !old.sso && Boolean(target.sso) && !meta.enableSSO && !target.setups.some((setup) => setup.for === 'sso');
}

export interface IssuerKindChange { clientId: string; before: boolean; next: boolean }

/**
 * The issuer kind the release gives the app's existing client, or null when it keeps the kind it has (or the app has
 * no client). `before`: the client as the preflight read it (`ssoBackchannelBefore`); a plan without `publicIssuer`
 * (written before the field) never changes it. Nor does an app whose sign-in a setup file configures: the update
 * does not run that file again, so the app would keep the old issuer in its own settings; it gets the new kind when
 * its sign-in is turned off and on again (`sign-in.ts`).
 */
export function issuerKindChange(
  before: { clientId: string; publicIssuer?: boolean } | null | undefined,
  target: Pick<AppManifest, 'sso' | 'setups'>,
): IssuerKindChange | null {
  if (!before || before.publicIssuer === undefined || !target.sso) return null;
  if ((target.setups ?? []).some((setup) => setup.for === 'sso')) return null;
  const next = target.sso.public_issuer === true;
  return next === before.publicIssuer ? null : { clientId: before.clientId, before: before.publicIssuer, next };
}

export interface UpdateSignInIO {
  client(clientId: string): Promise<{ client_secret?: string | null; public_issuer?: boolean } | null>;
  createClient(input: Parameters<typeof import('@/lib/identity/provider').createOAuthClient>[0]): Promise<{ clientId: string; clientSecret: string }>;
  removeClient(clientId: string): Promise<void>;
  bindAdmission(input: { appId: string; clientId: string; host: string }): Promise<void>;
  setPublicIssuer(clientId: string, publicIssuer: boolean): Promise<void>;
  /** Whether the app has a staged CA bundle (`/var/lib/youeye/apps/<id>/trust/ca-bundle.crt`). */
  trustStaged(appId: string): Promise<boolean>;
  stageTrust(appId: string): Promise<{ containerPath: string }>;
  removeTrust(appId: string): Promise<void>;
  /** Adds the bundle's read-only mount to a stopped container (`TRUST_DEVICE`), unless it has one. */
  attachTrust(containerName: string, appId: string): Promise<void>;
  /** The identity doorway on the app's gateway and the egress rule that lets `containerNames` reach it. */
  openIdentityPath(manifest: AppManifest, meta: InstallMetadata, containerNames: readonly string[]): Promise<void>;
  /**
   * Rollback of `openIdentityPath`: the app's identity doorway goes, and its egress rule is written again from the
   * install record from before the update (`before`, the recovery plan's), without the path to YouEye ID. The rule is
   * the ACL every container's NIC names already, so no container is read (the old ones may not be back yet).
   */
  closeIdentityPath(appId: string, before: InstallMetadata): Promise<void>;
}

export const updateSignInIO: UpdateSignInIO = {
  client: async (clientId) => (await import('@/lib/identity/store')).getClient(clientId),
  createClient: async (input) => (await import('@/lib/identity/provider')).createOAuthClient(input),
  removeClient: async (clientId) => (await import('@/lib/identity/provider')).removeOAuthClient(clientId),
  bindAdmission: async ({ appId, clientId, host }) => {
    const { ensureAppAdmission } = await import('@/lib/admission/store');
    await ensureAppAdmission({ appId, clientId, installed: true, routes: [{ host }] });
  },
  setPublicIssuer: async (clientId, publicIssuer) => (await import('@/lib/identity/store')).setClientPublicIssuer(clientId, publicIssuer),
  trustStaged: async (appId) => {
    const [{ access }, { caddyTrustAppDirectory }] = await Promise.all([import('fs/promises'), import('./caddy-ca')]);
    try {
      await access(`${caddyTrustAppDirectory(appId)}/trust/ca-bundle.crt`);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  },
  stageTrust: async (appId) => (await import('./caddy-ca')).stageCaddyTrustBundle(appId),
  removeTrust: async (appId) => (await import('./caddy-ca')).removeCaddyTrustBundle(appId),
  attachTrust: async (containerName, appId) => {
    const [{ incusRequest }, { waitForIncusOperation }, { caddyTrustAppDirectory, isManagedTrustMount }] = await Promise.all([
      import('@/lib/incus/server'), import('@/lib/incus/operations'), import('./caddy-ca')]);
    const path = `/1.0/instances/${encodeURIComponent(containerName)}`;
    const current = await incusRequest<{ devices?: Record<string, Record<string, string>> } & Record<string, unknown>>('GET', path);
    if (current.type === 'error' || !current.metadata) throw new Error(`${containerName} could not be read: ${current.error || 'Incus refused'}`);
    const devices = current.metadata.devices ?? {};
    if (Object.values(devices).some((device) => isManagedTrustMount(appId, device))) return;
    if (devices[TRUST_DEVICE]) throw new Error(`${containerName} has a device named ${TRUST_DEVICE} that YouEye did not make`);
    const put = await incusRequest('PUT', path, { ...current.metadata, devices: { ...devices, [TRUST_DEVICE]: {
      type: 'disk', source: `${caddyTrustAppDirectory(appId)}/trust`, path: '/etc/youeye/trust', readonly: 'true', shift: 'true',
    } } });
    await waitForIncusOperation(put, 60, `Mount the box's CA bundle in ${containerName}`);
  },
  openIdentityPath: async (manifest, meta, containerNames) => {
    const network = await import('@/lib/incus/app-network');
    const needsSharedDb = manifest.database?.mode === 'shared';
    const needsAI = Boolean(meta.aiConnection);
    await network.addSystemProxyDevices(meta.appId, await network.getSystemServices({ needsSharedDb, needsSSO: true, needsAI }));
    await network.applyAppEgressAcl(meta.appId, [...containerNames], { needsSharedDb, needsSSO: true, needsAI, ...network.appReachOf(meta) });
  },
  closeIdentityPath: async (appId, before) => {
    const network = await import('@/lib/incus/app-network');
    await network.removeSystemProxyServiceDevices(appId, ['identity-proxy']);
    // The app had no sign-in before this update (the step runs only then): its rule as that record says, without it.
    await network.prepareAppEgressAcl(appId, { ...network.appEgressOptionsOf(before), needsSSO: false });
  },
};

function oauthScopes(manifest: AppManifest): string[] {
  const scopes = new Set(['openid', 'profile', 'email', 'groups']);
  if (manifest.sso?.role_claim) scopes.add(manifest.sso.role_claim.claim);
  return [...scopes];
}

/**
 * The app's new client, as an install with sign-in makes it (`engine.ts`), and its admission binding (without it
 * YouEye ID refuses every sign-in to the app). The caller checks that no client of that id exists before the journal
 * names this step (its rollback removes the client). A binding that fails removes the client again.
 */
export async function createUpdateSsoClient(
  manifest: AppManifest,
  meta: Pick<InstallMetadata, 'appId' | 'subdomain' | 'domain'>,
  resolveCallback: (callback: string) => string,
  io: UpdateSignInIO = updateSignInIO,
): Promise<SsoClient> {
  const sso = manifest.sso;
  if (!sso) throw new Error('The release has no YouEye ID sign-in');
  const slug = appClientId(meta.appId);
  const appUrl = `https://${meta.subdomain}.${meta.domain}`;
  const redirectUris = [sso.callback_path, ...sso.additional_callbacks].map((callback) =>
    callback.startsWith('/') ? `${appUrl}${resolveCallback(callback)}` : callback);
  const created = await io.createClient({
    clientId: slug,
    name: manifest.metadata.name,
    redirectUris,
    postLogoutRedirectUris: [`https://${meta.domain}/`, `${appUrl}/`],
    backchannelLogoutUri: sso.backchannel_logout_path ? `${appUrl}${sso.backchannel_logout_path}` : undefined,
    scopes: oauthScopes(manifest),
    roleClaim: sso.role_claim ?? null,
    publicIssuer: sso.public_issuer === true,
  });
  try {
    await io.bindAdmission({ appId: meta.appId, clientId: created.clientId, host: `${meta.subdomain}.${meta.domain}`.toLowerCase() });
  } catch (error) {
    await io.removeClient(created.clientId).catch(() => undefined);
    throw error;
  }
  return { clientId: created.clientId, clientSecret: created.clientSecret, slug, callbackUrl: redirectUris[0] };
}

/** Stages the box's CA bundle for the app. The caller runs it only when none is staged (this step's rollback removes it). */
export async function stageUpdateTrust(appId: string, io: UpdateSignInIO = updateSignInIO): Promise<{ containerPath: string }> {
  return io.stageTrust(appId);
}

export async function attachUpdateTrust(appId: string, containerNames: readonly string[], io: UpdateSignInIO = updateSignInIO): Promise<void> {
  for (const name of containerNames) await io.attachTrust(name, appId);
}

export async function openUpdateIdentityPath(manifest: AppManifest, meta: InstallMetadata, containerNames: readonly string[],
  io: UpdateSignInIO = updateSignInIO): Promise<void> {
  await io.openIdentityPath(manifest, meta, containerNames);
}

export async function applyIssuerKindChange(change: IssuerKindChange, io: UpdateSignInIO = updateSignInIO): Promise<void> {
  await io.setPublicIssuer(change.clientId, change.next);
}

/**
 * The CA variables an install gives an app that signs in with YouEye ID (`engine.ts`), on a container's environment:
 * each one the manifest does not set itself points at the mounted bundle.
 */
export function withTrustVariables(env: Record<string, string>, declared: Iterable<string>, containerPath: string): Record<string, string> {
  const own = new Set(declared);
  const next = { ...env };
  for (const key of TRUST_VARIABLES) {
    if (own.has(key) && next[key]) continue;
    next[key] = containerPath;
  }
  return next;
}

/**
 * Rollback: what this update's journal names (done or only intended) is undone. The client goes (and its admission
 * binding with it), a bundle this update staged goes, the identity doorway goes and the egress rule loses it, a client
 * whose issuer kind it changed gets the old kind back.
 * Each part runs independently. The caller must retain the recovery set if any part fails.
 */
export async function restoreUpdateSignIn(
  record: { appId: string; steps: ReadonlyArray<{ id?: string }> },
  before: { clientId: string; publicIssuer?: boolean } | null | undefined,
  metadataBefore: InstallMetadata | null | undefined,
  io: UpdateSignInIO = updateSignInIO,
): Promise<{ undone: string[]; failed: string[] }> {
  const named = new Set(record.steps.map((step) => step.id));
  const undone: string[] = [];
  const failed: string[] = [];
  const part = async (name: string, work: () => Promise<boolean>) => {
    try {
      if (await work()) undone.push(name);
    } catch (error) {
      failed.push(name);
      console.warn(`[app-update] ${record.appId}: could not undo ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  if (named.has(SSO_CLIENT_STEP)) {
    await part('the YouEye ID client', async () => {
      const clientId = appClientId(record.appId);
      if (!await io.client(clientId)) return false;
      // This single delete also drops the admission binding via its foreign key.
      await io.removeClient(clientId);
      if (await io.client(clientId)) throw new Error('the client is still present after removal');
      return true;
    });
  }
  if (named.has(IDENTITY_TRUST_STEP)) {
    await part('the CA bundle', async () => { await io.removeTrust(record.appId); return true; });
  }
  if (named.has(OPEN_IDENTITY_PATH_STEP)) {
    await part('the identity doorway', async () => {
      if (!metadataBefore) throw new Error('the recovery plan has no install record to write the egress rule from');
      await io.closeIdentityPath(record.appId, metadataBefore);
      return true;
    });
  }
  if (named.has(SSO_ISSUER_STEP)) {
    await part('the issuer kind', async () => {
      if (!before || before.publicIssuer === undefined) throw new Error('the recovery plan has no previous issuer kind');
      // A client removed meanwhile (sign-in turned off) stays removed.
      const client = await io.client(before.clientId);
      if (!client || client.public_issuer === before.publicIssuer) return false;
      await io.setPublicIssuer(before.clientId, before.publicIssuer);
      const restored = await io.client(before.clientId);
      if (restored && restored.public_issuer !== before.publicIssuer) throw new Error('the previous issuer kind did not persist');
      return true;
    });
  }
  return { undone, failed };
}

import { randomBytes } from 'crypto';
import { getIdentityConfig } from './config';
import { effectiveIdentityName } from './name';
import {
  createIdentityUser,
  deleteIdentityUser,
  ensureClient,
  getClient,
  getUserById,
  listIdentityUsers,
  removeClient,
  setClientBackchannelLogoutUri,
  updateIdentityUser,
  identityDispositionError,
  isPersonRemoved,
  type IdentityRoleClaim,
  type IdentityUser,
} from './store';
import { addForwardAuthToRoute, removeForwardAuthFromRoute, resolveCaddyUpstreamDial } from '@/lib/caddy/client';
import { settingsService } from '@/lib/settings';
import { afterIdentityChange } from '@/lib/console-access';
import { identityStandalone } from './standalone';

export type IdentityProvider = 'youeye-id';

export interface IdentityProviderConfig {
  provider: IdentityProvider;
  externalUrl: string;
  internalUrl: string;
  issuer: string;
  name: string;
  containerName: string;
  port: number;
}

function normalizeProvider(value: unknown): IdentityProvider {
  if (value === 'youeye-id') return value;
  throw new Error('Identity provider is not configured. Set identity.provider explicitly to youeye-id.');
}

/**
 * Guards the migration repair so it runs at most once per process. The original
 * bug logged "Repairing migrated config…" on EVERY request because the repair
 * write never took effect and the condition stayed true — so the warning (and a
 * config write) fired on every single call. This guard stops the re-check the
 * instant the repair has been attempted, whether or not the persisted value has
 * yet propagated back to this read.
 */
let providerRepairAttempted = false;
/** Set once we have proof the repair persisted (verified read-back). */
let providerRepairPersisted = false;

export async function getIdentityProvider(): Promise<IdentityProvider> {
  const raw = await settingsService.getRaw();
  const identity = raw.identity && typeof raw.identity === 'object'
    ? raw.identity as Record<string, unknown>
    : null;

  if (identity?.provider) {
    providerRepairAttempted = true;
    providerRepairPersisted = true;
    return normalizeProvider(identity.provider);
  }

  if (raw.subdomains?.identity) {
    // Migrated config with no explicit provider — youeye-id is the only provider
    // in this phase, so repair it. Do this ONCE, then stop re-checking.
    if (providerRepairAttempted) {
      return 'youeye-id';
    }
    providerRepairAttempted = true;
    // YouEye ID in its own container cannot write settings (Spine's door is read-only): the Control Panel repairs it.
    if (identityStandalone()) return 'youeye-id';

    console.warn('[identity] Repairing migrated config: setting identity.provider=youeye-id because subdomains.identity exists.');
    // Persist through Spine (single writer). This is awaited, not fire-and-forget:
    // a real transport failure propagates and fails loudly (no silent catch).
    await settingsService.setRaw({ identity: { ...(identity || {}), provider: 'youeye-id' } });
    settingsService.invalidate();

    // Verify the write actually landed. If Spine accepted the request but dropped
    // the nested identity key (silent no-op), log a loud, actionable error ONCE
    // — but do not throw or loop: the in-memory guard already stopped the spam
    // and youeye-id is the correct value regardless.
    try {
      const verify = await settingsService.getRaw();
      const verifyIdentity = verify.identity && typeof verify.identity === 'object'
        ? verify.identity as Record<string, unknown>
        : null;
      providerRepairPersisted = verifyIdentity?.provider === 'youeye-id';
    } catch (err) {
      console.error('[identity] Could not verify identity.provider repair persisted:', err);
    }
    if (!providerRepairPersisted) {
      console.error(
        '[identity] identity.provider=youeye-id repair did NOT persist — Spine accepted the PATCH but the nested identity key was not saved. Update Spine so PATCH /api/config persists nested objects; the value is applied in-memory for now.',
      );
    }
    return 'youeye-id';
  }

  return normalizeProvider(identity?.provider);
}

export async function setIdentityProvider(provider: IdentityProvider): Promise<void> {
  const raw = await settingsService.getRaw();
  await settingsService.setRaw({
    identity: {
      ...(raw.identity || {}),
      provider,
    },
  });
}

export async function getIdentityProviderConfig(): Promise<IdentityProviderConfig> {
  const provider = await getIdentityProvider();
  const config = await getIdentityConfig();
  const raw = await settingsService.getRaw();
  const identitySettings = raw.identity && typeof raw.identity === 'object'
    ? raw.identity as Record<string, unknown>
    : {};
  const configuredName = effectiveIdentityName(identitySettings.name, raw.site_name);
  return {
    provider,
    externalUrl: config.externalUrl,
    internalUrl: config.internalUrl,
    issuer: config.issuer,
    name: configuredName,
    containerName: config.containerName,
    port: config.port,
  };
}

/**
 * Where YouEye ID may send a client's back-channel logout: HTTPS on one of the box's names at a registered redirect
 * origin, or a native app's or the dashboard's private address. A Market app's HTTPS endpoint may carry a query string
 * (mod_auth_openidc's `<redirect URI>?logout=backchannel`); credentials and fragments never.
 */
async function checkBackchannelLogoutUri(clientId: string, value: string, redirectUris: string[]): Promise<void> {
  const uri = new URL(value);
  const marketApp = clientId.startsWith('youeye-app-');
  if (!['https:', 'http:'].includes(uri.protocol) || uri.username || uri.password || uri.hash
    || (uri.search && !(marketApp && uri.protocol === 'https:'))) {
    throw new Error('Invalid back-channel logout URI');
  }
  const identity = await getIdentityConfig();
  const managedHost = uri.hostname === identity.domain || uri.hostname.endsWith(`.${identity.domain}`);
  const trustedApp = marketApp
    && uri.protocol === 'http:'
    && uri.hostname === `app-${clientId.slice('youeye-app-'.length)}.youeye` && uri.port === '3000';
  const trustedCore = clientId === 'youeye-ui' && uri.protocol === 'http:'
    && uri.hostname === 'youeye-ui.youeye' && uri.port === '3000';
  if (uri.protocol !== 'https:' && !trustedApp && !trustedCore) {
    throw new Error('Back-channel logout URI must use HTTPS or a managed private host');
  }
  if (uri.protocol === 'https:' && (!managedHost || uri.port || !redirectUris.some((redirect) => {
    try { return new URL(redirect).origin === uri.origin; } catch { return false; }
  }))) {
    throw new Error('Back-channel logout URI must use a managed host and registered redirect origin');
  }
}

/**
 * Sets (or clears, with null) an existing client's back-channel logout URI, checked as at registration: an app update
 * whose release adds, changes or drops `sso.backchannel_logout`, and its rollback.
 */
export async function setOAuthClientBackchannelLogout(clientId: string, uri: string | null): Promise<void> {
  const client = await getClient(clientId);
  if (!client) throw new Error(`YouEye ID has no client ${clientId}`);
  if (uri) {
    if (!client.client_secret) throw new Error('Public clients cannot register a back-channel endpoint');
    await checkBackchannelLogoutUri(clientId, uri, client.redirect_uris || []);
  }
  await setClientBackchannelLogoutUri(clientId, uri);
}

export async function createOAuthClient(params: {
  clientId: string;
  name: string;
  redirectUris: string[];
  postLogoutRedirectUris?: string[];
  backchannelLogoutUri?: string | null;
  publicClient?: boolean;
  scopes?: string[];
  clientSecret?: string;
  /** Per-app role claim (manifest `sso.role_claim`); null or omitted for none. */
  roleClaim?: IdentityRoleClaim | null;
  /** The public https issuer (manifest `sso.public_issuer`); a Market app's client only. Omitted: an existing client keeps its own. */
  publicIssuer?: boolean;
}): Promise<{ clientId: string; clientSecret: string }> {
  if (params.publicIssuer && !params.clientId.startsWith('youeye-app-')) throw new Error('Only an app client can ask for the public issuer');
  if (params.publicClient && params.clientSecret) throw new Error('Public clients cannot have a client secret');
  if (params.publicClient && params.backchannelLogoutUri) throw new Error('Public clients cannot register a back-channel endpoint');
  if (params.publicClient && params.redirectUris.some((redirect) => {
    try {
      const uri = new URL(redirect);
      return !['https:', 'http:'].includes(uri.protocol) || Boolean(uri.username || uri.password || uri.hash)
        || (uri.protocol === 'http:' && !['127.0.0.1', '[::1]', 'localhost'].includes(uri.hostname));
    } catch { return true; }
  })) throw new Error('Public client redirects must use HTTPS or loopback HTTP');
  if (params.backchannelLogoutUri) await checkBackchannelLogoutUri(params.clientId, params.backchannelLogoutUri, params.redirectUris);
  const clientSecret = params.publicClient ? '' : params.clientSecret || randomBytes(32).toString('hex');
  const client = await ensureClient({
    clientId: params.clientId,
    clientSecret,
    name: params.name,
    redirectUris: params.redirectUris,
    postLogoutRedirectUris: params.postLogoutRedirectUris,
    backchannelLogoutUri: params.backchannelLogoutUri,
    scopes: params.scopes || ['openid', 'profile', 'email', 'groups'],
    roleClaim: params.roleClaim ?? null,
    ...(params.publicIssuer !== undefined ? { publicIssuer: params.publicIssuer } : {}),
  });

  return { clientId: client.client_id, clientSecret: client.client_secret };
}

export async function removeOAuthClient(clientId: string): Promise<void> {
  await removeClient(clientId);
}

export async function configureForwardAuth(params: {
  hostname: string;
}): Promise<void> {
  const config = await getIdentityProviderConfig();
  await addForwardAuthToRoute(params.hostname, {
    upstreamDial: await resolveCaddyUpstreamDial(config.containerName, config.port),
    uri: '/forward-auth/caddy',
    copyHeaders: [
      'X-YouEye-Username',
      'X-YouEye-Groups',
      'X-YouEye-Email',
      'X-YouEye-Name',
      'X-YouEye-Uid',
    ],
  });
}

export async function removeForwardAuth(params: { hostname: string }): Promise<void> {
  await removeForwardAuthFromRoute(params.hostname);
}

export interface IdentityGroup {
  pk: string;
  name: string;
}

export interface IdentityAdminUser {
  pk: string;
  id: string;
  username: string;
  name: string;
  firstName: string;
  lastName: string;
  email: string;
  is_active: boolean;
  is_superuser: boolean;
  groups: string[];
  groups_obj: IdentityGroup[];
  type: string;
  last_login: string | null;
  /** Set while a removal is not yet final: when it was removed, until when Restore works, why the final step waits. */
  removedAt: string | null;
  restorableUntil: string | null;
  removalError: string | null;
}

function normalizeGroups(groups: string[] | undefined, isAdmin: boolean): string[] {
  const next = new Set(groups || []);
  if (isAdmin) next.add('admin');
  if (next.size === 0) next.add('youeye-users');
  return [...next];
}

function isoOrNull(value: string | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function toAdminUser(user: IdentityUser): IdentityAdminUser {
  const groups = normalizeGroups(user.groups, user.is_admin);
  return {
    pk: user.id,
    id: user.id,
    username: user.username,
    name: user.name,
    firstName: user.first_name,
    lastName: user.last_name,
    email: user.email,
    is_active: user.is_active,
    is_superuser: user.is_admin || groups.includes('admin'),
    groups,
    groups_obj: groups.map((group) => ({ pk: group, name: group })),
    type: 'user',
    last_login: null,
    removedAt: isPersonRemoved(user) ? isoOrNull(user.removed_at) : null,
    restorableUntil: isPersonRemoved(user) ? isoOrNull(user.removal_due_at) : null,
    removalError: isPersonRemoved(user) ? user.removal_error || null : null,
  };
}

export async function listUsers(params: { search?: string; page_size?: number; page?: number } = {}): Promise<{
  pagination: { count: number; current: number; total_pages: number };
  results: IdentityAdminUser[];
}> {
  const users = (await listIdentityUsers(params.search)).map(toAdminUser);
  return {
    pagination: { count: users.length, current: params.page || 1, total_pages: 1 },
    results: users,
  };
}

export async function getUser(id: string): Promise<IdentityAdminUser> {
  const user = await getUserById(id);
  if (!user) throw new Error(`Identity user not found: ${id}`);
  return toAdminUser(user);
}

export async function createUser(input: {
  username: string;
  name?: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  password?: string;
  groups?: string[];
  isAdmin?: boolean;
  is_active?: boolean;
}): Promise<IdentityAdminUser> {
  const password = input.password || randomBytes(24).toString('hex');
  const created = await createIdentityUser({
    username: input.username,
    password,
    firstName: input.firstName ?? input.name ?? input.username,
    lastName: input.lastName ?? '',
    email: input.email,
    groups: normalizeGroups(input.groups, Boolean(input.isAdmin)),
    isAdmin: Boolean(input.isAdmin),
    isActive: input.is_active !== false,
  });
  // Console access follows the committed identity; a generated password is never a console password.
  await afterIdentityChange({ userId: created.id, password: input.password || undefined });
  peopleChanged();
  return toAdminUser(created);
}

/** The people changed: the models of apps that serve them go to everyone each app lets in now, and Drive follows (in the background). */
function peopleChanged(): void {
  void import('@/lib/pointer/app-providers').then(({ requestAppProviderReconcile }) => requestAppProviderReconcile()).catch(() => undefined);
  // Drive follows: a new person's Home, a disabled person's access, a username.
  void import('@/lib/drive/keeper').then(({ requestDriveReconcile }) => requestDriveReconcile()).catch(() => undefined);
  // Apps' notifications name people, and go to the admins among them.
  void import('@/lib/market/notify-keeper').then(({ requestNotifyPass }) => requestNotifyPass()).catch(() => undefined);
}

export async function updateUser(id: string, input: {
  name?: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  groups?: string[];
  isAdmin?: boolean;
  is_active?: boolean;
}): Promise<IdentityAdminUser> {
  const updated = await updateIdentityUser(id, async current => {
    // A removed person comes back only through Restore, which also hands back the data their removal kept.
    if (input.is_active === true && isPersonRemoved(current)) {
      throw identityDispositionError(`${current.username} is removed: restore them instead`);
    }
    if (input.is_active === false || input.isAdmin === false) {
      const { assertIdentityDisposition } = await import('./store');
      await assertIdentityDisposition(id, 'disable');
    }
    const isAdmin = typeof input.isAdmin === 'boolean' ? input.isAdmin : current.is_admin;
    if (input.is_active === false) {
      const { setPointerManagedActorState } = await import('@/lib/pointer/managed-apps');
      await setPointerManagedActorState(id, 'disabled');
    }
    return {
      name: input.name,
      firstName: input.firstName,
      lastName: input.lastName,
      email: input.email,
      groups: input.groups ? normalizeGroups(input.groups, isAdmin) : undefined,
      isAdmin: input.isAdmin,
      isActive: input.is_active,
    };
  }, async () => {
    // Enabling follows the authoritative identity commit. An explicit active
    // request also repairs a prior fail-closed external/SQL interruption.
    if (input.is_active === true) {
      const { setPointerManagedActorState } = await import('@/lib/pointer/managed-apps');
      await setPointerManagedActorState(id, 'active');
    }
  });
  // A role or active change can change the admin set: promote → console account, demote/disable → locked.
  await afterIdentityChange({ userId: id });
  // Active or groups changed: who gets the models of apps that serve them may have too.
  peopleChanged();
  return toAdminUser(updated);
}

export async function deleteUser(id: string): Promise<void> {
  await deleteIdentityUser(id, async current => {
    // The store checks disposition before this callback and retains admission
    // through Pointer suspension and the authoritative deletion.
    const { setPointerManagedActorState } = await import('@/lib/pointer/managed-apps');
    await setPointerManagedActorState(current.id, 'disabled');
  });
  await afterIdentityChange({ userId: id });
  peopleChanged();
}

/** Every YouEye ID password change; an admin's new password also becomes their console password. */
export async function setPassword(id: string, password: string): Promise<void> {
  await updateIdentityUser(id, { password });
  await afterIdentityChange({ userId: id, password });
}

export async function listGroups(): Promise<{ results: IdentityGroup[] }> {
  return {
    results: [
      { pk: 'youeye-users', name: 'youeye-users' },
      { pk: 'admin', name: 'admin' },
    ],
  };
}

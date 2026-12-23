import type { AdmissionPolicy } from '../../../../shared/admission';
import type { AppManifest, InstallConfig, InstallMetadata, MarketApp } from './types';

/**
 * The "Only <site> users" switch is the one control for an app's gate: on keeps the admission gate with the
 * app's policy (owner only, all users, chosen users or groups); off is public access, so anyone who can reach the
 * address gets the app's own sign-in. It writes the admission policy's `publicAccess` (= not "only users"); the
 * install record's `forwardAuthEnabled` follows it for older readers.
 *
 * Some apps cannot be opened at all: they have no sign-in of their own, they trust the gate's login header, or they
 * sign in with YouEye only (the owner's choice for an app with `gate_bypass:`). For them the switch stays on, with the
 * reason.
 */
export type GateOnlyReason = 'no-sign-in' | 'login-header' | 'youeye-sign-in';

/** The identity headers the gate sets after sign-in (Caddy `copy_headers`, `engine.ts`). */
const LOGIN_HEADER = /\bX-YouEye-(?:Username|Groups|Email|Name|Uid)\b/i;

type GateManifest = Pick<AppManifest, 'sso' | 'credentials' | 'publicAccess' | 'env_mapping' | 'containers'> & Partial<Pick<AppManifest, 'gateBypass'>>;

/**
 * Why an app must stay for the site's users only, or null when it may be opened. `marketPublicAccess` is whether
 * the manifest's `public_access: true` counts: a market's does, the official Market's or one the owner added and
 * trusted (`sourceTakesPublicAccess`); an app added by URL's does not. `youeyeSignIn` is the install's choice
 * (`youeyeSignInOn`, `installYouEyeSignIn`).
 * - `login-header`: the app takes the signed-in person from the gate's header (Navidrome's ExtAuth). Opened, anyone
 *   could send that header.
 * - `youeye-sign-in`: the app signs in with YouEye only, its own login off behind YouEye's proxy, and the gate lets
 *   through only the API paths it checks with its own key (`gate_bypass:`; the *arrs, download clients).
 * - `no-sign-in`: no `sso:`, no `credentials:` and no market's `public_access: true` (SearXNG, Wikiless, the arr
 *   apps with `AuthenticationMethod: External`). A catalog app that protects itself says `public_access: true`.
 */
export function gateOnlyReason(manifest: GateManifest, marketPublicAccess: boolean, youeyeSignIn = false): GateOnlyReason | null {
  const environments = [manifest.env_mapping ?? {}, ...(manifest.containers ?? []).map((container) => container.environment ?? {})];
  if (environments.some((environment) => Object.values(environment).some((value) => LOGIN_HEADER.test(String(value))))) {
    return 'login-header';
  }
  if (youeyeSignIn && manifest.gateBypass?.length) return 'youeye-sign-in';
  const ownSignIn = Boolean(manifest.sso) || (manifest.credentials?.length ?? 0) > 0
    || (manifest.publicAccess === true && marketPublicAccess);
  return ownSignIn ? null : 'no-sign-in';
}

/** The message (marketStore) that says why "Only <site> users" stays on. */
export function gateOnlyMessageKey(reason: GateOnlyReason | null | undefined):
  'install.onlyUsersLockedHeader' | 'install.onlyUsersLockedYouEye' | 'install.onlyUsersLockedNoSignIn' {
  return reason === 'login-header' ? 'install.onlyUsersLockedHeader'
    : reason === 'youeye-sign-in' ? 'install.onlyUsersLockedYouEye' : 'install.onlyUsersLockedNoSignIn';
}

/** How the Access settings show one entry's methods: "GET, POST", or null for every method (shown as "all methods"). */
export function gateBypassMethodsLabel(methods: readonly string[]): string | null {
  const all = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
  return all.every((method) => methods.includes(method)) ? null : methods.join(', ');
}

/**
 * The bypass list an install or update records (`InstallMetadata.gateBypass`): the manifest's `gate_bypass:` from a
 * market (the official one or one the owner added and trusted, `sourceTakesPublicAccess`); an app added by URL or from
 * a file gets none, so every path of it stays behind YouEye sign-in. Undefined when there is none.
 */
export function recordedGateBypass(manifest: Partial<Pick<AppManifest, 'gateBypass'>>, marketSource: boolean): AppManifest['gateBypass'] {
  if (!marketSource || !manifest.gateBypass?.length) return undefined;
  return manifest.gateBypass.map((entry) => ({ paths: [...entry.paths], methods: [...entry.methods], why: entry.why }));
}

/**
 * Whether an installed app signs in with YouEye only (its own login off, `${access.youeye_sign_in}` true): its record
 * has the market's bypass list and the owner's switch is not off. A record from before the switch (none written) is
 * on: the update that recorded the list turned it on.
 */
export function youeyeSignInOn(record: Partial<Pick<InstallMetadata, 'gateBypass' | 'youeyeSignIn'>> | null | undefined): boolean {
  return Boolean(record?.gateBypass?.length) && record?.youeyeSignIn !== false;
}

/**
 * An install's choice: on unless the request turns it off (the dialog's switch; the CLI and Pointer take the default),
 * and only for an app with a bypass list from a market (`recordedGateBypass`): an app added by URL or from a file
 * keeps its own login.
 */
export function installYouEyeSignIn(
  manifest: Partial<Pick<AppManifest, 'gateBypass'>>, marketSource: boolean, config: Pick<InstallConfig, 'youeyeSignIn'>,
): boolean {
  return Boolean(recordedGateBypass(manifest, marketSource)) && config.youeyeSignIn !== false;
}

/**
 * The install's one access choice, from the request: `publicAccess` (the switch inverted; the CLI's
 * `--public-access`) wins; else the old `forwardAuthGate: true` means "only users". `forwardAuthGate: false` never
 * opened an app before 0.6.19 (it only left out an extra gate), so it is no choice: the manifest default applies.
 * Undefined = no explicit choice.
 */
export function explicitInstallPublicAccess(config: Pick<InstallConfig, 'publicAccess' | 'forwardAuthGate'>): boolean | undefined {
  if (typeof config.publicAccess === 'boolean') return config.publicAccess;
  if (config.forwardAuthGate === true) return false;
  return undefined;
}

/**
 * The dialog's app as the gate helpers see it with the "Sign in with YouEye" switch: an app that offers it
 * (`MarketApp.youeyeSignIn`) is locked on, for that reason, while the switch is on; else its own reason (if any).
 */
export function gateApp<T extends Pick<MarketApp, 'gateOnly' | 'youeyeSignIn'>>(app: T, youeyeSignIn: boolean): T {
  return app.youeyeSignIn && youeyeSignIn ? { ...app, gateOnly: 'youeye-sign-in' } : app;
}

/** Who may use a new install, as the dialog starts: "Only me" for `default_access: owner` or YouEye sign-in only. */
export function defaultAccessMode(app: Pick<MarketApp, 'defaultAccess' | 'youeyeSignIn'>, youeyeSignIn: boolean): 'all_users' | 'owner' {
  return app.defaultAccess === 'owner' || (app.youeyeSignIn && youeyeSignIn) ? 'owner' : 'all_users';
}

/**
 * The install dialog's start. An app that already has a policy (a reinstall: retained data, or a policy kept after
 * an uninstall) starts from that policy, so leaving the switch alone keeps it. Otherwise: off (public)
 * only for apps that protect themselves; always on for gate-only apps.
 */
export function defaultOnlyUsers(
  app: Pick<MarketApp, 'publicAccess' | 'gateOnly'>,
  existing?: { publicAccess: boolean } | null,
): boolean {
  // An app that signs in with YouEye only closes a kept open policy at its install (its own login is off).
  if (app.gateOnly === 'youeye-sign-in') return true;
  if (existing) return !existing.publicAccess;
  return Boolean(app.gateOnly) || app.publicAccess !== true;
}

/**
 * The dialog's switch is locked on for a gate-only app, unless its kept policy is already open (it can be closed);
 * an app that signs in with YouEye only stays locked on whatever was kept (its install closes an open policy).
 */
export function installSwitchLocked(app: Pick<MarketApp, 'gateOnly'>, existing?: { publicAccess: boolean } | null): boolean {
  if (app.gateOnly === 'youeye-sign-in') return true;
  return Boolean(app.gateOnly) && existing?.publicAccess !== true;
}

/**
 * What the install dialog sends for access: `publicAccess` is the switch inverted, explicit, so the install applies
 * what the dialog showed: on a reinstall the kept policy's own state when the switch was left alone. The old
 * `protectWithAccountLogin` keeps its meaning: the YouEye ID sign-in row for apps with their own login, else the gate
 * (= the switch). `forwardAuthGate` is no longer sent. A gate-only app whose kept policy is open sends no choice
 * when left open: the install keeps it, and only the switch (here or in Access settings) closes it.
 */
export function installAccessFields(
  app: Pick<MarketApp, 'gateOnly' | 'supportsSSO' | 'integrations'>,
  choice: { onlyUsers: boolean; youEyeSignIn: boolean; existing?: { publicAccess: boolean } | null },
): Pick<InstallConfig, 'publicAccess' | 'protectWithAccountLogin'> {
  const locked = installSwitchLocked(app, choice.existing);
  const onlyUsers = choice.onlyUsers || locked;
  const ownLogin = app.supportsSSO || Boolean(app.integrations?.some((integration) => integration.type === 'identity'));
  const keptOpenGateOnly = Boolean(app.gateOnly) && !onlyUsers;
  return {
    publicAccess: keptOpenGateOnly ? undefined : !onlyUsers,
    protectWithAccountLogin: ownLogin ? choice.youEyeSignIn : onlyUsers,
  };
}

/**
 * The switch in an installed app's Access settings. Its state is the admission policy's `publicAccess` (off =
 * public), never the install record, so a 0.6.18 record keeps showing the policy it has. `pendingPublic` is a change
 * on its way.
 */
export function accessSwitchState(
  data: { policy: AdmissionPolicy | null; reconciliation: 'applied' | 'pending'; gateOnly?: GateOnlyReason | null },
  pendingPublic: boolean | null,
) {
  const policy = data.policy;
  const publicAccess = pendingPublic ?? policy?.publicAccess === true;
  return {
    onlyUsers: !publicAccess,
    // Locked on while closed; an app that is somehow open can still be closed.
    locked: Boolean(data.gateOnly) && policy?.publicAccess !== true,
    // Forward-auth lets people through only once public access is applied: "Saved" is not "applied".
    opening: pendingPublic === true || (policy?.publicAccess === true && data.reconciliation !== 'applied'),
    // "Who may enter" is always shown: with public access it still decides whose dashboard lists the app
    // and who may sign in to it with YouEye ID (`evaluateClientAdmission`).
    publicWhoHint: publicAccess,
  };
}

/** What a policy says of who may enter: not its state and revision, which stopping and starting the app change too. In any order. */
export const entryChoices = (policy: AdmissionPolicy) => JSON.stringify([policy.installationId, policy.ownerId, policy.mode,
  [...policy.userIds].sort(), [...policy.groupIds].sort()]);

/**
 * The Access form after the app was started, stopped or restarted, with the answer read since: choices not saved yet
 * stay, on the new revision. When somebody else changed who may enter meanwhile, the form shows that instead, so a
 * save never goes over a change that was not seen. `saved` are this form's own saves whose answer never came
 * (`entryChoices`): one of them found made is no change of somebody else's.
 */
export function accessAfterPowerChange<T extends { policy: AdmissionPolicy | null }>(
  form: { data: T | null; draft: AdmissionPolicy | null },
  current: T,
  saved: readonly string[] = [],
): { data: T; draft: AdmissionPolicy | null } {
  const { data, draft } = form;
  if (!data?.policy || !draft || !current.policy) return { data: current, draft: current.policy };
  if (current.policy.revision < data.policy.revision) return { data, draft };
  const has = entryChoices(current.policy);
  if (has !== entryChoices(data.policy) && !saved.includes(has)) return { data: current, draft: current.policy };
  const { publicAccess, revision, state } = current.policy;
  return { data: current, draft: { ...draft, publicAccess, revision, state } };
}

/** The Access route's PUT body that sets the switch on `policy` as read (its revision is the expected one). */
export function onlyUsersRequest(policy: AdmissionPolicy, onlyUsers: boolean) {
  return { policy: { ...policy, publicAccess: !onlyUsers }, expectedRevision: policy.revision };
}

/**
 * Sets the switch through the Access route. `fresh` (a retry) reads the policy again first, so a revision conflict
 * (someone else saved in between) resolves on the next try instead of repeating until the page is reloaded.
 * `put` throws on a refusal.
 */
export async function putOnlyUsers<T extends { policy: AdmissionPolicy | null }>(
  io: { load(): Promise<T>; put(body: ReturnType<typeof onlyUsersRequest>): Promise<T> },
  current: T,
  onlyUsers: boolean,
  fresh: boolean,
): Promise<T> {
  const base = fresh ? await io.load() : current;
  if (!base.policy) throw new Error('The app has no access policy');
  return io.put(onlyUsersRequest(base.policy, onlyUsers));
}

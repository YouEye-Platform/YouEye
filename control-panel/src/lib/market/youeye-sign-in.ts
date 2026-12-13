/**
 * The switch "Sign in with YouEye (the app's own login off)" in an installed app's Access settings, for an app with
 * `gate_bypass:` from a market (docs/app-admission.md, "Sign in with YouEye only").
 *
 * On: the gate closes first (who may enter stays), the gate's bypass list applies, then the app's env, command and
 * files that use `${access.youeye_sign_in}` are rendered again and it restarts with its own login off. Off: the app is
 * rendered again and restarts with its own login first, then the record and the bypass list follow. The gate stays
 * closed: "Only users" is no longer locked, so an administrator may open it there (an earlier close is never undone by
 * this switch). The app never runs with its own login off on an open address. Audited (`youeye_sign_in_on` /
 * `youeye_sign_in_off`).
 */
import { isGateBypassList } from '@/lib/admission/gate-bypass';
import { readStoredInputs } from './app-inputs';
import {
  applyRenders, InputSettingsError, serverDeps, templateRenders, withInputs, type InputSettingsDeps,
} from './app-inputs-settings';
import { youeyeSignInOn } from './public-access';
import type { InstallMetadata, VariableContext } from './types';

/** Whether a template uses `${access.…}`. */
export function usesAccess(text: string | undefined): boolean {
  for (const match of (text ?? '').matchAll(/\$\{([^}]*)\}/g)) {
    if (match[1].trim().startsWith('access.')) return true;
  }
  return false;
}

export interface YouEyeSignInDeps extends InputSettingsDeps {
  saveMetadata(meta: InstallMetadata): Promise<void>;
  /** The gate's side (YouEye ID): closes it (on), leaves it as it is (off); audited either way. */
  switchGate(input: { appId: string; actorId: string; on: boolean }): Promise<{ publicAccess: boolean }>;
  /** The bypass list forward auth uses for the app's address (none: nothing passes). */
  setBypass(meta: InstallMetadata, entries: NonNullable<InstallMetadata['gateBypass']>): Promise<void>;
  /** After a gate change: projections and the older readers' flag. */
  afterGate(appId: string, onlyUsers: boolean): Promise<void>;
}

/**
 * Turns YouEye sign-in only on or off for an installed app. The caller holds the app (`withAppLifecycle`, then
 * `withAppNetworkOperationLock`). Returns whether anything changed and whether the app restarted.
 */
export async function changeYouEyeSignIn(
  appId: string, on: boolean, actorId: string, deps?: YouEyeSignInDeps,
): Promise<{ changed: boolean; restarted: boolean; publicAccess?: boolean }> {
  const call = deps ?? await youeyeSignInDeps();
  const meta = await call.readMetadata(appId);
  if (!meta) throw new InputSettingsError(404, 'Installed app not found');
  if (meta.lifecycleState === 'installing') throw new InputSettingsError(409, 'The app is still being installed');
  if (!isGateBypassList(meta.gateBypass) || !meta.gateBypass.length) {
    throw new InputSettingsError(400, 'This app has no choice of sign-in', 'no-youeye-sign-in');
  }
  if (youeyeSignInOn(meta) === on) return { changed: false, restarted: false };
  const manifest = await call.readManifest(appId);
  const list = meta.gateBypass;

  // Everything is rendered before the first change: a template that cannot be rendered changes nothing.
  const base = withInputs(manifest, await call.context(meta, manifest), await readStoredInputs(appId, manifest, call.store));
  const contextFor = (value: boolean): Partial<VariableContext> => ({ ...base, access: { youeye_sign_in: value ? 'true' : 'false' } });
  let renders: ReturnType<typeof templateRenders>;
  try {
    renders = templateRenders(manifest, meta, contextFor(on), usesAccess);
  } catch (error) {
    console.warn(`[youeye-sign-in] ${appId}: a template could not be rendered:`, error instanceof Error ? error.message : error);
    throw new InputSettingsError(409, 'A file or setting of this app also needs a credential this box cannot read back, '
      + 'so nothing was changed. An update of the app applies the choice instead.', 'render-failed');
  }

  const record = async (value: boolean) => {
    meta.youeyeSignIn = value;
    await call.saveMetadata(meta);
  };
  if (on) {
    // The gate before the app: its own login goes off only behind a closed gate.
    const gate = await call.switchGate({ appId, actorId, on: true });
    await call.afterGate(appId, !gate.publicAccess);
    await call.setBypass(meta, list);
    await record(true);
    if (!meta.forwardAuthEnabled || !meta.protectWithAccountLogin) {
      meta.forwardAuthEnabled = true;
      meta.protectWithAccountLogin = true;
      await call.saveMetadata(meta);
    }
    let restarted: boolean;
    try {
      restarted = await applyRenders(meta, renders, contextFor(true), call);
    } catch (error) {
      // Back to the app's own login; the gate stays closed (the safe side), the list goes.
      await undo(false);
      throw error;
    }
    return { changed: true, restarted, publicAccess: gate.publicAccess };
  }

  // Off: the app's own login is back first; until the record says so, "Only users" stays locked and the list applies.
  let restarted: boolean;
  try {
    restarted = await applyRenders(meta, renders, contextFor(false), call);
  } catch (error) {
    await undo(true);
    throw error;
  }
  await record(false);
  await call.setBypass(meta, []);
  const gate = await call.switchGate({ appId, actorId, on: false });
  await call.afterGate(appId, !gate.publicAccess);
  return { changed: true, restarted, publicAccess: gate.publicAccess };

  async function undo(value: boolean) {
    try {
      await record(value);
      if (!value) await call.setBypass(meta!, []);
      await applyRenders(meta!, templateRenders(manifest, meta!, contextFor(value), usesAccess), contextFor(value), call);
    } catch (restoreError) {
      console.error(`[youeye-sign-in] ${appId}: the earlier choice could not be applied again:`, restoreError);
    }
  }
}

async function youeyeSignInDeps(): Promise<YouEyeSignInDeps> {
  const [base, { saveInstallMetadata }, store, { updateForwardAuthEnabled }, { reconcileAdmissionProjections }, tracker] = await Promise.all([
    serverDeps(), import('./metadata'), import('@/lib/admission/store'), import('./installed-apps'),
    import('@/lib/admission/projection'), import('./install-tracker'),
  ]);
  return {
    ...base,
    saveMetadata: saveInstallMetadata,
    switchGate: store.switchYouEyeSignInGate,
    setBypass: async (meta, entries) => {
      const policy = await store.getAdmissionPolicy(meta.appId);
      if (!policy) throw new Error('The app has no access policy');
      await store.setGateBypass(policy.installationId, `${meta.subdomain}.${meta.domain}`.toLowerCase(), entries);
    },
    afterGate: async (appId, onlyUsers) => {
      await reconcileAdmissionProjections()
        .catch((error) => tracker.logOperationFailure(`Access projection after the sign-in switch of ${appId}`, error));
      await updateForwardAuthEnabled(appId, onlyUsers)
        .catch((error) => tracker.logOperationFailure(`The access flag of ${appId} after its sign-in switch`, error));
    },
  };
}

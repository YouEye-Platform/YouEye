/**
 * Once per box, at the first Control Panel start of the release that made a reinstall with YouEye sign-in start at
 * "Only me" (docs/app-admission.md, "Sign in with YouEye only"): every installed app that signs in with YouEye only
 * and kept an "everyone" nobody chose (a reinstall on an earlier release) becomes "Only me", audited with the release
 * (`narrowYouEyeSignInOnce`, YouEye ID). A policy an administrator chose stays; an open gate (which YouEye sign-in
 * never leaves) is closed.
 */
import type { InstallMetadata } from './types';
import { youeyeSignInOn } from './public-access';

export interface YouEyeSignInStartDeps {
  apps(): Promise<Pick<InstallMetadata, 'appId' | 'gateBypass' | 'youeyeSignIn' | 'noWebAddress'>[]>;
  release(): Promise<string | null>;
  narrow(input: { appIds: string[]; release: string }): Promise<string[] | null>;
  /** After a change: the policies reach the dashboard, older readers' flag follows (best effort). */
  applied(appIds: string[]): Promise<void>;
}

async function serverDeps(): Promise<YouEyeSignInStartDeps> {
  const [{ listReadableInstalledApps }, { installedRelease }, { narrowYouEyeSignInOnce }] = await Promise.all([
    import('./metadata'), import('@/lib/releases/installed-release'), import('@/lib/admission/store'),
  ]);
  return {
    apps: listReadableInstalledApps,
    release: async () => (await installedRelease())?.version ?? null,
    narrow: narrowYouEyeSignInOnce,
    applied: async (appIds) => {
      const { reconcileAdmissionProjections } = await import('@/lib/admission/projection');
      await reconcileAdmissionProjections();
      const { updateForwardAuthEnabled } = await import('./installed-apps');
      for (const appId of appIds) await updateForwardAuthEnabled(appId, true);
    },
  };
}

/**
 * The pass; returns the apps made "Only me" (none when it had already run). Throws when it could not finish. `state`
 * carries the apps already narrowed whose projection failed, so a retry applies them (the pass itself is recorded).
 */
export async function narrowYouEyeSignInAtStart(deps?: YouEyeSignInStartDeps, state: { toApply?: string[] } = {}): Promise<string[]> {
  const use = deps ?? await serverDeps();
  if (state.toApply?.length) {
    await use.applied(state.toApply);
    const applied = state.toApply;
    state.toApply = undefined;
    return applied;
  }
  const release = await use.release();
  if (!release) throw new Error('the installed release is not known yet');
  const appIds = (await use.apps()).filter((app) => youeyeSignInOn(app) && !app.noWebAddress).map((app) => app.appId);
  const narrowed = await use.narrow({ appIds, release });
  if (narrowed?.length) {
    state.toApply = narrowed;
    await use.applied(narrowed);
    state.toApply = undefined;
  }
  return narrowed ?? [];
}

/**
 * At Control Panel start, in the background: the pass, tried again every minute for half an hour while YouEye ID or
 * the release is not there yet. A pass that never finishes is tried again at the next start.
 */
export function startYouEyeSignInPass(deps?: YouEyeSignInStartDeps, every = 60_000, tries = 30): void {
  let left = tries;
  const state: { toApply?: string[] } = {};
  const run = () => {
    left -= 1;
    narrowYouEyeSignInAtStart(deps, state).then((narrowed) => {
      if (narrowed.length) {
        console.log(`[YouEye sign-in] ${narrowed.join(', ')}: kept "everyone" nobody chose; now "Only me" (its owner)`);
      }
    }).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      if (left > 0) setTimeout(run, every).unref?.();
      else console.error(`[YouEye sign-in] the "Only me" pass did not finish; it runs again at the next start: ${message}`);
    });
  };
  run();
}

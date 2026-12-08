import type { AppManifest } from './types';

/**
 * Whether signing out of YouEye ID signs the person out of the app too, from its manifest: a native app checks the
 * YouEye ID session on every request, and an app that declares `sso.backchannel_logout` is told at once. Every other
 * app keeps its own session until it ends there. Only meaningful for an app that signs in with YouEye ID (`sso:`).
 */
export function signsOutWithAccount(manifest: Pick<AppManifest, 'integration' | 'sso'>): boolean {
  if (!manifest.sso) return false;
  return manifest.integration === 'native' || !!manifest.sso.backchannel_logout_path;
}

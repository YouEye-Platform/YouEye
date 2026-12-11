/**
 * App secrets the Control Panel reads from Spine.
 *
 * - getPiholePassword(): Pi-hole's web password (Spine keeps it; the deployer and the System updater set it).
 */

import { spineClient } from '@/lib/spine/client';

/** Pi-hole's web password from Spine (a host file); '' when Spine can't give it. */
export async function getPiholePassword(): Promise<string> {
  try {
    const creds = await spineClient.getPiholeCredentials();
    return creds.password;
  } catch (error) {
    console.error('[Secrets] Failed to get Pi-Hole password from Spine:', error);
    return '';
  }
}

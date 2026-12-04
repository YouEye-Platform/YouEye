import { restartContainerAndWait } from '../infrastructure/oci-deployer';
import { repairDefaultRouteAfterStart } from '../incus/default-route-repair';
import { joinHomeNetworkDevice, type AppDevicePlan } from './app-devices';
import { waitForHealthCheck } from './health';
import type { HealthCheckSpec } from './types';

/**
 * An install's home network step: the app's own container gets `lan0` and restarts (an OCI container's DHCP client
 * runs only at start). After the restart the DHCP client on `lan0` takes the default route, so the Control Panel's
 * health check to the app's eth0 address has no way back; the install holds the app, so the route guard's own repair
 * waits for the hold to end. The route is repaired here, between the restart and the health wait.
 * Nothing happens for an app without the home network.
 */
export async function joinHomeNetworkAndWait(
  containerName: string,
  lan: AppDevicePlan['lan'],
  primary: { healthCheck?: HealthCheckSpec; port?: number } | undefined,
): Promise<boolean> {
  if (!lan) return false;
  await joinHomeNetworkDevice(containerName, lan);
  await restartContainerAndWait(containerName, 120);
  await repairDefaultRouteAfterStart(containerName, 'app install joined the home network');
  if (primary?.healthCheck && primary.healthCheck.type !== 'postgres') {
    const healthy = await waitForHealthCheck(containerName, primary.healthCheck, primary.port);
    if (!healthy) throw new Error(`Health check failed for ${containerName} after it joined the home network`);
  }
  return true;
}

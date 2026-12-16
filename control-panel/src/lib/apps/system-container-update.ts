/**
 * The update action of a system container (Caddy, Pi-hole, PostgreSQL): a rebuild on the image pinned by this
 * release (lib/infrastructure/system-images), never a moving tag. Shared by `POST /api/apps/<id>/update` (stream,
 * the `youeye` CLI) and `POST /settings/api/apps/<id>/update` (JSON, Settings → Apps and the dashboard's Apps page),
 * so both ask for the same acknowledgements and hold the same locks. The automatic updates at night
 * (lib/market/auto-update/system-parts.ts) use the same path with the acknowledgements given by the switch.
 */

import { type AppDefinition } from './definitions';
import { assertNoCriticalIssues } from '@/lib/health/issues';
import { updateSystemContainer, type SystemUpdateResult } from '@/lib/infrastructure/system-updater';
import type { DeploymentEvent } from '@/lib/infrastructure/types';
import { withPlatformLifecycle, withUserOperationLockWait } from '@/lib/market/update-admission';

export async function updateSystemContainerApp(
  appDef: AppDefinition,
  body: Record<string, unknown>,
  onEvent: (event: DeploymentEvent) => void,
): Promise<SystemUpdateResult> {
  return withUserOperationLockWait(() => updateSystemContainerUnderChecks(appDef, body, onEvent));
}

/**
 * The night's update of a system container: "Install YouEye updates automatically" stands for the dialog's
 * acknowledgements (the maintenance window, the container's name and, for PostgreSQL, the database update on the same
 * major). As a background caller it waits neither for a busy lifecycle nor for a container a backup or a restore
 * holds (SystemContainerBusyError): the job asks again on its next tick.
 */
export async function updateSystemContainerAtNight(
  appDef: AppDefinition,
  onEvent: (event: DeploymentEvent) => void,
): Promise<SystemUpdateResult> {
  const containerName = appDef.containers[0]?.name;
  return updateSystemContainerUnderChecks(appDef, {
    confirmMaintenanceWindow: true, confirmContainerName: containerName, allowDatabaseUpdate: true,
  }, onEvent, false);
}

/**
 * The critical issues that do not hold a system container's update: its own "down" and crash-loop issues, which the
 * update may repair, and a nearly full State (these containers live on Data, and holding their updates would not free
 * State). Any other critical issue (another system's included) still holds it.
 */
export function systemUpdateIgnoredIssues(appDef: AppDefinition | undefined): string[] {
  return [
    ...(appDef ? [`service.${appDef.id}.down`, ...appDef.containers.map((container) => `container.${container.name}.crash-loop`)] : []),
    'host.disk.state',
  ];
}

async function updateSystemContainerUnderChecks(
  appDef: AppDefinition,
  body: Record<string, unknown>,
  onEvent: (event: DeploymentEvent) => void,
  waitForContainer = true,
): Promise<SystemUpdateResult> {
  const systemId = appDef.systemImageId;
  if (!systemId) throw new Error(`${appDef.displayName} is not a system container`);
  // The update may repair the container itself: its own "down" (or crash-loop) issue does not block it.
  await assertNoCriticalIssues('Pool/system operation', undefined, systemUpdateIgnoredIssues(appDef));
  // A rebuild stops and recreates a critical container: it holds the platform lifecycle, so a System update and
  // Spine's Control Panel restart wait for it instead of cutting it off midway. The acknowledgements come from the
  // caller (the client's dialog); updateSystemContainer refuses without them.
  return withPlatformLifecycle(() => updateSystemContainer(
    {
      systemId,
      hostIP: process.env.HOST_IP || '',
      confirmMaintenanceWindow: body.confirmMaintenanceWindow === true,
      confirmContainerName:
        typeof body.confirmContainerName === 'string' ? body.confirmContainerName : undefined,
      allowDatabaseUpdate: body.allowDatabaseUpdate === true,
      waitForContainer,
    },
    onEvent,
  ));
}

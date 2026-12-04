/**
 * After an app operation (an install, an update, a rollback) starts one of its containers, before any health wait:
 * the default route back on eth0 when a connection NIC or the home network's `lan0` took it at the start. The
 * operation holds the app, so the route guard's own repair after the start event waits for the hold to end, which is
 * after the operation's health check: an app on the home network (Home Assistant) or a connected app whose start needs
 * the internet failed its health meanwhile and rolled back. Best effort: a failure is logged and the health check
 * decides.
 */
export async function repairDefaultRouteAfterStart(name: string, reason: string): Promise<void> {
  try {
    const { defaultRouteGuard } = await import('./default-route-watch');
    await (await defaultRouteGuard()).repairAfterOperationStart(name, reason);
  } catch (error) {
    console.warn(`[default-route] default route check of ${name} failed (${reason}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

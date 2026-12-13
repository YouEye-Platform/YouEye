/**
 * The box's time zone reaching the dashboard. The dashboard answers apps' `GET $YOUEYE_GATEWAY/platform` with
 * `timezone`; it is the zone apps get as `YOUEYE_TIMEZONE` (`readPlatformTimezone`), handed over through the UI
 * bridge (`PUT /api/ui-bridge/timezone`, stored in the dashboard's database):
 *  - on every zone change, before the apps move (`moveAppsToTimezoneNow`);
 *  - at the timezone job's minute tick whenever the dashboard has not been given the zone yet in this process (after a
 *    start, after setup or the first start set a zone, or the CLI's `youeye updates timezone`, and to retry a failed
 *    hand-over);
 *  - at Repair, always (a recreated or restored dashboard database may hold another zone);
 *  - at the tick after a full restore put back the dashboard's database (it may come back without the zone).
 * A hand-over that fails never fails its caller: it is said once per zone and tried again at the next tick.
 */
import { readFile } from 'node:fs/promises';

const TOKEN_FILE = '/etc/youeye/ui-bridge-token';

export type DashboardTimezonePush = (zone: string) => Promise<void>;

/** `PUT /api/ui-bridge/timezone`; throws when the dashboard cannot be reached or refuses it. */
export const pushTimezoneToUI: DashboardTimezonePush = async (zone) => {
  const token = (await readFile(TOKEN_FILE, 'utf8').catch(() => '')).trim();
  if (!token) throw new Error('the dashboard bridge token is not there yet');
  const { getContainerIP } = await import('@/lib/incus/container-ip');
  const address = await getContainerIP('youeye-ui').catch(() => null);
  if (!address) throw new Error('the dashboard container has no address');
  const response = await fetch(`http://${address}:3000/api/ui-bridge/timezone`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-UI-Bridge-Token': token },
    body: JSON.stringify({ timezone: zone }),
    signal: AbortSignal.timeout(5_000),
    cache: 'no-store',
  }).catch(() => { throw new Error('the dashboard did not answer'); });
  if (!response.ok) throw new Error(`the dashboard answered ${response.status}`);
};

interface DashboardZoneState {
  /** The zone the dashboard was given in this process (null: not yet, or forgotten). */
  given: string | null;
  /** The zone whose failed hand-over was already said. */
  failed: string | null;
}

// One state per process, also when Next bundles this module more than once (the route, the job and Repair).
const stateKey = Symbol.for('youeye.dashboard-timezone');
const holder = globalThis as typeof globalThis & { [stateKey]?: DashboardZoneState };
const state = (): DashboardZoneState => (holder[stateKey] ??= { given: null, failed: null });

/** For specs, Repair and a full restore: the next hand-over goes to the dashboard even when the zone is the same. */
export function forgetDashboardTimezone(): void {
  holder[stateKey] = { given: null, failed: null };
}

/**
 * Hand `zone` to the dashboard unless it was already given it in this process. True when the dashboard holds it.
 * Never throws.
 */
export async function giveDashboardTimezone(
  zone: string,
  push: DashboardTimezonePush = pushTimezoneToUI,
  log: (message: string) => void = (message) => console.warn(message),
): Promise<boolean> {
  const s = state();
  if (s.given === zone) return true;
  try {
    await push(zone);
    s.given = zone;
    s.failed = null;
    return true;
  } catch (error) {
    s.given = null;
    if (s.failed !== zone) {
      s.failed = zone;
      log(`[timezone] the dashboard was not given ${zone} yet (tried again every minute): ${error instanceof Error ? error.message : String(error)}`);
    }
    return false;
  }
}

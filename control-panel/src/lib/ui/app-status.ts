import { readFileSync } from 'fs';
import { getContainerIP } from '@/lib/incus/container-ip';
import { bodyExcerpt } from "@/lib/log";

const UI_CONTAINER = 'youeye-ui';
const BRIDGE_TOKEN_PATH = '/etc/youeye/ui-bridge-token';

let bridgeTokenCache: string | null | undefined;

function readBridgeToken(): string | null {
  if (bridgeTokenCache !== undefined) return bridgeTokenCache;
  try {
    const token = readFileSync(BRIDGE_TOKEN_PATH, 'utf-8').trim();
    bridgeTokenCache = token || null;
  } catch (error) {
    console.warn('[ui-app-status] Could not read UI bridge token:', error);
    bridgeTokenCache = null;
  }
  return bridgeTokenCache;
}

export type UIRuntimeStatus = 'healthy' | 'unhealthy' | 'unknown' | 'stopped';

/** A push waits this long for the dashboard at most: a slow or stalled dashboard must not hold the health check. */
export const UI_STATUS_PUSH_TIMEOUT_MS = 5000;

/** What the UI last accepted per app, from a power action or a health check: a check sends only a change. */
const lastAccepted = new Map<string, UIRuntimeStatus>();

/**
 * What a health check tells the drawer: running is healthy, unhealthy and crash-looping are unhealthy. Starting,
 * maintenance and unknown (an app stopped on purpose, a probe that could not run, an app another operation holds)
 * change nothing: the last power action's status stays.
 */
export function uiStatusForProbe(state: string): 'healthy' | 'unhealthy' | null {
  if (state === 'running') return 'healthy';
  if (state === 'unhealthy' || state === 'crash-looping') return 'unhealthy';
  return null;
}

let uiStart: string | null = null;

/**
 * The dashboard container's start (`last_used_at`) as a health check's round listed it. A new start (a restart, a
 * recreated container) forgets what the dashboard accepted, so the next check sends every app's status once again.
 */
export function observeUIStart(start: string | null): void {
  if (!start) return;
  if (uiStart !== null && uiStart !== start) lastAccepted.clear();
  uiStart = start;
}

/**
 * Sends what a health check found when it differs from what the UI last accepted. The first check after the Control
 * Panel starts, or after the dashboard restarted (`observeUIStart`), sends every app once; a push the UI refused is sent
 * again on the next check.
 */
export async function pushProbeStatusToUI(appId: string, state: string): Promise<boolean> {
  const status = uiStatusForProbe(state);
  if (!status || lastAccepted.get(appId) === status) return false;
  return await pushAppRuntimeStatusToUI(appId, status);
}

export async function pushAppRuntimeStatusToUI(
  appId: string,
  status: UIRuntimeStatus,
): Promise<boolean> {
  const uiIP = await getContainerIP(UI_CONTAINER);
  const bridgeToken = readBridgeToken();
  if (!uiIP || !bridgeToken) return false;

  try {
    const response = await fetch(`http://${uiIP}:3000/api/v1/apps/${encodeURIComponent(appId)}/status`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-UI-Bridge-Token': bridgeToken,
      },
      body: JSON.stringify({ status }),
      signal: AbortSignal.timeout(UI_STATUS_PUSH_TIMEOUT_MS),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      console.warn(`[ui-app-status] UI status push failed for ${appId}: ${response.status} ${bodyExcerpt(body)}`);
      return false;
    }
    lastAccepted.set(appId, status);
    return true;
  } catch (error) {
    console.warn(`[ui-app-status] UI status push failed for ${appId}:`, error);
    return false;
  }
}

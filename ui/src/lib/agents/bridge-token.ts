/**
 * The agent bridge's key: youeye-api's own key for the dashboard (`X-Agent-Bridge-Token`), written by Spine to
 * /etc/youeye/agent-bridge-token. Read at each request, so a renewed key holds at once; a box without youeye-api has no
 * file, and every agent bridge request is refused.
 */

import { readFileSync } from "fs";
import { secretEquals } from "../../../../shared/secret-equals";

export const AGENT_BRIDGE_TOKEN_PATH = "/etc/youeye/agent-bridge-token";

function agentBridgeToken(): string | null {
  try {
    return readFileSync(AGENT_BRIDGE_TOKEN_PATH, "utf-8").trim() || null;
  } catch {
    return null;
  }
}

/** Whether the request carries youeye-api's key for the dashboard, compared in constant time. */
export function verifyAgentBridgeToken(request: { headers: Pick<Headers, "get"> }): boolean {
  return secretEquals(request.headers.get("x-agent-bridge-token"), agentBridgeToken());
}

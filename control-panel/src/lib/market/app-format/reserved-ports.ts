/**
 * Host ports an app may never take on the box's address (manifest `ports:`, the install dialog, an app's Ports
 * section, the CLI): one list, so the format, the engine and the screens refuse the same numbers.
 *
 * - Everything below 1024 (the box's own SSH, DNS, HTTP and HTTPS among them).
 * - 3000–3004: the dashboard and the doorways apps reach the box's services through.
 * - 5353: mDNS. 3702 and 5357: Windows discovery (File Explorer's Network). 5432: PostgreSQL's doorway.
 * - 8443, 47080, 47443: the box's own services.
 */

export const LOWEST_APP_HOST_PORT = 1024;

/** Where office apps reach Drive, at their own network's gateway. */
export const DRIVE_WOPI_PORT = 3004;

export const RESERVED_HOST_PORTS: readonly number[] = [3000, 3001, 3002, 3003, DRIVE_WOPI_PORT, 3702, 5353, 5357, 5432, 8443, 47080, 47443];

/** Kept for the box only since 0.11: an app may have opened one before. */
const RESERVED_LATER: readonly number[] = [DRIVE_WOPI_PORT, 3702, 5357];

/** True when an install record or an installed app's manifest may hold `port`: one from before it was reserved stays listed, so its owner can close it. */
export function isRecordableHostPort(port: number): boolean {
  return !isReservedHostPort(port) || RESERVED_LATER.includes(port);
}

/** True when no app may open `port` on the box. */
export function isReservedHostPort(port: number): boolean {
  return !Number.isInteger(port) || port < LOWEST_APP_HOST_PORT || port > 65535 || RESERVED_HOST_PORTS.includes(port);
}

/**
 * True when the box can't share `port` with an app that has had it. On 3004 an app keeps its place on the box's address:
 * the box listens on each app network's gateway only. (Windows discovery needs the whole of 3702 and 5357.)
 */
export function reservedOnInstalledBox(port: number): boolean {
  return port !== DRIVE_WOPI_PORT && isReservedHostPort(port);
}

/** Why `port` is refused, in plain words (null when it is not). */
export function reservedHostPortReason(port: number): string | null {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return 'a port is a whole number from 1024 to 65535';
  if (port < LOWEST_APP_HOST_PORT) return `ports below ${LOWEST_APP_HOST_PORT} are kept for the box itself`;
  if (RESERVED_HOST_PORTS.includes(port)) return `port ${port} is kept for the box's own services`;
  return null;
}

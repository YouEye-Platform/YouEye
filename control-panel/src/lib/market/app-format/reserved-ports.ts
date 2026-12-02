/**
 * Host ports an app may never take on the box's address (manifest `ports:`, the install dialog, an app's Ports
 * section, the CLI): one list, so the format, the engine and the screens refuse the same numbers.
 *
 * - Everything below 1024 (the box's own SSH, DNS, HTTP and HTTPS among them).
 * - 3000–3003: the dashboard and the doorways apps reach the box's services through.
 * - 5353: mDNS. 5432: PostgreSQL's doorway. 8443, 47080, 47443: the box's own services.
 */

export const LOWEST_APP_HOST_PORT = 1024;

export const RESERVED_HOST_PORTS: readonly number[] = [3000, 3001, 3002, 3003, 5353, 5432, 8443, 47080, 47443];

/** True when no app may open `port` on the box. */
export function isReservedHostPort(port: number): boolean {
  return !Number.isInteger(port) || port < LOWEST_APP_HOST_PORT || port > 65535 || RESERVED_HOST_PORTS.includes(port);
}

/** Why `port` is refused, in plain words (null when it is not). */
export function reservedHostPortReason(port: number): string | null {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return 'a port is a whole number from 1024 to 65535';
  if (port < LOWEST_APP_HOST_PORT) return `ports below ${LOWEST_APP_HOST_PORT} are kept for the box itself`;
  if (RESERVED_HOST_PORTS.includes(port)) return `port ${port} is kept for the box's own services`;
  return null;
}

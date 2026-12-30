/**
 * Whether a request came through one of Caddy's routes (the box's own address, a phone, the internet) or straight from
 * a container of the box. Next adds `x-forwarded-*` to every request, so the launcher
 * (`scripts/bundle-node-runtime.mjs`) reports what the client sent before Next saw it. Without the launcher:
 * development is not forwarded, a production server always is (fail closed). Same rule as
 * `control-panel/src/lib/auth/peer.ts`.
 */
export const PEER_HEADER_FLAG = "YOUEYE_PEER_HEADER";
export const FORWARDED_HEADER = "x-youeye-forwarded";

export function cameThroughProxy(headers: Pick<Headers, "get">): boolean {
  if (process.env[PEER_HEADER_FLAG] !== "1") return process.env.NODE_ENV === "production";
  return headers.get(FORWARDED_HEADER) !== "0";
}

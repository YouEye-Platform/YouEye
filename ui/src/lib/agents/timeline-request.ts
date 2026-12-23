/**
 * A request from YouEye ID about a person's timeline key for their AI agents (app/api/agent-timeline; docs/youeye-id.md,
 * "Timeline entries for agents"). YouEye ID signs each one with its OAuth key: a JWT of type
 * `youeye-agent-timeline+jwt` for audience `youeye-ui-agent-timeline`, issued as the dashboard's own sign-in issuer,
 * naming the person (`sub`), the action (`act`: wrap or status) and the SHA-256 of the body (`bh`), for a minute,
 * used once. The keys are YouEye ID's own
 * (/oauth/jwks on its internal address), as for the dashboard's sign-in (lib/auth/id-token.ts).
 */

import { createHash } from "node:crypto";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";

export const TIMELINE_REQUEST_AUDIENCE = "youeye-ui-agent-timeline";
export const TIMELINE_REQUEST_TYPE = "youeye-agent-timeline+jwt";
/** The dashboard's client at YouEye ID: the requests are issued as its issuer. */
const DASHBOARD_CLIENT = "youeye-ui";

type Keys = { issuer: string; keys: JWTVerifyGetKey };

const holderKey = Symbol.for("youeye.ui.agent-timeline-request");
const holder = globalThis as typeof globalThis & {
  [holderKey]?: { keys?: Keys & { at: number }; seen: Map<string, number>; override?: () => Promise<Keys> };
};
function state() {
  holder[holderKey] ??= { seen: new Map() };
  return holder[holderKey];
}

/** For specs: the issuer and keys to check requests with (undefined puts YouEye ID's back). */
export function setTimelineRequestKeys(keys: (() => Promise<Keys>) | undefined): void {
  const s = state();
  s.override = keys;
  s.keys = undefined;
  s.seen.clear();
}

async function identityKeys(): Promise<Keys> {
  const s = state();
  if (s.override) return s.override();
  if (s.keys && Date.now() - s.keys.at < 10 * 60_000) return s.keys;
  const base = (process.env.IDENTITY_INTERNAL_URL || process.env.IDENTITY_URL || "").replace(/\/$/, "");
  if (!base) throw new Error("YouEye ID is not configured");
  const response = await fetch(`${base}/application/o/${DASHBOARD_CLIENT}/.well-known/openid-configuration`, {
    cache: "no-store", signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error("YouEye ID discovery unavailable");
  const discovery = await response.json() as { issuer?: unknown };
  if (typeof discovery.issuer !== "string" || !discovery.issuer) throw new Error("YouEye ID discovery is incomplete");
  s.keys = { issuer: discovery.issuer, keys: createRemoteJWKSet(new URL("/oauth/jwks", `${base}/`)), at: Date.now() };
  return s.keys;
}

/**
 * The person a request is about, when YouEye ID signed it for this body and `action`; null otherwise. A request seen before (its
 * `jti`) is refused: each is used once.
 */
export async function verifyTimelineRequest(authorization: string | null, body: string, action: string): Promise<string | null> {
  const token = /^Bearer ([A-Za-z0-9._-]{20,8192})$/.exec(authorization ?? "")?.[1];
  if (!token) return null;
  let payload;
  try {
    const { issuer, keys } = await identityKeys();
    ({ payload } = await jwtVerify(token, keys, {
      issuer, audience: TIMELINE_REQUEST_AUDIENCE, typ: TIMELINE_REQUEST_TYPE, algorithms: ["RS256"],
      requiredClaims: ["sub", "exp", "iat", "jti"], maxTokenAge: "2m",
    }));
  } catch {
    return null;
  }
  if (payload.bh !== createHash("sha256").update(body, "utf8").digest("base64url") || payload.act !== action) return null;
  const jti = String(payload.jti);
  const { seen } = state();
  const now = Date.now();
  for (const [id, until] of seen) if (until < now) seen.delete(id);
  if (seen.has(jti) || seen.size > 10_000) return null;
  seen.set(jti, now + 3 * 60_000);
  return typeof payload.sub === "string" ? payload.sub : null;
}

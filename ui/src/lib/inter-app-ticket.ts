/**
 * One-use tickets for a request the box itself sends to an app (today: the home's Weather wallpaper
 * asking Weather for the current conditions). The box has no way to sign a person in to an app from
 * the server, so it sends a ticket instead; the app redeems it with its own app credential at
 * POST /api/apps/v1/inter-app-ticket and learns whose request it is. A ticket works once, for the app
 * and the request type it was issued for, within a minute.
 */

import { randomBytes } from "node:crypto";

export const TICKET_HEADER = "X-YouEye-Inter-App-Ticket";
export const TICKET_TTL_MS = 60_000;

interface Ticket {
  toAppId: string;
  identityId: string;
  requestType: string;
  expires: number;
}

const store: Map<string, Ticket> = ((globalThis as { __youeyeInterAppTickets?: Map<string, Ticket> })
  .__youeyeInterAppTickets ??= new Map());

function prune(now: number) {
  for (const [key, ticket] of store) if (ticket.expires <= now) store.delete(key);
}

export function issueInterAppTicket(
  grant: { toAppId: string; identityId: string; requestType: string },
  now = Date.now(),
): string {
  prune(now);
  const ticket = randomBytes(32).toString("base64url");
  store.set(ticket, { ...grant, expires: now + TICKET_TTL_MS });
  return ticket;
}

/** Whose request a ticket carries, for the app presenting it; null when it is unknown, used, expired or another app's. */
export function redeemInterAppTicket(
  ticket: unknown,
  appId: string,
  now = Date.now(),
): { identityId: string; requestType: string } | null {
  if (typeof ticket !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(ticket)) return null;
  const found = store.get(ticket);
  if (!found) return null;
  store.delete(ticket);
  if (found.expires <= now || found.toAppId !== appId) return null;
  return { identityId: found.identityId, requestType: found.requestType };
}

/** Drops a ticket the app never redeemed (its answer came back or the request failed). */
export function dropInterAppTicket(ticket: string) {
  store.delete(ticket);
}

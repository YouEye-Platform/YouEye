/**
 * Clearing and reading notifications in bulk: `POST /api/v1/notifications/clear` and `/read` take one of
 * `{ ids: [...] }`, `{ app: <group> }` or `{ all: true }`, with an optional `before` (ISO time): only rows created at
 * or before it, so one that arrived while the person looked stays. Pure: the body check and the conditions it makes,
 * which `lib/db/queries/notifications.ts` turns into SQL.
 */

import { groupAppIds, notificationGroup } from "./surface";

export type BulkTarget = { ids: string[] } | { group: string } | { all: true };

export interface BulkRequest {
  target: BulkTarget;
  /** Only rows created at or before this time. */
  before?: Date;
}

/** The conditions of one bulk change, always for one person. */
export interface BulkConditions {
  userId: string;
  /** Only these rows. */
  ids?: string[];
  /** Only rows of one group: these `app_id` values, and rows with no app when `includeNull`. */
  appIds?: string[];
  includeNull?: boolean;
  /**
   * Only rows created before this instant (exclusive): `before` plus one millisecond, as the time a browser holds has
   * milliseconds and the database's has microseconds (the newest shown row itself must count as "at or before").
   */
  createdBefore?: Date;
  /** Leave out the rows the person does not see (an app they turned off); not for a list of ids they saw. */
  visibleOnly: boolean;
}

export const MAX_IDS = 500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Checks a bulk body. A body with none of `ids`, `app` and `all`, or more than one of them, is refused. */
export function parseBulkBody(body: unknown): { ok: true; request: BulkRequest } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "Expected a JSON object" };
  const b = body as Record<string, unknown>;
  const given = ["ids", "app", "all"].filter((key) => b[key] !== undefined);
  if (given.length !== 1) return { ok: false, error: "Give exactly one of ids, app or all" };

  let before: Date | undefined;
  if (b.before !== undefined && b.before !== null) {
    if (typeof b.before !== "string" || Number.isNaN(Date.parse(b.before))) {
      return { ok: false, error: "before must be an ISO time" };
    }
    before = new Date(b.before);
  }

  if (b.ids !== undefined) {
    if (!Array.isArray(b.ids) || b.ids.length === 0 || b.ids.length > MAX_IDS
      || !b.ids.every((id) => typeof id === "string" && UUID.test(id))) {
      return { ok: false, error: `ids must be 1 to ${MAX_IDS} notification ids` };
    }
    return { ok: true, request: { target: { ids: [...new Set(b.ids as string[])] }, before } };
  }
  if (b.app !== undefined) {
    if (typeof b.app !== "string" || !b.app.trim()) return { ok: false, error: "app must be an app's group" };
    return { ok: true, request: { target: { group: notificationGroup(b.app) }, before } };
  }
  if (b.all !== true) return { ok: false, error: "all must be true" };
  return { ok: true, request: { target: { all: true }, before } };
}

/** The conditions a bulk request means for one person. */
export function bulkConditions(userId: string, request: BulkRequest): BulkConditions {
  const conditions: BulkConditions = { userId, visibleOnly: !("ids" in request.target) };
  if ("ids" in request.target) conditions.ids = request.target.ids;
  if ("group" in request.target) Object.assign(conditions, groupAppIds(request.target.group));
  if (request.before) conditions.createdBefore = new Date(request.before.getTime() + 1);
  return conditions;
}

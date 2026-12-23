/**
 * The person's timeline entries for an AI agent they gave them to (app/api/agent-bridge, POST timeline/entries and
 * timeline/entry; docs/youeye-id.md, "Timeline entries for agents"). `access` is what YouEye ID gave youeye-api for
 * this call: the timeline key wrapped to the agent's seal key, and the seal key's private half from the agent's own
 * credential. Unwrapped for this request only, never kept.
 */

import { findUserByIdentityId } from "@/lib/db/queries/users";
import { getTimelineEntries, getTimelineEntry, type DecryptedTimelineEntry } from "@/lib/db/queries/timeline";
import { currentTimelineKey, getPrivateKey } from "@/lib/crypto/pin-session";
import { timelineWrapContext, unwrapWithSealKey } from "../../../../shared/agent-timeline-seal";
import { isUuid } from "../../../../shared/admission";

const PARTS = new Set(["history", "future", "imported"]);
/** The longest text of an entry an agent gets (longer ones end in "…"). */
const MAX_TEXT = 2000;

/** Strings of an entry's `data` and `tags` cut to MAX_TEXT, nesting cut at 4 levels and 100 items. */
function clipped(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}…` : value;
  if (value === null || typeof value !== "object") return value;
  if (depth >= 4) return Array.isArray(value) ? [] : {};
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => clipped(item, depth + 1));
  return Object.fromEntries(Object.entries(value).slice(0, 100).map(([key, item]) => [key.slice(0, 200), clipped(item, depth + 1)]));
}

/** An entry as an agent reads it: what it is, when, from which app, and its content. */
function agentEntry(row: DecryptedTimelineEntry) {
  const entry = row.entry;
  return {
    id: row.id,
    part: row.collection,
    added: row.created_at ? row.created_at.toISOString() : "",
    when: typeof entry.timestamp === "string" ? entry.timestamp : "",
    app: typeof entry.app_id === "string" ? entry.app_id : "",
    type: typeof entry.entry_type === "string" ? entry.entry_type : "",
    title: clipped(typeof entry.title === "string" ? entry.title : ""),
    tags: clipped(entry.tags ?? {}),
    data: clipped(entry.data ?? {}),
    // Apps send it as they like: only a text is the agent's `importedFrom`.
    ...(typeof entry.import_source === "string" && entry.import_source ? { importedFrom: clipped(entry.import_source) } : {}),
  };
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2}))?$/;

type Filters = { part?: string; app?: string; entryType?: string; from?: string; to?: string; sort: "asc" | "desc"; limit: number; offset: number };

/** The filters of a read; a string naming what is wrong when one is given that cannot be used (never dropped). */
function readFilters(value: unknown): Filters | string {
  const filters = (value ?? {}) as Record<string, unknown>;
  if (typeof filters !== "object" || Array.isArray(filters)) return "filters is an object";
  const text = (name: string, max: number) => {
    const given = filters[name];
    if (given === undefined || given === "") return { ok: undefined };
    return typeof given === "string" && given.length <= max ? { ok: given } : null;
  };
  const part = text("part", 20);
  if (!part || (part.ok && !PARTS.has(part.ok))) return "part is history, future or imported";
  const app = text("app", 100);
  const type = text("type", 100);
  if (!app || !type) return "app and type are texts of at most 100 characters";
  const from = text("from", 40);
  const to = text("to", 40);
  for (const when of [from, to]) {
    if (!when || (when.ok && (!ISO_DATE.test(when.ok) || Number.isNaN(Date.parse(when.ok))))) return "from and to are ISO 8601 dates or times";
  }
  if (filters.sort !== undefined && filters.sort !== "asc" && filters.sort !== "desc") return "sort is asc or desc";
  for (const name of ["limit", "offset"]) {
    if (filters[name] !== undefined && !Number.isInteger(filters[name])) return "limit and offset are whole numbers";
  }
  return {
    part: part.ok, app: app.ok, entryType: type.ok, from: from!.ok, to: to!.ok, sort: filters.sort === "asc" ? "asc" : "desc",
    limit: Math.max(1, Math.min(50, Number.isInteger(filters.limit) ? Number(filters.limit) : 20)),
    offset: Math.max(0, Math.min(100_000, Number.isInteger(filters.offset) ? Number(filters.offset) : 0)),
  };
}

/** The person's keys for this request, from what the agent's access carries; null when it no longer opens them. */
async function unlocked(userId: string, identityId: string, access: unknown): Promise<{ key: CryptoKey; privateKey?: CryptoKey } | null> {
  const { keyId, privateKey, wrapped } = (access ?? {}) as Record<string, unknown>;
  if (typeof keyId !== "string" || typeof privateKey !== "string" || typeof wrapped !== "string" || keyId.length > 64) return null;
  const raw = unwrapWithSealKey(privateKey, wrapped, timelineWrapContext(identityId, keyId));
  if (!raw) return null;
  try {
    const key = await currentTimelineKey(userId, raw);
    if (!key) return null;
    return { key, privateKey: (await getPrivateKey(userId, key)) ?? undefined };
  } finally {
    raw.fill(0);
  }
}

/**
 * Bring the person's timeline index up to date while their key is at hand (they typed their PIN to let an agent read
 * the entries), so the agent's first read does not open thousands of entries within its request. Never throws.
 */
export async function prepareAgentReads(userId: string, key: CryptoKey): Promise<void> {
  try {
    await getTimelineEntries(userId, key, { limit: 0, privateKey: (await getPrivateKey(userId, key)) ?? undefined });
  } catch (error) {
    console.warn("[agent-timeline] the timeline index was not prepared:", error instanceof Error ? error.message : error);
  }
}

/** The answer to one read: its HTTP status and body. 409 {stale}: the access no longer opens the entries (a new PIN since). */
export async function agentTimelineRead(
  identityId: string, which: "entries" | "entry", body: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const filters = which === "entries" ? readFilters(body.filters) : null;
  if (typeof filters === "string") return { status: 400, body: { error: filters } };
  if (which === "entry" && !isUuid(body.id)) return { status: 400, body: { error: "id is an entry's id" } };
  const user = await findUserByIdentityId(identityId);
  const keys = user ? await unlocked(user.id, identityId, body.access) : null;
  if (!user || !keys) return { status: 409, body: { stale: true, error: "This access no longer opens the timeline" } };
  if (which === "entry") {
    const row = await getTimelineEntry(String(body.id), user.id, keys.key, keys.privateKey);
    return row ? { status: 200, body: { entry: agentEntry(row) } } : { status: 404, body: { error: "No such entry" } };
  }
  const { part, limit, offset, ...rest } = filters!;
  const { entries, total } = await getTimelineEntries(user.id, keys.key, { collection: part, limit, offset, privateKey: keys.privateKey, ...rest });
  return { status: 200, body: { entries: entries.map(agentEntry), total, offset, limit } };
}

/**
 * Timeline Queries
 *
 * CRUD for timeline entries with encryption/decryption.
 * All entry content is encrypted at rest using AES-256-GCM.
 */

import { db, ensureSchema } from "@/db";
import { timelineEntries } from "@/db/schema";
import { eq, and, desc, asc } from "drizzle-orm";
import { withTimelineUserLock } from "../timeline-lock";
import { admitTimelineWrite } from "./timeline-collection";
import { userEncryptionKeys } from "@/db/schema";
import { encrypt, hybridEncrypt, hashKey, exportPublicKey } from "@/lib/crypto/encryption";
import { openTimelineRow, openTimelineRows, timelineFacts, type TimelineRow } from "./timeline-index";

/** The plaintext content stored inside encrypted blobs */
export interface TimelineEntryData {
  app_id: string;
  entry_type: string;
  title: string;
  timestamp: string; // ISO 8601
  /** Lean URL path on the source app for rendering a rich embed card.
   *  Example: "/embed/timeline/movie-viewed?id=550&type=movie"
   *  UI constructs full URL: https://{app}.{domain}{embed_path}
   *  If the app is unavailable, falls back to rendering from `data`. */
  embed_path?: string;
  info_card?: {
    card_type: string;
    endpoint: string;
  };
  tags: Record<string, unknown>;
  /** Structured entry content — the real timeline data.
   *  Standard fields apps SHOULD populate:
   *    description?: string   — text snippet / overview
   *    thumbnail_url?: string — poster, screenshot, favicon
   *    url?: string           — original external URL
   *  Plus any app-specific fields (tmdb_id, rating, query, etc.)
   *  This data is programmatically accessible (MCP, AI agents, search). */
  data: Record<string, unknown>;
  // Import-specific fields
  import_source?: string;
  original_id?: string;
  original_timestamp?: string;
}

/** A decrypted timeline entry for client consumption */
export interface DecryptedTimelineEntry {
  id: string;
  user_id: string;
  collection: string;
  created_at: Date | null;
  entry: TimelineEntryData;
}

/** Every persistence path is fenced against disable/re-enable and key rotation. */
export async function createTimelineEntry(
  userId: string, collection: "history" | "future" | "imported",
  entryData: TimelineEntryData, encryptionKey: CryptoKey, collectionRevision?: string,
): Promise<string> {
  return withTimelineUserLock(userId, async (tx) => {
    await admitTimelineWrite(userId, collectionRevision, entryData.timestamp, tx);
    const [key] = await tx.select().from(userEncryptionKeys).where(eq(userEncryptionKeys.userId, userId));
    if (!key || await hashKey(encryptionKey) !== key.keyHash) throw new Error("Encryption session changed; unlock again");
    const { ciphertext, nonce } = await encrypt(JSON.stringify(entryData), encryptionKey);
    const [row] = await tx.insert(timelineEntries).values({ userId, collection, encryptedBlob: ciphertext, nonce }).returning({ id: timelineEntries.id });
    return row.id;
  });
}
export async function createHybridTimelineEntry(
  userId: string, collection: "history" | "future" | "imported",
  entryData: TimelineEntryData, publicKey: CryptoKey, collectionRevision?: string,
): Promise<string> {
  return withTimelineUserLock(userId, async (tx) => {
    await admitTimelineWrite(userId, collectionRevision, entryData.timestamp, tx);
    const [key] = await tx.select().from(userEncryptionKeys).where(eq(userEncryptionKeys.userId, userId));
    if (!key?.publicKey || await exportPublicKey(publicKey) !== key.publicKey) throw new Error("Encryption key changed; retry the action");
    const { ciphertext, nonce, wrappedKey } = await hybridEncrypt(JSON.stringify(entryData), publicKey);
    const [row] = await tx.insert(timelineEntries).values({
      userId, collection, encryptedBlob: ciphertext, nonce, encryptionType: "hybrid", wrappedKey,
    }).returning({ id: timelineEntries.id });
    return row.id;
  });
}

/** Read and decrypt timeline entries with optional filtering */
export async function getTimelineEntries(
  userId: string,
  encryptionKey: CryptoKey,
  options: {
    collection?: string;
    limit?: number;
    offset?: number;
    app?: string;
    entryType?: string;
    tag?: string; // "key:value" format
    from?: string; // ISO date
    to?: string; // ISO date
    sort?: "asc" | "desc";
    privateKey?: CryptoKey; // RSA private key for hybrid entries
  } = {}
): Promise<{ entries: DecryptedTimelineEntry[]; total: number }> {
  await ensureSchema();

  const {
    collection,
    limit = 50,
    offset = 0,
    app,
    entryType,
    tag,
    from,
    to,
    sort = "desc",
    privateKey,
  } = options;

  // The entries' rows without their content, as the database orders them.
  const all = await db
    .select({
      id: timelineEntries.id, collection: timelineEntries.collection, createdAt: timelineEntries.createdAt,
      nonce: timelineEntries.nonce, encryptionType: timelineEntries.encryptionType,
    })
    .from(timelineEntries)
    .where(eq(timelineEntries.userId, userId))
    .orderBy(
      sort === "asc"
        ? asc(timelineEntries.createdAt)
        : desc(timelineEntries.createdAt)
    );
  // Without the RSA private key the hybrid entries can't be read.
  const heads = all.filter((head) => (!collection || head.collection === collection)
    && (head.encryptionType !== "hybrid" || privateKey));

  // Filter and sort by the index; only the entries answered are opened (and, for a tag, those it has to look into).
  const keys = { key: encryptionKey, privateKey };
  const facts = await timelineFacts(userId, all, heads, keys);
  const when = (id: string) => new Date(facts.get(id)!.timestamp as string);
  // Entries that fail to decrypt (corrupted or wrong key) have no facts and are left out.
  let ids = heads.map((head) => head.id).filter((id) => facts.has(id));

  if (app) {
    ids = ids.filter((id) => facts.get(id)!.app === app);
  }

  if (entryType) {
    ids = ids.filter((id) => facts.get(id)!.type === entryType);
  }

  if (from) {
    const fromDate = new Date(from);
    ids = ids.filter((id) => when(id) >= fromDate);
  }

  if (to) {
    const toDate = new Date(to);
    ids = ids.filter((id) => when(id) <= toDate);
  }

  if (tag) {
    const [tagKey, tagValue] = tag.split(":");
    const tagged = new Set<string>();
    await openTimelineRows(ids, keys, (row, entry) => {
      const val = entry.tags?.[tagKey];
      if (tagValue === undefined ? val !== undefined : String(val) === tagValue) tagged.add(row.id);
    });
    ids = ids.filter((id) => tagged.has(id));
  }

  // Sort by entry timestamp (not DB timestamp)
  const times = new Map(ids.map((id) => [id, when(id).getTime()]));
  ids.sort((a, b) => {
    const aTime = times.get(a)!;
    const bTime = times.get(b)!;
    return sort === "asc" ? aTime - bTime : bTime - aTime;
  });

  // Paginate. An entry of the page deleted or damaged since the index was read makes room for the next one.
  for (;;) {
    const page = ids.slice(offset, offset + limit);
    const opened = new Map<string, DecryptedTimelineEntry>();
    await openTimelineRows(page, keys, (row, entry) => opened.set(row.id, decryptedEntry(row, entry)));
    if (opened.size === page.length) return { entries: page.map((id) => opened.get(id)!), total: ids.length };
    const missing = new Set(page.filter((id) => !opened.has(id)));
    ids = ids.filter((id) => !missing.has(id));
  }
}

function decryptedEntry(row: TimelineRow, entry: TimelineEntryData): DecryptedTimelineEntry {
  return { id: row.id, user_id: row.userId, collection: row.collection, created_at: row.createdAt, entry };
}

/** Get a single timeline entry by ID */
export async function getTimelineEntry(
  entryId: string,
  userId: string,
  encryptionKey: CryptoKey,
  privateKey?: CryptoKey
): Promise<DecryptedTimelineEntry | null> {
  await ensureSchema();

  const [row] = await db
    .select()
    .from(timelineEntries)
    .where(
      and(eq(timelineEntries.id, entryId), eq(timelineEntries.userId, userId))
    )
    .limit(1);

  if (!row) return null;

  const entry = await openTimelineRow(row, { key: encryptionKey, privateKey });
  return entry && decryptedEntry(row, entry);
}

/** Delete a timeline entry */
export async function deleteTimelineEntry(
  entryId: string,
  userId: string
): Promise<boolean> {
  await ensureSchema();

  const result = await db
    .delete(timelineEntries)
    .where(
      and(eq(timelineEntries.id, entryId), eq(timelineEntries.userId, userId))
    )
    .returning({ id: timelineEntries.id });

  return result.length > 0;
}

/** Update a future timeline entry (re-encrypt with new data) */
export async function updateTimelineEntry(
  entryId: string,
  userId: string,
  entryData: Partial<TimelineEntryData>,
  encryptionKey: CryptoKey,
  privateKey?: CryptoKey,
  collectionRevision?: string
): Promise<boolean> {
  return withTimelineUserLock(userId, async (tx) => {
  await admitTimelineWrite(userId, collectionRevision, new Date().toISOString(), tx);
  const [key] = await tx.select().from(userEncryptionKeys).where(eq(userEncryptionKeys.userId, userId));
  if (!key || await hashKey(encryptionKey) !== key.keyHash) throw new Error("Encryption session changed; unlock again");

  // Get existing entry
  const existing = await getTimelineEntry(entryId, userId, encryptionKey, privateKey);
  if (!existing) return false;

  // Only future entries can be updated
  if (existing.collection !== "future") return false;

  // Merge data
  const merged: TimelineEntryData = {
    ...existing.entry,
    ...entryData,
    tags: { ...existing.entry.tags, ...(entryData.tags ?? {}) },
    data: { ...existing.entry.data, ...(entryData.data ?? {}) },
  };

  // Re-encrypt with the PIN's key, whichever way the entry was encrypted before (an app's entry is "hybrid"): the row
  // says how to open it, so it changes with the text.
  const plaintext = JSON.stringify(merged);
  const { ciphertext, nonce } = await encrypt(plaintext, encryptionKey);

  const result = await tx
    .update(timelineEntries)
    .set({ encryptedBlob: ciphertext, nonce, encryptionType: "pin", wrappedKey: null })
    .where(
      and(eq(timelineEntries.id, entryId), eq(timelineEntries.userId, userId))
    )
    .returning({ id: timelineEntries.id });

  return result.length > 0;
  });
}

/** Get entry counts per collection for a user */
export async function getTimelineCounts(
  userId: string
): Promise<{ history: number; future: number; imported: number }> {
  await ensureSchema();

  const rows = await db
    .select({ collection: timelineEntries.collection })
    .from(timelineEntries)
    .where(eq(timelineEntries.userId, userId));

  const counts = { history: 0, future: 0, imported: 0 };
  for (const row of rows) {
    if (row.collection in counts) {
      counts[row.collection as keyof typeof counts]++;
    }
  }
  return counts;
}

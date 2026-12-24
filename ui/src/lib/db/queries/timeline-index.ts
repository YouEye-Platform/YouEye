/**
 * A person's timeline index: for each entry, what a read filters and sorts by (its own time, its app and its type),
 * so that a read opens only the entries it answers. Entries are encrypted, their times too, and opening one an app
 * added while the person was away takes an RSA operation: reading thousands of them for one page took longer than an
 * AI agent's request may.
 *
 * It is one row per person (`timeline_index`), encrypted with the key their PIN makes, as the entries are. It is only
 * a shortcut: each line names the nonce of the entry it was read from, so a changed entry is opened again, one that is
 * gone is dropped at the next read, and an index that is missing or does not open is made again. An older dashboard
 * ignores it.
 */

import { db } from "@/db";
import { timelineEntries, timelineIndex, userEncryptionKeys } from "@/db/schema";
import { eq, inArray } from "drizzle-orm";
import { withTimelineUserLock, type TimelineTransaction } from "../timeline-lock";
import { decrypt, encrypt, hashKey, hybridDecrypt } from "@/lib/crypto/encryption";
import type { TimelineEntryData } from "./timeline";

export type TimelineRow = typeof timelineEntries.$inferSelect;
export interface TimelineKeys { key: CryptoKey; privateKey?: CryptoKey }
/** What a read filters and sorts by, as the entry holds it (an app may have sent anything). */
export interface TimelineFacts { timestamp: unknown; app: unknown; type: unknown }
/** An entry's row without its content. */
export interface TimelineHead { id: string; collection: string; createdAt: Date | null; nonce: string; encryptionType: string | null }

/** Entries a read may open again each time before the index is written again. */
const UNSAVED = 50;
/** Rows read at once, and entries opened at once (the dashboard's four crypto threads serve everyone). */
const BATCH = 500;
const AT_ONCE = 3;
/** Longer facts are not kept: the entry is opened at each read. */
const MAX_FACTS = 1000;

type Lines = Record<string, [nonce: string, timestamp: string, app: string, type: string]>;

/** An entry's content; null when these keys do not open it (damaged, or added while the person was away and no private key). */
export async function openTimelineRow(row: TimelineRow, { key, privateKey }: TimelineKeys): Promise<TimelineEntryData | null> {
  if (row.encryptionType === "hybrid" && row.wrappedKey && privateKey) {
    try {
      return JSON.parse(await hybridDecrypt(row.encryptedBlob, row.nonce, row.wrappedKey, privateKey)) as TimelineEntryData;
    } catch { /* The PIN's key, below. */ }
  }
  // Also an app's entry: edited by an older dashboard, its text is under the PIN's key and the row still says "hybrid".
  try {
    return JSON.parse(await decrypt(row.encryptedBlob, row.nonce, key)) as TimelineEntryData;
  } catch {
    return null;
  }
}

/** Open the entries with these ids, a few at a time; one that is gone or does not open is left out. */
export async function openTimelineRows(
  ids: string[], keys: TimelineKeys, opened: (row: TimelineRow, entry: TimelineEntryData) => void,
): Promise<void> {
  for (let start = 0; start < ids.length; start += BATCH) {
    const rows = await db.select().from(timelineEntries).where(inArray(timelineEntries.id, ids.slice(start, start + BATCH)));
    let next = 0;
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      while (next < rows.length) {
        const row = rows[next++];
        const entry = await openTimelineRow(row, keys);
        if (entry) opened(row, entry);
      }
    }));
  }
}

async function readIndex(userId: string, key: CryptoKey, client: typeof db | TimelineTransaction = db): Promise<Lines | null> {
  const [row] = await client.select().from(timelineIndex).where(eq(timelineIndex.userId, userId));
  if (!row) return null;
  try {
    return JSON.parse(await decrypt(row.encryptedIndex, row.nonce, key)) as Lines;
  } catch {
    return null;
  }
}

async function writeIndex(userId: string, lines: Lines, key: CryptoKey, tx: TimelineTransaction): Promise<void> {
  const { ciphertext, nonce } = await encrypt(JSON.stringify(lines), key);
  const set = { encryptedIndex: ciphertext, nonce, updatedAt: new Date() };
  await tx.insert(timelineIndex).values({ userId, ...set }).onConflictDoUpdate({ target: timelineIndex.userId, set });
}

/** With a new PIN, in its transaction: the index under the new key, so the old one opens nothing of it. */
export async function rekeyTimelineIndex(userId: string, from: CryptoKey, to: CryptoKey, tx: TimelineTransaction): Promise<void> {
  const lines = await readIndex(userId, from, tx);
  if (lines) await writeIndex(userId, lines, to, tx);
  else await tx.delete(timelineIndex).where(eq(timelineIndex.userId, userId));
}

/** Write the index, unless the PIN changed meanwhile. A failure only means the entries are opened again next time. */
async function saveIndex(userId: string, lines: Lines, key: CryptoKey): Promise<void> {
  try {
    const mine = await hashKey(key);
    await withTimelineUserLock(userId, async (tx) => {
      const [current] = await tx.select({ keyHash: userEncryptionKeys.keyHash }).from(userEncryptionKeys).where(eq(userEncryptionKeys.userId, userId));
      if (current?.keyHash === mine) await writeIndex(userId, lines, key, tx);
    });
  } catch (error) {
    console.warn("[timeline] the index was not written:", error instanceof Error ? error.message : error);
  }
}

const buildsKey = Symbol.for("youeye.ui.timeline-index-builds");
const holder = globalThis as typeof globalThis & { [buildsKey]?: Map<string, Promise<unknown>> };

/**
 * What a read of the entries `heads` filters and sorts by, by entry id (`all`: every entry of the person, to drop the
 * lines of those that are gone). Entries the index does not hold are opened; when they are many, one request opens
 * them and the others wait for the index it writes. An entry that does not open is left out.
 */
export async function timelineFacts(
  userId: string, all: TimelineHead[], heads: TimelineHead[], keys: TimelineKeys,
): Promise<Map<string, TimelineFacts>> {
  const builds = (holder[buildsKey] ??= new Map());
  const read = async () => {
    const lines = (await readIndex(userId, keys.key)) ?? {};
    return { lines, unread: heads.filter((head) => lines[head.id]?.[0] !== head.nonce) };
  };
  let { lines, unread } = await read();
  const running = unread.length > UNSAVED ? builds.get(userId) : undefined;
  if (running) {
    await running;
    ({ lines, unread } = await read());
  }

  const facts = new Map<string, TimelineFacts>();
  const update = async () => {
    for (const head of unread) delete lines[head.id];
    let added = 0;
    await openTimelineRows(unread.map((head) => head.id), keys, (row, entry) => {
      const { timestamp, app_id: app, entry_type: type } = entry as { timestamp: unknown; app_id: unknown; entry_type: unknown };
      facts.set(row.id, { timestamp, app, type });
      // Apps send what they like: only short texts are kept.
      if (typeof timestamp === "string" && typeof app === "string" && typeof type === "string"
        && timestamp.length + app.length + type.length <= MAX_FACTS) {
        lines[row.id] = [row.nonce, timestamp, app, type];
        added++;
      }
    });
    const there = new Set(all.map((head) => head.id));
    const gone = Object.keys(lines).filter((id) => !there.has(id));
    for (const id of gone) delete lines[id];
    if (added > UNSAVED || gone.length > 0) await saveIndex(userId, lines, keys.key);
  };
  const updating = update();
  if (unread.length > UNSAVED) {
    const build = updating.catch(() => undefined).finally(() => { if (builds.get(userId) === build) builds.delete(userId); });
    builds.set(userId, build);
  }
  await updating;

  for (const head of heads) {
    const line = lines[head.id];
    if (line && !facts.has(head.id)) facts.set(head.id, { timestamp: line[1], app: line[2], type: line[3] });
  }
  return facts;
}

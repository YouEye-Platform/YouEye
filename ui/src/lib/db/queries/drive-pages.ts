import { eq } from "drizzle-orm";
import { db, ensureSchema } from "@/db";
import { systemSettings } from "@/db/schema";
import { drivePagesFromStored, type DrivePages } from "@/lib/drive-pages";

/** Where the keeper's last word about Drive's pages is kept (`lib/drive-pages.ts`). */
const KEY = "drive_pages";

/** Drive's pages as the Control Panel last told them; null: no Drive (or never told). */
export async function getDrivePages(): Promise<DrivePages | null> {
  await ensureSchema();
  const [row] = await db.select().from(systemSettings).where(eq(systemSettings.key, KEY));
  return drivePagesFromStored(row?.value);
}

/** Store the keeper's push; the same state again writes nothing. */
export async function setDrivePages(pages: DrivePages | null): Promise<void> {
  await ensureSchema();
  const value = pages ?? { origin: null };
  const [existing] = await db.select().from(systemSettings).where(eq(systemSettings.key, KEY));
  if (JSON.stringify(existing?.value ?? null) === JSON.stringify(value)) return;
  await db.insert(systemSettings).values({ key: KEY, value })
    .onConflictDoUpdate({ target: systemSettings.key, set: { value, updatedAt: new Date() } });
}

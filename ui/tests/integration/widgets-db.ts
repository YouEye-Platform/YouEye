// Explicit disposable PostgreSQL schema; never changes application rows.
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "../../src/db/schema";

if (!process.env.DATABASE_URL) throw new Error("An explicit test PostgreSQL connection is required");
const namespace = `widgets_test_${crypto.randomUUID().replaceAll("-", "")}`;
const admin = postgres(process.env.DATABASE_URL, { max: 1, onnotice: () => {} });
export const client = postgres(process.env.DATABASE_URL, {
  connection: { search_path: namespace, application_name: namespace },
  onnotice: () => {},
});
export const db = drizzle(client, { schema });
let ready: Promise<void> | undefined;
export function ensureSchema() {
  return ready ||= (async () => {
    await admin.unsafe(`CREATE SCHEMA ${namespace}`);
    await admin.unsafe(`CREATE TABLE ${namespace}.widgets (LIKE public.widgets INCLUDING ALL)`);
    await admin.unsafe(`ALTER TABLE ${namespace}.widgets ADD CHECK (width > 0)`);
    // The column the UI adds at start (src/db/index.ts), for a test database from before pages.
    await admin.unsafe(`ALTER TABLE ${namespace}.widgets ADD COLUMN IF NOT EXISTS page INTEGER NOT NULL DEFAULT 0`);
  })();
}

/** A box as it was before pages: the column dropped, `rows` written as an older build wrote them, then the
 *  column added again the way the UI adds it at start. */
export async function writeBeforePages(userId: string, rows: Array<{ widgetType: string; positionX: number; positionY: number; width: number; height: number }>) {
  await ensureSchema();
  await admin.unsafe(`ALTER TABLE ${namespace}.widgets DROP COLUMN page`);
  for (const r of rows) {
    await admin.unsafe(
      `INSERT INTO ${namespace}.widgets (user_id, widget_type, position_x, position_y, width, height, settings, "order") VALUES ($1, $2, $3, $4, $5, $6, '{}', 0)`,
      [userId, r.widgetType, r.positionX, r.positionY, r.width, r.height],
    );
  }
  await admin.unsafe(`ALTER TABLE ${namespace}.widgets ADD COLUMN IF NOT EXISTS page INTEGER NOT NULL DEFAULT 0`);
}
export async function cleanup() {
  await client.end();
  await admin.unsafe(`DROP SCHEMA IF EXISTS ${namespace} CASCADE`);
  await admin.end();
}

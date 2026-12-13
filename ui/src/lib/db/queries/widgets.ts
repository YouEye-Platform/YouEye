/**
 * Widget Database Queries
 *
 * Functions for reading and saving the user's widget layout.
 * Each user has their own set of widgets with positions, sizes, and settings.
 */

import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db, ensureSchema } from "@/db";
import { widgets } from "@/db/schema";
import { closeUpPages } from "@/lib/hooks/home-pages.mjs";

/** Default widget layout for new users */
const DEFAULT_WIDGETS = [
  {
    widgetType: "server-name",
    positionX: 40,
    positionY: 18,
    width: 15,
    height: 4,
    settings: {},
    order: 0,
  },
  {
    widgetType: "greeting",
    positionX: 30,
    positionY: 32,
    width: 35,
    height: 8,
    settings: {},
    order: 1,
  },
  {
    widgetType: "clock",
    positionX: 82,
    positionY: 5,
    width: 14,
    height: 6,
    settings: {},
    order: 2,
  },
  {
    widgetType: "bookmarks",
    positionX: 25,
    positionY: 80,
    width: 45,
    height: 14,
    settings: {},
    order: 3,
  },
];

/** Widget data shape returned to the client */
export interface WidgetData {
  id: string;
  widgetType: string;
  appId: string | null;
  positionX: number;
  positionY: number;
  width: number;
  height: number;
  settings: Record<string, unknown>;
  order: number;
  /** The desktop home's page (0 is the first; widgets saved before pages are there). */
  page: number;
}

const widgetLayoutSchema = z.array(z.object({
  widgetType: z.string().min(1),
  appId: z.string().nullable().optional(),
  positionX: z.number().finite(),
  positionY: z.number().finite(),
  width: z.number().finite(),
  height: z.number().finite(),
  settings: z.record(z.string(), z.unknown()).optional(),
  order: z.number().int().optional(),
  page: z.number().int().min(0).max(999).optional(),
}));

const homeKeyOf = (settings: unknown) => {
  const key = (settings as { homeKey?: unknown } | null | undefined)?.homeKey;
  return typeof key === "string" ? key : null;
};

/**
 * A layout to save, checked: refused (throws) unless every widget is well formed. A widget without a page (sent by
 * a page open since before pages) keeps the page its saved copy is on (`savedPage`, by its home key), else goes on
 * the first. Pages nothing is on are dropped (the pages after them move down), so the home never keeps an empty page.
 */
export function parseWidgetLayout(widgetData: unknown, savedPage: (homeKey: string) => number | undefined = () => undefined) {
  return closeUpPages(widgetLayoutSchema.parse(widgetData).map((w) => {
    const key = homeKeyOf(w.settings);
    return { ...w, page: w.page ?? (key ? savedPage(key) : undefined) ?? 0 };
  })).widgets;
}

/** Get all widgets for a user. Returns defaults if user has none. */
export async function getUserWidgets(userId: string): Promise<WidgetData[]> {
  await ensureSchema();
  const userWidgets = await db
    .select()
    .from(widgets)
    .where(eq(widgets.userId, userId));

  if (userWidgets.length === 0) {
    // Create default widgets for new user
    const created = await db
      .insert(widgets)
      .values(
        DEFAULT_WIDGETS.map((w) => ({
          userId,
          ...w,
        }))
      )
      .returning();

    return created.map(toWidgetData);
  }

  return userWidgets.map(toWidgetData);
}

/** Save (replace) all widgets for a user */
export async function saveUserWidgets(
  userId: string,
  widgetData: Array<{
    widgetType: string;
    appId?: string | null;
    positionX: number;
    positionY: number;
    width: number;
    height: number;
    settings?: Record<string, unknown>;
    order?: number;
    page?: number;
  }>
): Promise<WidgetData[]> {
  // Validate the complete replacement before touching the saved layout.
  let replacement = parseWidgetLayout(widgetData);
  await ensureSchema();
  return db.transaction(async (tx) => {
    // Serialize replacements even when this account currently has no rows.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`youeye:widgets:${userId}`}, 0))`);
    if (widgetData.some((w) => w.page === undefined)) {
      // Sent without pages (a page left open across the update): each widget stays on the page it is saved on.
      const saved = await tx.select({ settings: widgets.settings, page: widgets.page }).from(widgets).where(eq(widgets.userId, userId));
      const pages = new Map(saved.flatMap((row) => { const key = homeKeyOf(row.settings); return key ? [[key, row.page] as const] : []; }));
      replacement = parseWidgetLayout(widgetData, (key) => pages.get(key));
    }
    await tx.delete(widgets).where(eq(widgets.userId, userId));
    if (replacement.length === 0) return [];

    const created = await tx.insert(widgets).values(
      replacement.map((w, i) => ({
        userId,
        widgetType: w.widgetType,
        appId: w.appId ?? null,
        positionX: w.positionX,
        positionY: w.positionY,
        width: w.width,
        height: w.height,
        settings: w.settings ?? {},
        order: w.order ?? i,
        page: w.page,
      })),
    ).returning();
    return created.map(toWidgetData);
  });
}

/** Map a database widget row to the client-facing shape */
export function toWidgetData(row: typeof widgets.$inferSelect): WidgetData {
  return {
    id: row.id,
    widgetType: row.widgetType,
    appId: row.appId,
    positionX: row.positionX,
    positionY: row.positionY,
    width: row.width,
    height: row.height,
    settings: (row.settings as Record<string, unknown>) ?? {},
    order: row.order ?? 0,
    page: row.page ?? 0,
  };
}

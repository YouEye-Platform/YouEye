/**
 * The studio titles a page or the header's config brings along drawn (`drawnTitle`), so no page waits for a title font.
 * Null for a plain title and for one that can't be drawn here.
 */

import { join } from "node:path";
import { getTranslations } from "next-intl/server";
import { headerTitle } from "@youeye/branding/page-title";
import { drawnTitle, type DrawnTitle } from "@youeye/branding/server";
import type { SiteNameStyle } from "@/lib/db/queries/branding";

export interface SiteTitle {
  name: string;
  style: SiteNameStyle | null;
}

/** What a header shows for `title` on a page called `page` ("" when only the box's own name is wanted). */
export async function drawnHeaderTitle(title: SiteTitle, page: string): Promise<DrawnTitle | null> {
  const shown = headerTitle(title.name, title.style, page);
  return shown.name && shown.style?.mytitle
    ? drawnTitle(shown.name, shown.style.mytitle, join(process.cwd(), "public/mytitle/fonts"))
    : null;
}

/** The title in the dashboard's own header. */
export async function drawnDashboardTitle(title: SiteTitle): Promise<DrawnTitle | null> {
  return drawnHeaderTitle(title, (await getTranslations("shell"))("home"));
}

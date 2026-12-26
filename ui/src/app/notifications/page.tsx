/**
 * Notifications Page
 *
 * Full notifications view with filtering, search, and bulk actions.
 */

import { getSession } from "@/lib/auth";
import { redirect } from "next/navigation";
import { getBranding } from "@/lib/db/queries/branding";
import { getUserWordartOverride } from "@/lib/db/queries/settings";
import { Navbar } from "@/components/layout/navbar";
import { TitleFontPreload } from "@youeye/branding/title-fonts";
import { drawnDashboardTitle } from "@/lib/drawn-title";
import { NotificationsList } from "@/components/notifications/notifications-list";
import { getTranslations } from "next-intl/server";
import { resolveTitle } from "@youeye/branding/appearance";
import type { Metadata } from "next";
import { boxName } from "@youeye/branding/page-title";
import { getSiteName } from "@/lib/site-config";

/** The box's own name; on a box nobody named, what the page is. */
export async function generateMetadata(): Promise<Metadata> {
  return { title: boxName(await getSiteName()) || (await getTranslations("notifications"))("title") };
}

export default async function NotificationsPage() {
  const session = await getSession();
  if (!session) redirect("/login");

  const [branding, t, wordartOverride] = await Promise.all([
    getBranding(),
    getTranslations("notifications"),
    getUserWordartOverride(session.userId),
  ]);

  const title = resolveTitle(branding, wordartOverride);

  return (
    <div className="relative min-h-screen bg-background">
      <TitleFontPreload style={title.style} />
      <Navbar
        username={session.name || session.username}
        email={session.email}
        isAdmin={session.isAdmin}
        siteName={title.name}
        siteNameStyle={title.style}
        siteNameDrawn={await drawnDashboardTitle(title)}
        logoUrl={branding.logo_url}
        showLogo={branding.site_name_style?.showHeaderLogo === true}
      />
      <main className="mx-auto max-w-[672px] px-4 py-8">
        <h1 className="text-2xl font-bold mb-6">{t("pageTitle")}</h1>
        <NotificationsList />
      </main>
    </div>
  );
}

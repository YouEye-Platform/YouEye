/**
 * Homepage (Dashboard)
 *
 * The main page users see after logging in.
 * Displays a widget grid with animated backgrounds and the user's
 * personalized widget layout.
 */

import { getSession } from "@/lib/auth";
import { getUserWidgets } from "@/lib/db/queries/widgets";
import { getPhoneHome, getUserBackground, getUserWordartOverride } from "@/lib/db/queries/settings";
import { getBranding } from "@/lib/db/queries/branding";
import { findUserById, hasCompletedOnboarding } from "@/lib/db/queries/users";
import { getUserAssets } from "@/lib/db/queries/user-assets";
import { WALLPAPER_ASSET_TYPE, newestWallpaper } from "@/lib/wallpaper-upload";
import { Walkthrough } from "@/components/walkthrough/walkthrough";
import { HomeTitleProvider } from "@/components/widgets/home-title";
import { WidgetGrid } from "@/components/dashboard/widget-grid";
import { Navbar } from "@/components/layout/navbar";
import { TitleFontPreload } from "@youeye/branding/title-fonts";
import { drawnDashboardTitle } from "@/lib/drawn-title";
import { redirect } from "next/navigation";
import { resolveTitle } from "@youeye/branding/appearance";

export default async function HomePage() {
  const session = await getSession();
  if (!session) redirect("/login");

  // Check if user needs onboarding
  const onboarded = await hasCompletedOnboarding(session.userId);
  if (!onboarded) redirect("/onboarding");

  const [widgets, background, branding, user, wordartOverride, phoneHome, wallpaperPhotos] = await Promise.all([
    getUserWidgets(session.userId),
    getUserBackground(session.userId),
    getBranding(),
    findUserById(session.userId),
    getUserWordartOverride(session.userId),
    getPhoneHome(session.userId),
    getUserAssets(session.userId, WALLPAPER_ASSET_TYPE).catch(() => []),
  ]);

  // Use firstName for greeting widget, fall back to display name or username
  const greetingName = user?.firstName || session.name || session.username;

  const title = resolveTitle(branding, wordartOverride);
  const drawn = await drawnDashboardTitle(title);
  const logoUrl = branding.site_name_style?.showHeaderLogo === true ? branding.logo_url : null;

  return (
    // On a phone the home is one screen that never scrolls (100vh is taller than what Safari shows).
    <div className="relative min-h-screen max-[640px]:h-dvh max-[640px]:min-h-0 max-[640px]:overflow-hidden">
      <TitleFontPreload style={title.style} />
      <Navbar
        username={session.name || session.username}
        email={session.email}
        isAdmin={session.isAdmin}
        siteName={title.name}
        siteNameStyle={title.style}
        siteNameDrawn={drawn}
        logoUrl={logoUrl}
        showLogo
        hideOnPhone
      />
      <main className="ye-phone-home relative h-[calc(100vh-3.5rem)] overflow-hidden max-[640px]:h-dvh">
        <HomeTitleProvider
          title={{ site_name: title.name, site_name_style: title.style, site_name_drawn: drawn, logo_url: logoUrl }}
        >
          <WidgetGrid
            widgets={widgets}
            username={greetingName}
            initialBackground={background}
            initialPhoneHome={phoneHome}
            isAdmin={session.isAdmin}
            initialWallpaperPhoto={newestWallpaper(wallpaperPhotos.map((a) => ({ id: a.id, storagePath: a.storagePath, createdAt: a.createdAt ?? null })))?.storagePath ?? null}
          />
        </HomeTitleProvider>
      </main>
      <Walkthrough name={greetingName} isAdmin={session.isAdmin} unseen={user?.walkthroughSeenAt === null}
        unfinished={user?.walkthroughDoneAt === null} />
    </div>
  );
}

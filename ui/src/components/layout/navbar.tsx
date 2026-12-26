import { useTranslations as useInterfaceTranslations } from "next-intl";
/**
 * Navbar — Top navigation bar
 */

import { Home } from "lucide-react";
import { UserMenu } from "./user-menu";
import { NotificationBell } from "./notification-bell";
import { DrawerAndLauncher } from "./drawer-and-launcher";
import { HeaderBrand } from "./header-brand";
import { MobileTabBar } from "./mobile-tab-bar";
import { Button } from "@/components/ui/button";
import type { SiteNameStyle } from "@/lib/db/queries/branding";
import type { DrawnTitle } from "@youeye/branding/drawn-title";
import Link from "next/link";

interface NavbarProps {
  username: string;
  email: string;
  isAdmin: boolean;
  siteName?: string;
  siteNameStyle?: SiteNameStyle | null;
  /** The title as the server drew it (`drawnDashboardTitle`). */
  siteNameDrawn?: DrawnTitle | null;
  logoUrl?: string | null;
  showLogo?: boolean;
  /** The phone's home has no header: its pages fill the screen (the bar stays). */
  hideOnPhone?: boolean;
}

export function Navbar({
  username,
  email,
  isAdmin,
  siteName = "",
  siteNameStyle = null,
  siteNameDrawn = null,
  logoUrl = null,
  showLogo = false,
  hideOnPhone = false,
}: NavbarProps) {
  const translateInterface = useInterfaceTranslations("interface");

  return (
    <>
      <header className={`${hideOnPhone ? "ye-phone-home-hide " : ""}sticky top-0 z-50 flex h-14 items-center justify-between border-b border-border bg-background/95 px-4 backdrop-blur-md max-[640px]:h-12`}>
        <div className="flex items-center gap-3">
          <Link href="/" className="flex items-center gap-2 hover:opacity-80 transition-opacity">
            <HeaderBrand initial={{ site_name: siteName, site_name_style: siteNameStyle, site_name_drawn: siteNameDrawn, logo_url: showLogo ? logoUrl : null }} />
          </Link>
        </div>

        <div className="ye-mobile-shell-desktop flex items-center gap-1">
          <Button variant="ghost" size="icon" className="h-9 w-9" asChild>
            <Link href="/" title={translateInterface("m3a78695388b3")}>
              <Home className="h-4 w-4" />
            </Link>
          </Button>
          <DrawerAndLauncher isAdmin={isAdmin} />
          <NotificationBell />
          <UserMenu username={username} email={email} isAdmin={isAdmin} />
        </div>
      </header>

      <MobileTabBar username={username} email={email} isAdmin={isAdmin} />
    </>
  );
}

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { TitleFontPreload } from "@youeye/branding/title-fonts";
import { ControlHeader } from "@/components/control-surface/control-header";
import { SignInRedirect } from "@/components/market/sign-in-redirect";
import { MarketPersonProvider } from "@/components/market/market-person";
import { getAuthModeForRequest } from "@/lib/auth/mode";
import { getSession } from "@/lib/auth/session";
import { headerBranding } from "@/lib/ui/header-title";

export async function MarketShell({ children }: { children: React.ReactNode }) {
  const session = await getSession();
  // Signed out (or the sign-in has expired): sign in and come back to this exact page, query included, so an
  // "Add to YouEye" link survives the round trip. A server redirect here cannot know the page's address.
  if (!session) return <SignInRedirect sso={getAuthModeForRequest(await headers()) === "sso"} />;
  if (!session.isAdmin) redirect("/settings");
  const market = await getTranslations("sidebar");
  const hasUserContext = session.authMethod !== "pam" && session.authMethod !== "cli";
  const title = await headerBranding(session, hasUserContext, market("market"));

  return (
    <div className="min-h-screen bg-background">
      {title && <TitleFontPreload style={title.site_name_style} />}
      <ControlHeader username={session.username} isAdmin={session.isAdmin} hasUserContext={hasUserContext} page={market("market")} initial={title} />
      {/* The Market takes YouEye's own type and colours (Plex Sans, the quiet neutrals and teal), as Settings does. */}
      <main className="settings-workspace market-workspace mx-auto max-w-6xl px-4 py-6 md:px-6 md:py-10">
        <MarketPersonProvider hasUserContext={hasUserContext}>{children}</MarketPersonProvider>
      </main>
    </div>
  );
}

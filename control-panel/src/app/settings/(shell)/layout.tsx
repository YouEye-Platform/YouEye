import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { TitleFontPreload } from "@youeye/branding/title-fonts";
import { ControlHeader } from "@/components/control-surface/control-header";
import { getSession } from "@/lib/auth/session";
import { headerBranding } from "@/lib/ui/header-title";
import { SettingsShell } from "@/components/settings-shell/settings-shell";
import { pointerSectionsForRender } from "@/lib/pointer/ui-manifest-server";

export default async function SettingsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await getSession();
  if (!session) redirect("/settings/login");
  const hasUserContext = session.authMethod !== "pam" && session.authMethod !== "cli";
  // Settings → AI's menu follows the running Pointer's own list of screens (its UI manifest).
  const [aiSections, title] = await Promise.all([
    hasUserContext ? pointerSectionsForRender() : null,
    getTranslations("settings").then((t) => headerBranding(session, hasUserContext, t("title"))),
  ]);

  return (
    <div className="min-h-screen bg-background">
      {title && <TitleFontPreload style={title.site_name_style} />}
      <ControlHeader username={session.username} isAdmin={session.isAdmin} hasUserContext={hasUserContext} initial={title} />
      <SettingsShell isAdmin={session.isAdmin} username={session.username} hasUserContext={hasUserContext} aiSections={aiSections}>
        {children}
      </SettingsShell>
    </div>
  );
}

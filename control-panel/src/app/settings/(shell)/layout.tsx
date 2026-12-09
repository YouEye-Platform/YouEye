import { redirect } from "next/navigation";
import { ControlHeader } from "@/components/control-surface/control-header";
import { getSession } from "@/lib/auth/session";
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
  const aiSections = hasUserContext ? await pointerSectionsForRender() : null;

  return (
    <div className="min-h-screen bg-background">
      <ControlHeader username={session.username} isAdmin={session.isAdmin} hasUserContext={hasUserContext} />
      <SettingsShell isAdmin={session.isAdmin} username={session.username} hasUserContext={hasUserContext} aiSections={aiSections}>
        {children}
      </SettingsShell>
    </div>
  );
}

import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { getSession } from "@/lib/auth/session";
import { PageHeader } from "@/components/settings-shell/page-header";
import { ReleaseNotesHistoryPage } from "@/components/settings-shell/release-notes";

/** What changed in each version on this server's channel, in the person's language (from the System page). */
export default async function SystemReleaseNotesPage() {
  const session = await getSession();
  if (!session?.isAdmin) redirect("/settings");
  const t = await getTranslations("releaseNotes");
  return (
    <div className="space-y-6">
      <PageHeader title={t("historyTitle")} description={t("historyDescription")} />
      <ReleaseNotesHistoryPage />
    </div>
  );
}

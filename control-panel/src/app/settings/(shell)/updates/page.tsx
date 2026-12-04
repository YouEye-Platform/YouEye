import { redirect } from "next/navigation";
import { AppAutoUpdatesSection } from "@/components/settings-shell/app-auto-updates-section";
import { UpdatesClient } from "@/components/settings-shell/updates-client";
import { getSession } from "@/lib/auth/session";
import { describeUpdates } from "@/lib/updates/updates-view";

export const dynamic = "force-dynamic";

export default async function UpdatesSettingsPage() {
  const session = await getSession();
  if (!session?.isAdmin) redirect("/settings");
  // The page renders with its data; without an answer (Spine restarting) the client asks again.
  const initial = await describeUpdates().catch(() => null);
  return <UpdatesClient initial={initial} appsSection={<AppAutoUpdatesSection initialApps={initial?.settings.apps ?? null} />} />;
}

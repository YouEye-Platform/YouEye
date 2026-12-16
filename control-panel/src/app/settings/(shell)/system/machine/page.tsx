import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { getSession } from "@/lib/auth/session";
import { ConsoleAccessCard } from "@/components/settings-shell/console-access-card";
import { DiskHealthCard } from "@/components/settings-shell/disk-health-card";
import { HostNetworkCard } from "@/components/settings-shell/host-network-card";
import { PageHeader } from "@/components/settings-shell/page-header";
import { ScreenOffCard } from "@/components/settings-shell/screen-off-card";

/**
 * This machine: its disk, its own network adapter (an admin can change its address), who may sign in at its console
 * and when its own screen turns off (from the System page).
 */
export default async function SystemMachinePage() {
  const session = await getSession();
  if (!session?.isAdmin) redirect("/settings");
  const systemPages = await getTranslations("systemPages");
  return (
    <div className="space-y-8">
      <PageHeader title={systemPages("machine.title")} description={systemPages("machine.description")} />
      <DiskHealthCard />
      <HostNetworkCard isAdmin={session.isAdmin} />
      <ConsoleAccessCard />
      <ScreenOffCard />
    </div>
  );
}

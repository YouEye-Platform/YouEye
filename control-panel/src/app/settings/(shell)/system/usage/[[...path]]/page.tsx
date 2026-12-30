import { redirect } from "next/navigation";
import { UsageClient } from "@/components/usage/usage-client";
import { getSession } from "@/lib/auth/session";
import { settingsService } from "@/lib/settings/service";

/** Usage, an app's page and a container's: docs/control-panel.md "Usage". Admins only, as its APIs are. */
export default async function UsagePage({ params }: { params: Promise<{ path?: string[] }> }) {
  const session = await getSession();
  if (!session?.isAdmin) redirect("/settings");

  const path = ((await params).path ?? []).map((part) => { try { return decodeURIComponent(part); } catch { return part; } });
  const { site_name: siteName } = await settingsService.getRaw();
  return <UsageClient path={path} siteName={siteName || "YouEye"} />;
}

import { redirect } from "next/navigation";
import { DriveAdminClient } from "@/components/settings-shell/drive-client";
import { getSession } from "@/lib/auth/session";

/** Settings → This server → Drive: each person's space and who may use each shared folder (admins). */
export default async function DriveSettingsPage() {
  const session = await getSession();
  if (!session?.isAdmin) redirect("/settings");
  return <DriveAdminClient />;
}

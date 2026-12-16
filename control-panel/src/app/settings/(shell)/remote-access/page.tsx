import { redirect } from "next/navigation";

/** Away from home (Tailscale, NetBird, Pangolin) lives in Settings → Network; console access is under System → SSH. */
export default async function RemoteAccessSettingsPage() {
  redirect("/settings/network?tab=remote");
}

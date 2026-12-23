import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth/session";
import { AgentActivityClient } from "@/components/settings-shell/agent-activity-client";

/** System → Agent activity: what everyone's AI agents and keys did on this box (admins). */
export default async function AgentActivityPage() {
  const session = await getSession();
  if (!session?.isAdmin) redirect("/settings");
  return <AgentActivityClient />;
}

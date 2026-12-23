import { redirect } from "next/navigation";
import { AgentRequestPage } from "@/components/keys-access/agent-requests";
import { getSession } from "@/lib/auth/session";

/** One of the person's AI agents' waiting requests (the dashboard notification opens it): Allow or Deny. */
export default async function AgentRequestSettingsPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await getSession();
  if (session?.authMethod === "pam" || session?.authMethod === "cli") redirect("/settings/system");
  const { id } = await params;
  return <AgentRequestPage id={id} />;
}

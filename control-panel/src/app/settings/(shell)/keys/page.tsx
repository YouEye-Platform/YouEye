import { redirect } from "next/navigation";
import { KeysAccessPage } from "@/components/keys-access/keys-access-page";
import { getSession } from "@/lib/auth/session";

/** Settings → You → Keys and access: everything that can use the person's YouEye as them. */
export default async function KeysAndAccessSettingsPage() {
  const session = await getSession();
  // Personal page: the local-admin (PAM/CLI) door only surfaces admin settings.
  if (session?.authMethod === "pam" || session?.authMethod === "cli") {
    redirect("/settings/system");
  }
  return <KeysAccessPage />;
}

import { redirect } from "next/navigation";

/** Its place now is Usage; the address stays for bookmarks. */
export default async function ContainersSettingsPage() {
  redirect("/settings/system/usage");
}

import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth/session";
import { getUserByUsername } from "@/lib/identity/store";
import { greetingName } from "@/lib/identity/greeting-name";
import { OnboardingClient } from "@/components/onboarding/onboarding-client";
import { pageTitle } from "@/lib/page-title";

/** A person's first steps with YouEye: until the box has a name, the title is the product's. */
export const generateMetadata = (): Promise<Metadata> => pageTitle("YouEye");

export default async function OnboardingPage() {
  const session = await getSession();
  if (!session) redirect("/settings/api/auth/sso?redirect=/onboarding");
  if (session.authMethod === "pam" || session.authMethod === "cli") redirect("/settings");
  // The greeting falls back to the username when the person can't be read; onboarding itself doesn't need it.
  const person = await getUserByUsername(session.username).catch(() => null);
  return <OnboardingClient name={greetingName(person, session.username)} />;
}

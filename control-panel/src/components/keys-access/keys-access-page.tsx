"use client";

import { useTranslations } from "next-intl";
import { PageHeader } from "@/components/settings-shell/page-header";
import { AppKeysSection } from "./app-keys-section";
import { AgentsSection } from "./agents-section";
import { DrivePasswordsSection } from "./drive-passwords-section";
import { PersonalKeysSection } from "./personal-keys-section";

/**
 * Settings → You → Keys and access: the AI agents, apps, computers and scripts that can use the person's YouEye as
 * them, one section each, read top to bottom. Each section is its own component and loads its own data.
 */
export function KeysAccessPage() {
  const t = useTranslations("keysAccess");
  return (
    <div className="space-y-8">
      <PageHeader title={t("title")} description={t("description")} />
      <AppKeysSection />
      <AgentsSection />
      <DrivePasswordsSection />
      <PersonalKeysSection />
    </div>
  );
}

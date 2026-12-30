const tabs = ["app-settings", "overview", "access", "connections", "updates", "advanced"] as const;
export type AppTab = typeof tabs[number];

export function appTabs(hasOwnSettings: boolean): readonly AppTab[] {
  return hasOwnSettings ? tabs : tabs.slice(1);
}

export function hasAppSettingsPanel(
  off: boolean,
  drawer: { hasSettingsPanel?: boolean; url?: string | null; subdomain?: string | null } | undefined,
  installedPanel?: boolean,
): boolean {
  if (off) return !!(installedPanel || drawer?.hasSettingsPanel);
  return !!drawer?.hasSettingsPanel && !!(drawer.url || drawer.subdomain);
}

export const SECTION_TAB = {
  settings: "app-settings",
  "name-and-icon": "overview",
  access: "access",
  "away-from-home": "access",
  "default-sign-in": "access",
  permissions: "access",
  ai: "connections",
  connections: "connections",
  notifications: "connections",
  devices: "connections",
  ports: "connections",
  updates: "updates",
  inputs: "advanced",
  "default-look": "advanced",
  diagnostics: "advanced",
  uninstall: "advanced",
} as const satisfies Record<string, AppTab>;

type Section = keyof typeof SECTION_TAB;
type Destination = { tab: AppTab; section: Section | null };

export function appTabFromLink(tabParam: string | null, hash: string, { hasOwnSettings }: {
  hasOwnSettings: boolean;
}): Destination {
  const first = appTabs(hasOwnSettings)[0];
  function at(section: Section): Destination {
    if (section === "settings" && !hasOwnSettings) return { tab: first, section: null };
    return { tab: SECTION_TAB[section], section };
  }

  switch (tabParam) {
    case "manage": return at("access");
    case "network": return at("connections");
    case "ai": return at("ai");
    case "branding": return at("name-and-icon");
    case "permissions": return at("permissions");
    case "link-handling": return at("diagnostics");
  }

  // A current tab can narrow its destination with an anchor on that tab.
  // A conflicting fragment must not switch away from the explicit tab.
  const tab = tabs.find((id) => id === tabParam);
  const selected = tab === "app-settings" ? first : tab;
  try {
    const section = decodeURIComponent(hash.replace(/^#/, ""));
    if (Object.hasOwn(SECTION_TAB, section)) {
      const destination = at(section as Section);
      if (!selected || selected === destination.tab) return destination;
    }
  } catch {
    // A malformed escape in a bookmark is just an unknown section.
  }
  return { tab: selected ?? first, section: null };
}

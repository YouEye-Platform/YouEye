/**
 * What `GET /api/setup/config` shows without an admin session. The route is public: the sign-in page and the
 * proxy read whether setup is complete, the setup-complete hand-off (box IP, after setup, no session) names the domain
 * and the certificate choice, and the header shows the site name before anyone signs in. The rest of `youeye.yaml`
 * (SMTP host and user, DNS provider ids, TLS metadata, setup step errors, the app network pools, …) is an admin's.
 */
export const PUBLIC_SETUP_CONFIG_FIELDS = ['setup_completed', 'site_name', 'domain', 'language', 'tls_choice'] as const;

export type PublicSetupConfig = Partial<Record<(typeof PUBLIC_SETUP_CONFIG_FIELDS)[number], unknown>>;

export function publicSetupConfig(raw: Record<string, unknown>): PublicSetupConfig {
  const result: PublicSetupConfig = {};
  for (const field of PUBLIC_SETUP_CONFIG_FIELDS) {
    if (raw[field] !== undefined) result[field] = raw[field];
  }
  const extra = raw.extra as Record<string, unknown> | undefined;
  if (result.tls_choice === undefined && extra?.tls_choice !== undefined) result.tls_choice = extra.tls_choice;
  result.setup_completed = raw.setup_completed === true;
  return result;
}

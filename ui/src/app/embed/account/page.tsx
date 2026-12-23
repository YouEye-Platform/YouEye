/**
 * /embed/account.
 *
 * The account menu served by the dashboard, for the native apps and Canvas: the same panel and phone
 * sheet as the dashboard, Settings and the Market show (`@youeye/account`), so a change to it ships with
 * YouEye alone. `?surface=panel` (default): a transparent full-window frame with the panel under the
 * host's trigger. `?surface=sheet`: the body of the host's phone sheet. `&mode=light|dark`: the host's
 * look for the first paint. `&app=<app id>`: a registered native app adds its own settings row, and is
 * the only page the menu talks to; anything else gets no row. `&app=drive`: Drive's pages (the box's own), with
 * "Drive settings" for an admin, when Drive is set up for this person.
 *
 * Signed out, the sign-in guard in front of every page (`proxy.ts`) answers with sign-in, as for the app
 * drawer; a session the guard let through but this page can't read (the identity check failing for a moment)
 * goes to sign-in here the same way, back to this page afterwards. Until then no menu says it is ready, so the
 * app shows its own short menu, and tries the frame again on its next open. Only the dashboard and its subdomains may frame it
 * (`frame-ancestors`, set by the proxy). The messages are in `lib/account-embed.ts` and `docs/native-apps.md`.
 */

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getSession, isSSOConfigured } from "@/lib/auth";
import { findUserById } from "@/lib/db/queries/users";
import { getUserSettings } from "@/lib/db/queries/settings";
import { getUserAppsWithConfig } from "@/lib/db/queries/apps";
import { publicAppOrigin, publicBaseDomain } from "@/lib/surfaces/app-url";
import { AccountEmbed } from "@/components/layout/account-embed";
import { accountAppFor, driveAccountApp, DRIVE_ACCOUNT_APP } from "@/lib/account-embed";
import { getDrivePages } from "@/lib/db/queries/drive-pages";
import { driveUrlFor } from "@/lib/drive-pages";

export const dynamic = "force-dynamic";

interface AccountEmbedPageProps {
  searchParams: Promise<{ surface?: string; mode?: string; app?: string }>;
}

export default async function AccountEmbedPage({ searchParams }: AccountEmbedPageProps) {
  const params = await searchParams;
  const surface = params.surface === "sheet" ? "sheet" : "panel";
  const mode = params.mode === "dark" || params.mode === "light" ? params.mode : null;

  const session = await getSession();
  if (!session) {
    // As the guard does: YouEye ID's silent sign-in when it is set up (it comes back here), else the sign-in page.
    const back = `/embed/account?${new URLSearchParams({ surface, ...(mode ? { mode } : {}), ...(params.app ? { app: params.app } : {}) })}`;
    redirect(isSSOConfigured() ? `/api/auth/sso?redirect=${encodeURIComponent(back)}` : "/login");
  }

  const [user, settings, apps, requestHeaders] = await Promise.all([
    findUserById(session.userId),
    getUserSettings(session.userId),
    params.app && params.app !== DRIVE_ACCOUNT_APP ? getUserAppsWithConfig(session.userId).then((data) => data.apps) : Promise.resolve([]),
    headers(),
  ]);

  // Drive's pages (`app=drive`): the box's own, not an installed app; Drive settings for an admin.
  const drive = params.app === DRIVE_ACCOUNT_APP
    ? driveAccountApp(params.app, driveUrlFor(await getDrivePages().catch(() => null), user?.identityId), session.isAdmin)
    : null;
  const app = drive ? null : accountAppFor(params.app, apps);
  const appOrigin = drive ? drive.appOrigin : app ? publicAppOrigin(app.subdomain, publicBaseDomain(requestHeaders.get("host"), false)) : null;

  return (
    <AccountEmbed
      surface={surface}
      mode={mode}
      user={{
        name: user?.name || session.name || session.username,
        email: user?.email || session.email,
        avatarUrl: user?.image ?? null,
        isAdmin: session.isAdmin,
      }}
      themeMode={typeof settings.themeMode === "string" ? settings.themeMode : "system"}
      appSettings={drive ? drive.appSettings : app ? { name: app.name, href: app.settingsHref } : null}
      appOrigin={appOrigin}
    />
  );
}

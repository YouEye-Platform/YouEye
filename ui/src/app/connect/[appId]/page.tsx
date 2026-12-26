/**
 * How to connect: the page an app with no page for people opens from the dashboard (a voice server, a smart-home
 * broker, a game server). It lists the addresses people type into their program and where the sign-in comes from.
 */

import { getSession } from "@/lib/auth";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { getBranding } from "@/lib/db/queries/branding";
import { getUserWordartOverride } from "@/lib/db/queries/settings";
import { getUserAppsWithConfig } from "@/lib/db/queries/apps";
import { Navbar } from "@/components/layout/navbar";
import { TitleFontPreload } from "@youeye/branding/title-fonts";
import { drawnDashboardTitle } from "@/lib/drawn-title";
import { CopyAddress } from "@/components/apps/copy-address";
import { appConnect, dashboardAddress, type AppConnect, type ConnectProtocol } from "@/lib/apps/connect";
import { getTranslations } from "next-intl/server";
import { resolveTitle } from "@youeye/branding/appearance";
import { boxName } from "@youeye/branding/page-title";

export default async function ConnectPage({ params }: { params: Promise<{ appId: string }> }) {
  const session = await getSession();
  if (!session) redirect("/login");
  const { appId } = await params;

  const [branding, t, wordartOverride, data] = await Promise.all([
    getBranding(),
    getTranslations("connect"),
    getUserWordartOverride(session.userId),
    getUserAppsWithConfig(session.userId),
  ]);
  // Only apps this person may use (the list is already filtered by the app's access).
  const app = data.apps.find((candidate) => candidate.id === appId);
  const connect = app ? appConnect(app.manifest) : null;
  if (!app || !connect) notFound();

  const title = resolveTitle(branding, wordartOverride);
  const name = app.customName ?? app.name;
  const requestHeaders = connect.remoteAccess ? await headers() : null;
  const home = requestHeaders ? dashboardAddress(requestHeaders.get("x-forwarded-host") ?? requestHeaders.get("host")) : null;
  const protocolText = (protocol: ConnectProtocol) =>
    protocol === "tcp" ? t("tcp") : protocol === "udp" ? t("udp") : t("both");

  return (
    <div className="relative min-h-screen bg-background">
      <TitleFontPreload style={title.style} />
      <Navbar
        username={session.name || session.username}
        email={session.email}
        isAdmin={session.isAdmin}
        siteName={title.name}
        siteNameStyle={title.style}
        siteNameDrawn={await drawnDashboardTitle(title)}
        logoUrl={branding.logo_url}
        showLogo={branding.site_name_style?.showHeaderLogo === true}
      />
      {connect.remoteAccess ? (
        <AwayFromHome
          remote={connect.remoteAccess}
          howToConnect={connect.howToConnect}
          app={{ id: app.id, name }}
          // A box nobody named goes by its address.
          box={boxName(title.name) || home?.slice("https://".length) || title.name}
          home={home}
          isAdmin={session.isAdmin}
          t={t}
        />
      ) : (
      <main className="mx-auto max-w-2xl px-4 py-8">
        <h1 className="text-2xl font-bold">{t("pageTitle", { app: name })}</h1>
        <p className="mt-2 text-sm text-muted-foreground">{t("intro", { app: name })}</p>

        {connect.howToConnect && (
          <p className="mt-6 whitespace-pre-line rounded-xl border bg-card p-4 text-sm leading-relaxed">{connect.howToConnect}</p>
        )}

        <section className="mt-8" aria-labelledby="connect-addresses">
          <h2 id="connect-addresses" className="text-[15px] font-semibold">{t("addresses")}</h2>
          {connect.webAddress && (
            <div className="mt-4 space-y-1.5">
              <p className="text-sm font-medium">{t("webAddress")}</p>
              <CopyAddress value={connect.webAddress} label={t("webAddress")} />
            </div>
          )}
          {connect.ports.length === 0 && !connect.webAddress && (
            <p className="mt-3 text-sm text-muted-foreground">
              {session.isAdmin ? t("noPortsAdmin") : t("noPorts")}
            </p>
          )}
          <ul className="mt-4 space-y-5">
            {connect.ports.map((port) => (
              <li key={port.name} className="space-y-1.5">
                <p className="text-sm">
                  <span className="font-medium">{port.description ?? port.name}</span>
                  <span className="text-muted-foreground"> · {t("portLine", { port: port.port, protocol: protocolText(port.protocol) })}</span>
                </p>
                {connect.hostname && (
                  <CopyAddress value={`${connect.hostname}:${port.port}`} label={t("byName", { name: port.description ?? port.name })} />
                )}
                {connect.boxAddress && (
                  <CopyAddress value={`${connect.boxAddress}:${port.port}`} label={t("byAddress", { name: port.description ?? port.name })} />
                )}
              </li>
            ))}
          </ul>
          {connect.ports.length > 0 && connect.hostname && connect.boxAddress && (
            <p className="mt-4 text-xs text-muted-foreground">{t("twoAddresses")}</p>
          )}
          {connect.ports.length > 0 && <p className="mt-2 text-xs text-muted-foreground">{t("homeOnly")}</p>}
        </section>

        <section className="mt-8 border-t pt-6" aria-labelledby="connect-sign-in">
          <h2 id="connect-sign-in" className="text-[15px] font-semibold">{t("signInTitle")}</h2>
          <p className="mt-2 text-sm text-muted-foreground">{t("signIn", { app: name })}</p>
          {session.isAdmin ? (
            <a
              href={`/settings/apps/${encodeURIComponent(app.id)}#default-sign-in`}
              className="mt-3 inline-flex text-sm font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
            >
              {t("signInAdmin")}
            </a>
          ) : (
            <p className="mt-2 text-sm">{t("signInAsk")}</p>
          )}
        </section>
      </main>
      )}
    </div>
  );
}

type Translate = Awaited<ReturnType<typeof getTranslations<"connect">>>;

/**
 * An away-from-home app (Tailscale, NetBird, Pangolin): how a phone or laptop away from home reaches the box. People
 * get the network's app, sign in with the household's account, then open the box's apps at their usual addresses.
 */
function AwayFromHome({ remote, howToConnect, app, box, home, isAdmin, t }: {
  remote: NonNullable<AppConnect["remoteAccess"]>;
  howToConnect: string | null;
  app: { id: string; name: string };
  box: string;
  home: string | null;
  isAdmin: boolean;
  t: Translate;
}) {
  const network = remote.network;
  const settings = `/settings/apps/${encodeURIComponent(app.id)}#away-from-home`;
  const link = "inline-flex text-sm font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm";
  return (
    <main className="mx-auto max-w-2xl px-4 py-8">
      <h1 className="text-2xl font-bold">{t("away.pageTitle", { box })}</h1>
      <p className="mt-2 text-sm text-muted-foreground">{t("away.intro", { box, network })}</p>

      {remote.connected === false && (
        <div role="status" className="mt-6 rounded-xl border bg-card p-4 text-sm">
          <p className="font-medium">{t("away.notConnected", { network, box })}</p>
          {isAdmin
            ? <a href={settings} className={`mt-2 ${link}`}>{t("away.setUp", { app: app.name })}</a>
            : <p className="mt-1 text-muted-foreground">{t("away.ask", { box })}</p>}
        </div>
      )}

      <ol className="mt-8 space-y-8">
        <li>
          <h2 className="text-[15px] font-semibold">{t("away.getTitle", { network })}</h2>
          <p className="mt-2 text-sm text-muted-foreground">{t("away.get", { network })}</p>
          {remote.getApp && (
            <a href={remote.getApp} target="_blank" rel="noopener noreferrer" className={`mt-3 ${link}`}>{t("away.getLink", { network })}</a>
          )}
        </li>
        <li>
          <h2 className="text-[15px] font-semibold">{t("away.signInTitle", { network })}</h2>
          {howToConnect
            ? <p className="mt-2 whitespace-pre-line text-sm leading-relaxed">{howToConnect}</p>
            : <p className="mt-2 text-sm text-muted-foreground">{t("away.signIn", { network, box })}</p>}
          {!isAdmin && <p className="mt-2 text-sm text-muted-foreground">{t("away.signInAsk", { box, network })}</p>}
        </li>
        <li>
          <h2 className="text-[15px] font-semibold">{t("away.openTitle")}</h2>
          <p className="mt-2 text-sm text-muted-foreground">{t("away.open", { box, network })}</p>
          {home && <div className="mt-3"><CopyAddress value={home} label={t("away.dashboard")} /></div>}
          {remote.homeNetwork && <p className="mt-3 text-sm text-muted-foreground">{t("away.homeNetwork", { box })}</p>}
        </li>
      </ol>

      {isAdmin && remote.connected !== false && (
        <p className="mt-10 border-t pt-6 text-sm text-muted-foreground">
          <a href={settings} className={link}>{t("away.settings", { app: app.name })}</a>
        </p>
      )}
    </main>
  );
}

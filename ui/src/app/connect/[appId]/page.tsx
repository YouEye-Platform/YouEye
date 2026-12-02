/**
 * How to connect: the page an app with no page for people opens from the dashboard (a voice server, a smart-home
 * broker, a game server). It lists the addresses people type into their program and where the sign-in comes from.
 */

import { getSession } from "@/lib/auth";
import { notFound, redirect } from "next/navigation";
import { getBranding } from "@/lib/db/queries/branding";
import { getUserWordartOverride } from "@/lib/db/queries/settings";
import { getUserAppsWithConfig } from "@/lib/db/queries/apps";
import { Navbar } from "@/components/layout/navbar";
import { FontPreloadLink } from "@/components/layout/font-preload";
import { CopyAddress } from "@/components/apps/copy-address";
import { appConnect, type ConnectProtocol } from "@/lib/apps/connect";
import { getTranslations } from "next-intl/server";
import { resolveTitle } from "@youeye/branding/appearance";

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
  const protocolText = (protocol: ConnectProtocol) =>
    protocol === "tcp" ? t("tcp") : protocol === "udp" ? t("udp") : t("both");

  return (
    <div className="relative min-h-screen bg-background">
      <FontPreloadLink fontFamily={title.style?.fontFamily ?? "Inter"} />
      <Navbar
        username={session.name || session.username}
        email={session.email}
        isAdmin={session.isAdmin}
        siteName={title.name}
        siteNameStyle={title.style}
        logoUrl={branding.logo_url}
        showLogo={branding.site_name_style?.showHeaderLogo === true}
      />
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
    </div>
  );
}

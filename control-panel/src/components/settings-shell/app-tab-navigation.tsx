import { ChevronRight } from "lucide-react";
import Link from "next/link";
import type { useTranslations } from "next-intl";
import { tabFromKey } from "@/lib/tab-keys";
import { AppSection, groupClass } from "./app-section";
import { appTabs, type AppTab } from "./app-tabs";

type Navigation = {
  title: string;
  hasOwnSettings: boolean;
  waiting: number;
  updateAvailable: boolean;
  select: (id: AppTab) => void;
  t: ReturnType<typeof useTranslations<"settingsApps">>;
};

function TabLabel({ id, nav }: { id: AppTab; nav: Navigation }) {
  const { title, t, waiting, updateAvailable } = nav;
  const count = id === "connections" ? waiting : id === "updates" && updateAvailable ? 1 : 0;
  return (
    <span className="inline-flex max-w-full items-center gap-2">
      <span className="min-w-0 [overflow-wrap:anywhere]">{id === "app-settings" ? title : t(`tabs.${id}`)}</span>
      {count > 0 && (
        <span className="shrink-0 rounded-full bg-primary/10 px-1.5 text-xs font-semibold tabular-nums text-primary">
          <span aria-hidden>{count}</span>
          <span className="sr-only">{t("tabs.waiting", { count })}</span>
        </span>
      )}
    </span>
  );
}

function tabClass(active: boolean) {
  return [
    "flex min-h-11 max-w-[85%] shrink-0 items-center border-b-2 px-3 py-2.5 text-sm font-medium transition-colors sm:px-4",
    "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
    active ? "border-primary text-primary" : "border-transparent text-muted-foreground hover:border-muted-foreground/30 hover:text-foreground",
  ].join(" ");
}

export function AppTabBar({ nav, active }: { nav: Navigation; active: AppTab }) {
  const tabs = appTabs(nav.hasOwnSettings);
  return (
    <div role="tablist" aria-label={nav.t("tabs.label", { app: nav.title })} className="relative mb-6 flex min-w-0 items-stretch gap-1 overflow-x-auto">
      {tabs.map((id, index) => (
        <button
          key={id}
          type="button"
          role="tab"
          id={`app-tab-${id}`}
          aria-selected={active === id}
          aria-controls="app-tabpanel"
          tabIndex={active === id ? 0 : -1}
          className={tabClass(active === id)}
          onClick={() => nav.select(id)}
          onKeyDown={(event) => {
            const next = tabFromKey(event, index, tabs.length);
            if (next !== null) nav.select(tabs[next]);
          }}
        >
          <TabLabel id={id} nav={nav} />
        </button>
      ))}
    </div>
  );
}

const overviewRow = "flex w-full min-w-0 items-center justify-between gap-4 px-4 py-3.5 text-left text-sm hover:bg-muted/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring";

export function AppOverview({ nav, usage, connection, version, updateInfo, updateBlocked = false }: {
  nav: Navigation;
  /** The last row: the app's page in Usage. */
  usage: { href: string; title: string; hint: string };
  connection?: { from: string; to: string };
  version?: string;
  updateInfo?: string;
  /** The app gets no updates (the Updates tab says why). */
  updateBlocked?: boolean;
}) {
  const { t, select, title, updateAvailable } = nav;
  // The unified apps API supplies the displayed versions as “installed → available”.
  const available = updateInfo?.split(" → ")[1]?.trim();
  const updateHint = updateAvailable && available
    ? t("tabs.versionReady", { version: available })
    : version
      ? t(updateAvailable ? "tabs.versionWithUpdate" : updateBlocked ? "tabs.versionBlocked" : "tabs.versionCurrent", { version })
      : t(updateAvailable ? "tabs.ready" : updateBlocked ? "tabs.blocked" : "tabs.noUpdate");
  const rows = [
    ...(nav.hasOwnSettings ? [{ id: "app-settings", hint: t("tabs.ownHint", { app: title }) } as const] : []),
    { id: "access", hint: t("tabs.accessHint") },
    { id: "connections", hint: t("tabs.connectionsHint") },
    { id: "updates", hint: updateHint },
  ] as const;

  return (
    <div className="space-y-6">
      {(connection || updateAvailable) && (
        <div role="status" className="space-y-2 text-sm leading-relaxed [overflow-wrap:anywhere]">
          {connection && <p>
            {t("tabs.suggestion", connection)}{" "}
            <button className="font-medium text-primary underline underline-offset-4" type="button" onClick={() => select("connections")}>{t("tabs.review")}</button>
          </p>}
          {updateAvailable && <p>
            {t("tabs.updateWaiting", { app: title })}{" "}
            <button className="font-medium text-primary underline underline-offset-4" type="button" onClick={() => select("updates")}>{t("tabs.viewUpdate")}</button>
          </p>}
        </div>
      )}
      <AppSection id="glance" title={t("tabs.glance")}>
        <div className={groupClass}>
          {rows.map(({ id, hint }) => (
            <button
              key={id}
              type="button"
              className={overviewRow}
              onClick={() => select(id)}
            >
              <span className="min-w-0 font-medium">
                <TabLabel id={id} nav={nav} />
                <span className="mt-0.5 block font-normal text-muted-foreground [overflow-wrap:anywhere]">{hint}</span>
              </span>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            </button>
          ))}
          <Link href={usage.href} className={overviewRow}>
            <span className="min-w-0 font-medium">
              {usage.title}
              <span className="mt-0.5 block font-normal text-muted-foreground [overflow-wrap:anywhere]">{usage.hint}</span>
            </span>
            <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          </Link>
        </div>
      </AppSection>
    </div>
  );
}

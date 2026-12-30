"use client";

import { TriangleAlert } from "lucide-react";
import Link from "next/link";
import { useState, type ReactNode } from "react";
import { buttonVariants } from "@/components/ui/button";
import { DEFAULT_PROJECT, type ContainerEntry } from "@/lib/containers/inventory";
import { folderName } from "@/lib/market/household-dictionary";
import { USAGE_PAGE } from "@/lib/usage/address";
import type { UsageFolder, UsageReport } from "@/lib/usage/types";
import { UsageCharts, type FindPast, type Measured } from "./charts";
import { ContainerLog, ContainerNetwork, ContainerSummary, TabBar, useDetails, type Tab } from "./container-tabs";
import { moment, runningFor, size, type Measure, type Translate } from "./format";
import { appsById, groupViews, measuresOf, partCell, still, troubleWord, type GroupView, type PartView } from "./model";
import { CellText, GroupIcon, NameLink, Notice, PeriodBar, Rows, Section, Sign, useUsageText } from "./parts";
import { RestartButton, restartWarning, sharingApps } from "./restart";
import { pastKey, type UsageState } from "./store";
import { ReadingOrFailed, type UsageActions } from "./usage-start";

/** What a page is about: a group, and the container whose tabs it carries (one of several, or an app's only one). */
export interface Subject {
  view: GroupView;
  part?: PartView;
  /** The page of one container among several, not of its app. */
  within: boolean;
  title: string;
}

/** What an address leads to now; undefined: nothing (any more). */
export function subjectOf(views: GroupView[], group: string, container: string | undefined, t: Translate): Subject | undefined {
  const view = views.find((candidate) => candidate.id === group);
  if (!view) return undefined;
  const only = view.kind !== "youeye" && view.entries.length === 1;
  const part = container === undefined ? (only ? view.parts.find((candidate) => candidate.entry) : undefined) : view.parts.find((candidate) => candidate.entry?.name === container);
  if (container !== undefined && !part) return undefined;
  const within = !only && part !== undefined;
  return { view, part, within, title: !within ? view.name : view.kind === "youeye" ? part.name : t("part.of", { app: view.name, name: part.name }) };
}

/** What YouEye does about it by itself, or why nobody needs to do anything. */
export function careOf({ view, part, within }: Subject, appName: string, t: Translate): string | null {
  const entry = part?.entry;
  if (entry?.kind === "kept") {
    return t(({ "app-update": "care.keptApp", "part-update": "care.keptPart", "ai-update": "care.keptAi", "removed-app": "care.keptRemoved" } as const)[entry.kept ?? "app-update"], { app: appName });
  }
  if (entry?.kind === "unknown") return t(entry.holdsUpdates ? "care.unknownHolds" : "care.unknown");
  if (view.off) return t("care.off");
  switch (entry?.trouble?.code) {
    case "keeps-stopping": return t("care.keepsStopping");
    case "stopped": return t("care.stopped");
    case "missing": return t("care.missing", { app: view.name });
    case "not-answering": return t(entry.youeye === "pihole" ? "care.notAnsweringPihole" : "care.notAnswering");
  }
  if (entry?.restart === "self") return t("care.self");
  return within ? t("care.ours") : null;
}

/** A container's state in words; its trouble said with since when. */
export function stateOf(entry: ContainerEntry, view: GroupView, locale: string, t: Translate): { text: string; tone: "ok" | "off" | "trouble" } {
  if (entry.kind === "kept") return { text: t(entry.kept === "removed-app" ? "state.keptRemoved" : "state.keptUpdate"), tone: "off" };
  if (view.off) return offState(view, locale, t);
  switch (entry.trouble?.code) {
    case "keeps-stopping": return { text: t("state.keepsStopping", { when: moment(entry.trouble.since, locale) }), tone: "trouble" };
    case "not-answering": return { text: t("state.notAnswering", { when: moment(entry.trouble.since, locale) }), tone: "trouble" };
    case "missing": return { text: t("state.missing"), tone: "trouble" };
    case "stopped": return { text: t("state.stopped"), tone: "trouble" };
  }
  if (!still(entry)) return { text: runningFor(entry.since, t), tone: "ok" };
  return { text: t(entry.state === "stopped" ? "state.stopped" : "state.other"), tone: "off" };
}
const offState = (view: GroupView, locale: string, t: Translate) => ({ text: view.app?.offSince ? t("state.offSince", { when: moment(view.app.offSince, locale) }) : t("state.off"), tone: "off" as const });

function State({ tone, children }: { tone: "ok" | "off" | "trouble"; children: ReactNode }) {
  return (
    <p className="mt-1.5 flex items-start gap-2 text-sm">
      {tone === "trouble" ? <TriangleAlert className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
        : <span className={`mt-1.5 size-2 shrink-0 rounded-full ${tone === "ok" ? "bg-emerald-600 dark:bg-emerald-400" : "bg-muted-foreground/50"}`} aria-hidden="true" />}
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
    </p>
  );
}

export interface DetailProps { state: UsageState; actions: UsageActions; restart: (entry: ContainerEntry, busyText: string) => void; group: string; container?: string }

/** An app's page (or "YouEye itself", or a container of nobody's), and the page of one of its containers. */
export function UsageDetail(props: DetailProps) {
  const { state, actions, group, container } = props;
  const { text } = useUsageText();
  const views = groupViews(state.live, state.inventory, text);
  const subject = subjectOf(views, group, container, text);
  const [seen, setSeen] = useState<string | null>(null);
  if (subject && subject.title !== seen) setSeen(subject.title);
  if (!state.inventory) return <ReadingOrFailed state={state} refresh={actions.refresh} />;
  if (!subject) return <NotThere name={seen} />;
  return <Found {...props} subject={subject} />;
}

/** An address that leads nowhere, or what it led to went away while its page was open. */
export function NotThere({ name }: { name?: string | null }) {
  const { t } = useUsageText();
  return (
    <div role="status" className="py-6">
      <h1 className="text-2xl font-semibold tracking-tight">{t("title")}</h1>
      <p className="mt-3 text-sm">{name ? t("gone", { name }) : t("noPage")}</p>
      <p className="mt-2 text-sm"><NameLink href={USAGE_PAGE}>{t("toUsage")}</NameLink></p>
    </div>
  );
}

function Found({ state, actions, restart, subject }: DetailProps & { subject: Subject }) {
  const { t, text, locale } = useUsageText();
  const { live, inventory } = state;
  const { view, part, within, title } = subject;
  const entry = part?.entry;
  const missing = entry?.trouble?.code === "missing";
  const loaded = useDetails(missing ? undefined : entry);
  const [chosen, setTab] = useState<Tab>("summary");
  const tab = entry && !missing ? chosen : "summary";
  const names = appsById(inventory);
  const appName = entry?.appId ? names.get(entry.appId)?.name ?? entry.appId : view.name;
  const care = careOf(subject, appName, text);
  const restarted = entry && state.restarts[`${entry.project}/${entry.name}`];
  const settings = view.kind === "app" && !view.app?.damaged;
  const sub = view.kind === "youeye" ? (part ? part.hint ?? t("part.ofYouEye") : t("part.itselfHint"))
    : view.kind === "unknown" ? `${t("part.notOurs")}${entry && entry.project !== DEFAULT_PROJECT ? ` ${t("part.project", { project: entry.project })}` : ""}` : null;

  const states = () => {
    if (restarted?.state === "running") return <State tone="off">{t("state.restarting")}</State>;
    if (entry) { const said = stateOf(entry, view, locale, text); return <State tone={said.tone}>{said.text}</State>; }
    if (view.app?.damaged) return <State tone="trouble">{t("under.damaged")}</State>;
    if (view.off) return <State tone="off">{offState(view, locale, text).text}</State>;
    if (view.troubles.length) {
      return view.troubles.map((trouble) => {
        const href = view.parts.find((candidate) => candidate.entry === trouble.entry)?.href;
        return <State key={trouble.entry.name} tone="trouble">{href ? <NameLink href={href}>{trouble.full}</NameLink> : trouble.full}</State>;
      });
    }
    if (view.kind === "youeye" || !view.entries.length) return null;
    const running = view.entries.filter((candidate) => !still(candidate)).length;
    return running === view.entries.length ? <State tone="ok">{t("state.all", { count: running })}</State> : <State tone="off">{t("state.some", { running, count: view.entries.length })}</State>;
  };

  const summary = (
    <>
      {live && !live.available && <Notice>{t("notYet")}</Notice>}
      {live?.available && <Charts state={state} actions={actions} subject={subject} />}
      <div className="mt-8 grid grid-cols-[minmax(0,1fr)] gap-9 empty:hidden">
        {!within && view.parts.length > 1 && <Parts view={view} live={live} alone={entry !== undefined} />}
        {!entry && view.kind === "app" && <Folders view={view} live={live} />}
        {entry && !missing && <ContainerSummary loaded={loaded} folderBytes={within ? undefined : (folder) => foldersOf(live).find((entry) => entry.folder === folder)?.bytes} />}
      </div>
    </>
  );

  return (
    <>
      <header className="flex items-start gap-3.5">
        <GroupIcon view={view} size={view.kind === "app" ? 48 : 32} />
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight [overflow-wrap:anywhere]">{title}</h1>
          {sub && <p className="mt-0.5 text-sm text-muted-foreground">{sub}</p>}
          {entry && entry.name !== title && <p className="mt-0.5 font-mono text-[13px] text-muted-foreground [overflow-wrap:anywhere]">{entry.name}</p>}
          {states()}
        </div>
      </header>
      {(settings || entry?.restart === "yes") && (
        <div className="mt-4 flex flex-wrap gap-2">
          {entry?.restart === "yes" && <RestartButton entry={entry} title={title} warning={restartWarning(entry, view, sharingApps(names.values()), locale, text)} state={restarted} restart={restart} />}
          {settings && <Link data-slot="button" href={`/settings/apps/${encodeURIComponent(view.id)}`} className={`${buttonVariants({ variant: "outline", size: "sm" })} pointer-coarse:min-h-11`}>{t("page.settings", { app: view.name })}</Link>}
        </div>
      )}
      <div aria-live="polite">
        {restarted && restarted.state !== "running" && <div className="mt-3"><Sign>{restarted.state === "slow" ? t("restart.slow") : t("restart.failed", { reason: restarted.reason })}</Sign></div>}
      </div>
      {care && <p className="mt-3 max-w-[72ch] text-[13px] leading-relaxed text-muted-foreground">{care}</p>}
      {state.failed && state.readAt !== null && <p role="status" className="mt-3 text-[13px] text-muted-foreground">{t("stale", { when: moment(state.readAt, locale) })}</p>}
      {entry && !missing ? (
        <>
          <TabBar tab={tab} choose={setTab} name={title} />
          <div role="tabpanel" id="usage-tabpanel" aria-labelledby={`usage-tab-${tab}`}>
            {tab === "summary" ? summary : tab === "network" ? <ContainerNetwork entry={entry} loaded={loaded} app={appName} off={view.off} />
              : <ContainerLog key={`${entry.state} ${entry.since}`} entry={entry} name={title} />}
          </div>
        </>
      ) : <div className="mt-6">{summary}</div>}
    </>
  );
}

/** Whose charts a page draws, and where they are in a report over a time. */
export function measuredOf({ view, part, within, title }: Subject, live: UsageReport, day: UsageReport | undefined): { measured: Measured; find: FindPast } {
  const entry = part?.entry;
  const find: FindPast = (report) => {
    const group = report.groups.find((candidate) => candidate.id === view.id);
    return within ? group?.containers.find((candidate) => candidate.project === entry?.project && candidate.name === entry?.name) : group;
  };
  const now = within ? part!.numbers : view.numbers;
  const usesGpu = now.gpu !== undefined || (day && find(day)?.gpu !== undefined);
  const measures: Measure[] = view.kind === "kept" ? ["storage"] : measuresOf(live).filter((measure) => measure !== "gpu" || usesGpu);
  const resting = view.off ? "off" : (within ? still(entry!) : view.entries.length > 0 && view.entries.every(still)) ? "stopped" : null;
  return { find, measured: { key: within ? `${entry!.project}/${entry!.name}` : view.id, name: title, now, resting, storageInApps: within && part!.special === "shared", measures } };
}

function Charts({ state, actions, subject }: { state: UsageState; actions: UsageActions; subject: Subject }) {
  const { t } = useUsageText();
  const { period, live } = state;
  const day = state.past[pastKey("day", subject.view.id)];
  const past = period === "live" ? undefined : state.past[pastKey(period, subject.view.id)];
  const { measured, find } = measuredOf(subject, live!, day);
  return (
    <>
      <PeriodBar period={period} choose={actions.choosePeriod}>{period === "live" ? subject.view.kind === "kept" ? null : t("about.live") : past ? null : t("about.loading")}</PeriodBar>
      <div className="usage-page"><UsageCharts measured={measured} period={period} past={past} day={day} find={find} samples={state.samples} live={live} /></div>
    </>
  );
}

/** What an app (or YouEye) is made of, with the numbers now. */
function Parts({ view, live, alone }: { view: GroupView; live: UsageReport | null; alone: boolean }) {
  const { t, text } = useUsageText();
  const columns = live?.available ? measuresOf(live).filter((measure) => measure !== "gpu" || view.parts.some((part) => part.numbers.gpu !== undefined)) : [];
  const shares = view.kind === "app" && view.parts.some((part) => part.special === "database");
  return (
    <Section title={t(view.kind === "youeye" || alone ? "page.madeOf" : "page.containers")} lead={alone ? undefined : t(view.off ? "page.containersLeadOff" : "page.containersLead")}>
      <div className="overflow-hidden rounded-[.875rem] border bg-card">
        <table className="w-full border-collapse text-sm">
          <thead className="border-b bg-muted text-[13px] text-muted-foreground">
            <tr>
              <th scope="col" className="px-3 py-2.5 text-left font-medium">{t(view.kind === "youeye" || alone ? "table.part" : "table.container")}</th>
              {columns.map((column) => <th key={column} scope="col" className="px-2 py-2.5 text-right font-medium last:pr-3">{t(`measure.${column}`)}</th>)}
            </tr>
          </thead>
          <tbody>
            {view.parts.map((part) => (
              <tr key={part.key} className="border-t first:border-t-0">
                <td className="px-3 py-2 pointer-coarse:py-0.5">
                  {part.href && part.entry && !alone ? <NameLink row href={part.href}>{part.name}</NameLink> : <span className="inline-flex items-center [overflow-wrap:anywhere] pointer-coarse:min-h-11">{part.name}</span>}
                  {part.entry?.trouble && <Sign>{troubleWord(part.entry, text)}</Sign>}
                </td>
                {columns.map((column) => <td key={column} className="whitespace-nowrap px-2 py-2 text-right tabular-nums last:pr-3"><CellText cell={partCell(part, view, column)} measure={column} /></td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {shares && <p className="mt-3 max-w-[72ch] text-[13px] leading-relaxed text-muted-foreground">{t("page.sharedNote")}</p>}
    </Section>
  );
}

/** The household's folders an app uses: named, with their size, never part of its own numbers. */
const foldersOf = (live: UsageReport | null) => (live?.disks ?? []).flatMap((disk) => disk.people).filter((entry): entry is UsageFolder => entry.kind === "folder");

function Folders({ view, live }: { view: GroupView; live: UsageReport | null }) {
  const { t, locale } = useUsageText();
  const folders = foldersOf(live).filter((entry) => entry.apps.includes(view.id));
  if (!folders.length) return null;
  return (
    <Section title={t("page.folders")} lead={t("page.folderNote", { app: view.name, count: folders.length })}>
      <Rows rows={folders.map((folder) => ({ key: folder.folder, name: folderName(folder.names, locale, folder.folder), value: size(folder.bytes, locale) }))} />
    </Section>
  );
}

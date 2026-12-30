"use client";

import { useEffect, type ReactNode } from "react";
import { PageHeader } from "@/components/settings-shell/page-header";
import { groupIdOf, usageHref } from "@/lib/usage/address";
import type { UsageDisk } from "@/lib/usage/types";
import { DISK_COLOURS, diskParts, growerOf, keptRows, peopleRows } from "./disk-parts";
import { moment, size, type Measure, type Period } from "./format";
import { appsById, beganWithin, groupViews, inOrder, measuresOf, shownIn, sorted, steadyOrder, type Order, type Shown, type Sort } from "./model";
import { linkClass, NameLink, Notice, PeriodBar, Rows, Section, useUsageText } from "./parts";
import { pastKey, type UsageState } from "./store";
import { layoutFor, MeasureSwitch, UsageTable } from "./usage-table";

export interface UsageActions {
  choosePeriod: (period: Period) => void;
  chooseSort: (sort: Sort) => void;
  fold: (id: string) => void;
  keepOrder: (order: Order) => void;
  refresh: () => void;
}

export interface StartProps { state: UsageState; actions: UsageActions; width: number; siteName: string; gpuName?: string }

/** Usage: the whole box, every app and "YouEye itself", then what lies on its disk. */
export function UsageStart({ state, actions, width, siteName, gpuName }: StartProps) {
  const { t, text, locale } = useUsageText();
  const { live, inventory, period } = state;
  const measures = measuresOf(live);
  const sort = state.sort === "gpu" && !measures.includes("gpu") ? "cpu" : state.sort;
  const ranges = { day: state.past[pastKey("day")], month: state.past[pastKey("month")], year: state.past[pastKey("year")] };
  const shown = shownIn(period, live, ranges);
  const views = groupViews(shown.numbers, inventory, text);
  const order = steadyOrder(state.order, `${sort} ${period} ${shown.numbers === null ? "" : shown.numbers.range?.range ?? "live"}`, sorted(views, sort, locale));
  const { keepOrder } = actions;
  useEffect(() => { keepOrder(order); }, [keepOrder, order]);
  const layout = layoutFor(width);
  const measure: Measure = sort === "name" ? "cpu" : sort;
  const table = { views: inOrder(views, order), measures, shown, live, sort, open: state.open, layout, siteName, gpuName, chooseSort: actions.chooseSort, fold: actions.fold };

  return (
    <>
      <PageHeader title={t("title")} description={t("description")} />
      <StartNotices state={state} />
      {!inventory ? <ReadingOrFailed state={state} refresh={actions.refresh} /> : (
        <>
          {state.failed && state.readAt !== null && <p role="status" className="mb-4 text-[13px] text-muted-foreground">{t("stale", { when: moment(state.readAt, locale) })}</p>}
          <PeriodBar period={period} choose={actions.choosePeriod}><About state={state} shown={shown} reading={period !== "live" && !ranges[period]} lines={layout !== "table"} /></PeriodBar>
          {layout === "one" && live?.available && <MeasureSwitch {...table} />}
          <UsageTable {...table} />
          {live?.available && <TableNote state={state} measure={measure} lines={shown.counted && layout !== "table"} />}
          {live?.available && <Disks state={state} />}
        </>
      )}
    </>
  );
}

export function ReadingOrFailed({ state, refresh }: { state: UsageState; refresh: () => void }) {
  const { t } = useUsageText();
  if (!state.failed) return <p role="status" className="py-8 text-sm text-muted-foreground">{t("loading")}</p>;
  return (
    <div role="alert" className="py-8 text-sm">
      <p>{t("unreadable")}</p>
      <button type="button" onClick={refresh} className={`${linkClass} mt-1 min-h-9 pointer-coarse:min-h-11`}>{t("tryAgain")}</button>
    </div>
  );
}

function About({ state, shown, reading, lines }: { state: UsageState; shown: Shown; reading: boolean; lines: boolean }): ReactNode {
  const { t, locale } = useUsageText();
  const { live, period } = state;
  if (!live?.available) return null;
  if (reading) return t("about.loading");
  if (!shown.counted) return live.countingSince ? t("about.nowSince", { when: moment(live.countingSince, locale) }) : t("about.live");
  if (period === "live") return `${t("about.live")}${lines ? `. ${t("about.lines")}` : ""}`;
  const since = beganWithin(shown.numbers);
  return `${t(`about.${period}`)}${since ? `, ${t("about.since", { when: moment(since, locale) })}` : ""}`;
}

function TableNote({ state, measure, lines }: { state: UsageState; measure: Measure; lines: boolean }) {
  const { t, locale } = useUsageText();
  const { live } = state;
  const cache = live?.box.fileCache;
  const note = measure === "cpu" ? t("note.cpu", { count: live?.cores ?? 1 })
    : measure === "memory" ? cache ? t("note.memory", { size: size(cache, locale) }) : t("note.memoryPlain")
      : measure === "storage" ? t(live?.countedAt ? "note.storage" : "note.storageNone") : t("note.gpu");
  return <p className="mt-3 max-w-[72ch] text-[13px] leading-relaxed text-muted-foreground">{note}{lines && ` ${t("note.scale")}`}</p>;
}

function StartNotices({ state }: { state: UsageState }) {
  const { t, text, locale } = useUsageText();
  const { live, inventory } = state;
  const apps = appsById(inventory);
  const day = state.past[pastKey("day")] ?? null;
  const filling = day?.filling?.[0];
  const holding = (inventory?.containers ?? []).filter((entry) => entry.holdsUpdates);
  const grower = filling?.most ? growerOf(filling.most, day, apps, locale, text) : null;
  const days = filling ? Math.round(filling.days) : 0;
  return (
    <>
      {filling && (
        <Notice note={t("filling.once")}>
          <b className="font-semibold">{filling.main ? t(days < 1 ? "filling.today" : "filling.title", { days }) : t(days < 1 ? "filling.todayDisk" : "filling.titleDisk", { days, disk: filling.disk })}</b>
          {grower && filling.most && <> {t.rich("filling.most", { size: size(filling.most.grew, locale), name: () => (grower.href ? <NameLink href={grower.href}>{grower.name}</NameLink> : <>{grower.name}</>) })}</>}
        </Notice>
      )}
      {holding.length > 0 && (
        <Notice note={t("holds.advice")}>
          <b className="font-semibold">{t.rich(holding.length > 1 ? "holds.more" : "holds.text", { count: holding.length - 1, name: () => <NameLink href={hrefOf(holding[0])}>{holding[0].name}</NameLink> })}</b> {t("holds.why")}
        </Notice>
      )}
      {live && !live.available && <Notice>{t("notYet")}</Notice>}
      {live?.available && live.problems.length > 0 && <p role="status" className="mb-4 text-[13px] text-muted-foreground">{t("missingParts")}</p>}
    </>
  );
}
const hrefOf = (entry: Parameters<typeof groupIdOf>[0]) => usageHref(groupIdOf(entry));

function DiskBar({ disk }: { disk: UsageDisk }) {
  const { t, locale } = useUsageText();
  const parts = diskParts(disk);
  const say = (part: (typeof parts)[number]) => `${t(`disk.${part.kind}`)} ${size(part.bytes, locale)}`;
  return (
    <>
      <div role="img" aria-label={parts.map(say).join(", ")} className="flex h-5 gap-0.5 overflow-hidden rounded-[4px]">
        {parts.map((part) => <span key={part.kind} title={say(part)} className="block min-w-[3px]" style={{ flex: `${part.bytes} 0 0`, background: DISK_COLOURS[part.kind] }} />)}
      </div>
      <ul className="mt-2.5 flex flex-wrap gap-x-5 gap-y-1.5 text-[13px]" aria-hidden="true">
        {parts.map((part) => (
          <li key={part.kind} className="flex items-center gap-1.5">
            <span className="size-2.5 shrink-0 rounded-[3px]" style={{ background: DISK_COLOURS[part.kind] }} />{t(`disk.${part.kind}`)}
            <span className="tabular-nums text-muted-foreground">{size(part.bytes, locale)}</span>
          </li>
        ))}
      </ul>
    </>
  );
}

function Disks({ state }: { state: UsageState }) {
  const { t, text, locale } = useUsageText();
  const { live, inventory } = state;
  if (!live) return null;
  const apps = appsById(inventory);
  const people = peopleRows(live, apps, locale, text);
  const kept = keptRows(live, apps, locale, text);
  const rows = (list: typeof people) => list.map((row) => ({ key: row.key, name: row.name, hint: row.hint, value: size(row.bytes, locale) }));
  return (
    <div className="mt-8 grid grid-cols-[minmax(0,1fr)] gap-9">
      {live.disks.length === 0 && <Section title={t("disk.title")}><p className="text-sm text-muted-foreground">{t("disk.waiting")}</p></Section>}
      {live.disks.map((disk) => <Section key={disk.name} title={disk.main ? t("disk.title") : t("disk.other", { name: disk.name })}><DiskBar disk={disk} /></Section>)}
      {people.length > 0 && <Section title={t("people.title")} lead={t("people.lead")}><Rows rows={rows(people)} /></Section>}
      {kept.length > 0 && <Section title={t("kept.title")} lead={t("kept.lead")}><Rows rows={rows(kept)} /></Section>}
    </div>
  );
}

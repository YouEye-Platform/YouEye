"use client";

import { ChevronRight, Server } from "lucide-react";
import Link from "next/link";
import type { UsageReport } from "@/lib/usage/types";
import { lineOf, size, type Measure } from "./format";
import { SmallLine } from "./lines";
import { groupCell, partCell, sharedScale, troubleWord, underName, type GroupView, type PartView, type Shown, type Sort } from "./model";
import { CellText, GroupIcon, Sign, useUsageText } from "./parts";

/** `wide`: every number and a line. `table`: every number. `one`: one measure at a time (a phone, a tablet beside the menu). */
export type Layout = "wide" | "table" | "one";
export const layoutFor = (width: number): Layout => (width >= 800 ? "wide" : width >= 640 ? "table" : "one");

const nameClass = "min-w-0 py-1 text-left font-medium text-foreground hover:underline focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring [overflow-wrap:anywhere]";

export interface TableProps {
  views: GroupView[];
  measures: Measure[];
  shown: Shown;
  live: UsageReport | null;
  sort: Sort;
  open: ReadonlySet<string>;
  layout: Layout;
  siteName: string;
  gpuName?: string;
  chooseSort: (sort: Sort) => void;
  fold: (id: string) => void;
}

function useBoxLine({ live, gpuName }: Pick<TableProps, "live" | "gpuName">) {
  const { t, locale } = useUsageText();
  return (measure: Measure): string => {
    if (measure === "cpu") return live?.cores ? t("table.cores", { count: live.cores }) : "";
    if (measure === "gpu") return gpuName ?? "";
    const total = measure === "memory" ? live?.box.memoryTotal : live?.disks.find((disk) => disk.main)?.total;
    return total ? t("table.of", { size: size(total, locale) }) : "";
  };
}

export function UsageTable(props: TableProps) {
  const { views, measures, shown, sort, open, layout, siteName, chooseSort, fold } = props;
  const { t, text, say } = useUsageText();
  const boxLine = useBoxLine(props);
  const measure: Measure = sort === "name" ? "cpu" : sort;
  const one = layout === "one";
  const columns = one ? [measure] : measures;
  const line = shown.lines !== null && layout !== "table";
  const top = sharedScale(views.map((view) => ({ ...view, lines: shown.lines?.groups.find((group) => group.id === view.id)?.lines })), measure);
  const width = one ? 56 : 100;
  const linesOf = new Map((shown.lines?.groups ?? []).map((group) => [group.id, group]));
  const boxSeries = lineOf(shown.lines?.box.lines, measure);
  const pad = one ? "px-2" : "px-3";

  const head = (key: Sort, label: string) => (
    <th key={key} scope="col" aria-sort={sort === key ? (key === "name" ? "ascending" : "descending") : undefined} className="p-0 font-medium">
      <button type="button" onClick={() => chooseSort(key)}
        className={`min-h-10 w-full whitespace-nowrap px-3 py-2.5 hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring pointer-coarse:min-h-11 ${key === "name" ? "text-left" : "text-right"} ${sort === key ? "font-semibold text-primary" : ""}`}>
        {label}
      </button>
    </th>
  );

  const partRow = (view: GroupView, part: PartView) => {
    const trouble = part.entry && troubleWord(part.entry, text);
    const series = part.entry ? linesOf.get(view.id)?.containers.find((container) => container.project === part.entry!.project && container.name === part.entry!.name)?.lines : undefined;
    return (
      <tr key={`${view.id}/${part.key}`} className="text-[13px] text-muted-foreground last:[&>td]:pb-3">
        <td className={`${pad} py-1 ${one ? "pl-[4.75rem]" : "pl-[5.5rem]"}`}>
          {part.href && part.entry ? <Link href={part.href} className={`${nameClass} inline-flex items-center font-normal text-muted-foreground pointer-coarse:min-h-11`}>{part.name}</Link> : <span className="inline-flex items-center py-1 [overflow-wrap:anywhere]">{part.name}</span>}
          {trouble && <Sign>{trouble}</Sign>}
        </td>
        {columns.map((column) => <td key={column} className={`${pad} whitespace-nowrap py-1 text-right tabular-nums`}><CellText cell={partCell(part, view, column)} measure={column} /></td>)}
        {line && <td className={`${pad} py-1 text-right`}>{one && series && part.special !== "shared" && !(measure === "gpu" && !series.gpu) && <SmallLine series={lineOf(series, measure)} top={top} width={width} />}</td>}
      </tr>
    );
  };

  const groupRow = (view: GroupView) => {
    const many = view.parts.length > 1;
    const unfolded = many && open.has(view.id);
    const under = underName(view, text);
    // On a phone the sign is a row of its own that leads straight to the container it is about.
    const apart = one && under?.sign && view.troubles.length > 0;
    const troubled = view.troubles.length === 1 ? view.parts.find((part) => part.entry === view.troubles[0].entry)?.href : undefined;
    return [
      <tr key={view.id} className="border-t">
        <td className={`${pad} py-2`}>
          <span className="flex min-w-0 items-center gap-2">
            {many ? (
              <button type="button" aria-expanded={unfolded} aria-label={t("table.open", { name: view.name })} onClick={() => fold(view.id)}
                className="grid h-8 w-7 shrink-0 place-items-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:h-11 pointer-coarse:w-9">
                <ChevronRight className={`size-4 ${unfolded ? "rotate-90" : ""}`} aria-hidden="true" />
              </button>
            ) : <span className="w-7 shrink-0 pointer-coarse:w-9" />}
            <GroupIcon view={view} />
            <span className="min-w-0">
              <Link href={view.href} className={`${nameClass} inline-flex items-center pointer-coarse:min-h-11`}>{view.name}</Link>
              {under && !apart && (under.sign ? <Sign>{under.text}</Sign> : <span className="block text-[13px] text-muted-foreground">{under.text}</span>)}
            </span>
          </span>
        </td>
        {columns.map((column) => <td key={column} className={`${pad} whitespace-nowrap py-2 text-right tabular-nums`}><CellText cell={groupCell(view, column)} measure={column} /></td>)}
        {line && <td className={`${pad} py-2 text-right`}><SmallLine series={lineOf(linesOf.get(view.id)?.lines, measure)} top={top} width={width} /></td>}
      </tr>,
      ...(apart ? [
        <tr key={`${view.id} sign`}>
          <td colSpan={columns.length + (line ? 2 : 1)} className="px-2 pb-2 pl-[4.75rem]">
            <Link href={troubled ?? view.href} className="inline-flex min-h-8 items-center hover:underline focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:min-h-11"><Sign>{under!.text}</Sign></Link>
          </td>
        </tr>] : []),
      ...(unfolded ? view.parts.map((part) => partRow(view, part)) : []),
    ];
  };

  return (
    <div className="overflow-hidden rounded-[.875rem] border bg-card">
      <table className="w-full border-collapse text-sm">
        <caption className="sr-only">{one ? t(`measure.${measure}`) : t("table.label")}</caption>
        <thead className={one ? "sr-only" : "border-b bg-muted text-[13px] text-muted-foreground"}>
          {one ? (
            <tr><th scope="col">{t("table.app")}</th><th scope="col">{t(`measure.${measure}`)}</th>{line && <th scope="col">{t("table.line")}</th>}</tr>
          ) : (
            <tr>
              {head("name", t("table.app"))}
              {columns.map((column) => head(column, t(`measure.${column}`)))}
              {line && <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-right font-medium">{t(`lineHead.${shown.linePeriod}`, { measure: t(`measure.${measure}`) })}</th>}
            </tr>
          )}
        </thead>
        <tbody className="[&>tr:first-child]:border-t-0">
          {!one && (
            <tr className="font-semibold">
              <td className="px-3 py-2">
                <span className="flex min-w-0 items-center gap-2">
                  <span className="w-7 shrink-0 pointer-coarse:w-9" />
                  <span className="grid size-8 shrink-0 place-items-center text-muted-foreground" aria-hidden="true"><Server className="size-[18px]" strokeWidth={1.75} /></span>
                  <span className="min-w-0 [overflow-wrap:anywhere]">{t("table.box", { name: siteName })}</span>
                </span>
              </td>
              {columns.map((column) => (
                <td key={column} className="px-3 py-2 text-right tabular-nums">
                  <span className="whitespace-nowrap">{say(column, shown.numbers?.box[column] ?? null)}</span>
                  <span className="block text-[12.5px] font-normal text-muted-foreground">{boxLine(column)}</span>
                </td>
              ))}
              {line && <td className="px-3 py-2 text-right"><SmallLine series={boxSeries} top={Math.max(...boxSeries.map((value) => value ?? 0), 0) || 1} width={width} /></td>}
            </tr>
          )}
          {views.flatMap(groupRow)}
        </tbody>
      </table>
    </div>
  );
}

/** Where only one measure fits: the whole box's numbers choose which. */
export function MeasureSwitch(props: Pick<TableProps, "measures" | "shown" | "live" | "sort" | "gpuName" | "chooseSort">) {
  const { t, say } = useUsageText();
  const boxLine = useBoxLine(props);
  const { measures, shown, sort, chooseSort } = props;
  const chosen = sort === "name" ? "cpu" : sort;
  return (
    <div role="group" aria-label={t("table.show")} className={`mb-3 grid overflow-hidden rounded-[.875rem] border bg-border ${measures.length === 4 ? "grid-cols-2 gap-px" : "grid-cols-3 gap-px"}`}>
      {measures.map((measure) => (
        <button key={measure} type="button" aria-pressed={chosen === measure} onClick={() => chooseSort(measure)}
          className={`min-w-0 px-3 py-2.5 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring ${chosen === measure ? "bg-[color-mix(in_srgb,var(--primary)_12%,var(--card))]" : "bg-card hover:bg-muted"}`}>
          <span className={`block text-[13px] ${chosen === measure ? "font-medium text-primary" : "text-muted-foreground"}`}>{t(`measure.${measure}`)}</span>
          <span className="block text-[17px] font-semibold tabular-nums">{say(measure, shown.numbers?.box[measure] ?? null)}</span>
          <span className="block text-[12.5px] text-muted-foreground [overflow-wrap:anywhere]">{boxLine(measure)}</span>
        </button>
      ))}
    </div>
  );
}

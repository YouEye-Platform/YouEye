"use client";

import type { UsageLines, UsageNumbers, UsageRange, UsageReport } from "@/lib/usage/types";
import { UsageChart, type Point } from "./lines";
import { drawable, growth, lineOf, moment, size, stepTime, timeTicks, type Measure, type Period } from "./format";
import { hasHistory } from "./model";
import { useUsageText } from "./parts";
import { LIVE_SPAN_MS, type Sample } from "./store";

/** Two samples further apart than this were not taken one after the other. */
const GAP_MS = 45_000;

/** Whose charts: its numbers now, and where its lines are in a report over a time. */
export interface Measured {
  /** `box`, a group's id or `<project>/<name>`, as in a sample. */
  key: string;
  name: string;
  now: UsageNumbers;
  /** It takes nothing now, and says why. */
  resting: "off" | "stopped" | null;
  /** The shared database's room is counted in the apps. */
  storageInApps?: boolean;
  measures: Measure[];
}
export type FindPast = (report: UsageReport) => (UsageNumbers & { lines?: UsageLines }) | undefined;

function pointsOf(report: UsageReport, lines: UsageLines | undefined, measure: Measure): Point[] {
  const range = report.range!;
  const series = lineOf(lines, measure);
  const from = Date.parse(range.from);
  const to = Date.parse(range.to);
  // Storage has one step more in front (what lay there when the time began), the others say what a step took.
  const step = measure === "storage" ? (to - from) / Math.max(1, series.length - 1) : (to - from) / Math.max(1, series.length);
  return series.map((value, index) => ({ at: from + step * (measure === "storage" ? index : index + 0.5), value }));
}

/** Processor, memory, storage and, for what has one, the GPU: now, over the chosen time, and how much it grew. */
export function UsageCharts({ measured, period, past, day, find, samples, live }: {
  measured: Measured;
  period: Period;
  /** The report over the chosen time (in Live none), and the last day's for storage in Live. */
  past: UsageReport | undefined;
  day: UsageReport | undefined;
  find: FindPast;
  samples: readonly Sample[];
  live: UsageReport | null;
}) {
  const { t, locale } = useUsageText();
  const wanted = period === "live" ? null : period;
  const empty = wanted && past && !hasHistory(past);
  return (
    <>
      {empty && (
        <p className="mb-5 rounded-[.875rem] border border-dashed px-5 py-7 text-sm text-muted-foreground">
          {live?.countingSince ? t("chart.empty", { when: moment(live.countingSince, locale) }) : t("chart.emptyUnknown")}
        </p>
      )}
      <div className="usage-duo">
        {measured.measures.map((measure) => (
          <OneChart key={measure} measure={measure} measured={measured} range={measure === "storage" ? wanted ?? "day" : wanted}
            report={measure === "storage" && !wanted ? day : past} find={find} samples={samples} />
        ))}
      </div>
    </>
  );
}

function OneChart({ measure, measured, range, report, find, samples }: {
  measure: Measure; measured: Measured; range: UsageRange | null; report: UsageReport | undefined; find: FindPast; samples: readonly Sample[];
}) {
  const { t, locale, say } = useUsageText();
  const now = measured.now[measure] ?? (measure === "gpu" ? 0 : null);
  const its = report && find(report);
  const points = report?.range && its ? pointsOf(report, its.lines, measure) : [];
  const drawn = drawable(points.map((point) => point.value));
  const title = <h3 className="text-sm font-semibold">{t(`measure.${measure}`)}</h3>;
  if (measure === "storage" && measured.storageInApps) return <div className="min-w-0">{title}<p className="mt-px text-[13px] text-muted-foreground">{t("chart.inApps")}</p></div>;

  const average = range && measure !== "storage" ? its?.[measure] ?? null : null;
  const line = (() => {
    if (measure === "storage") {
      const grew = its?.grew;
      if (now === null || !drawn || grew == null || !range) return say(measure, now);
      const more = growth(grew, locale);
      return more ? t("chart.grew", { value: size(now, locale), grew: more, span: t(`span.${range}`) }) : t("chart.same", { value: size(now, locale), span: t(`span.${range}`) });
    }
    const at = measured.resting ? t(`chart.${measured.resting}`) : null;
    if (at) return average === null || average === 0 ? at : `${at}, ${t("chart.averageOnly", { average: say(measure, average) })}`;
    if (average === null) return t("chart.now", { value: say(measure, now) });
    return t("chart.average", { value: say(measure, now), average: say(measure, average) });
  })();

  const span = t(`span.${range ?? "live"}`);
  const label = t("chart.label", { measure: t(`measure.${measure}`), name: measured.name, span });
  const valueText = (value: number | null) => (value === null ? t("chart.nothing") : say(measure, value));
  const summary = (list: Point[], when: (at: number) => string) => {
    const known = list.filter((point): point is { at: number; value: number } => point.value !== null);
    if (!known.length) return t("chart.nothing");
    const highest = known.reduce((best, point) => (point.value > best.value ? point : best));
    return t("chart.summary", { highest: valueText(highest.value), when: when(highest.at), now: measured.resting && measure !== "storage" ? t(`chart.${measured.resting}`) : valueText(now) });
  };

  let chart = null;
  if (range && report?.range && drawn) {
    const from = Date.parse(report.range.from);
    const to = Date.parse(report.range.to);
    const when = (at: number) => stepTime(range, at, locale);
    chart = <UsageChart measure={measure} points={points} from={from} to={to} ticks={timeTicks(range, from, to, locale)} label={label} summary={summary(points, when)} valueText={valueText} timeText={when} locale={locale} />;
  } else if (!range && !measured.resting) {
    const to = samples.at(-1)?.at ?? 0;
    const from = to - LIVE_SPAN_MS;
    const now_ = samples.flatMap((sample, index) => {
      const value = sample.numbers.get(measured.key)?.[measure] ?? (measure === "gpu" && sample.numbers.has(measured.key) ? 0 : null);
      const before = samples[index - 1];
      // The page was hidden: nothing was measured in between.
      return [...(before && sample.at - before.at > GAP_MS ? [{ at: (before.at + sample.at) / 2, value: null }] : []), { at: sample.at, value }];
    });
    const when = (at: number) => {
      const seconds = Math.round((to - at) / 1000);
      return seconds < 3 ? t("chart.justNow") : seconds < 60 ? t("chart.secondsAgo", { count: seconds }) : t("chart.minutesAgo", { count: Math.round(seconds / 60) });
    };
    const ticks = [{ x: 0, label: t("chart.minutesTick", { count: 10 }) }, { x: 0.5, label: t("chart.minutesTick", { count: 5 }) }, { x: 1, label: t("chart.justNow") }];
    if (now_.length) chart = <UsageChart measure={measure} points={now_} from={from} to={to} ticks={ticks} label={label} summary={summary(now_, when)} valueText={valueText} timeText={when} locale={locale} />;
  }
  return <div className="min-w-0">{title}<p className="mb-2.5 mt-px text-[13px] tabular-nums text-muted-foreground">{line}</p>{chart}</div>;
}

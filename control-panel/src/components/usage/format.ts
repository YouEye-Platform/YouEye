/** Numbers and times of the Usage pages, in the language of the page. A number that isn't known is null and never 0. */
import type { UsageLines, UsageRange } from "@/lib/usage/types";

export const MEASURES = ["cpu", "memory", "storage", "gpu"] as const;
export type Measure = (typeof MEASURES)[number];
export const PERIODS = ["live", "day", "month", "year"] as const;
export type Period = (typeof PERIODS)[number];
export type Translate = (key: string, values?: Record<string, string | number>) => string;

export const GB = 1024 ** 3;
const MB = 1024 ** 2;

/** "under 1%", "4%"; bytes as "80 MB", "3.4 GB", "212 GB" (1024-based, as everywhere in Settings). */
export function amount(measure: Measure, value: number, locale: string, t: Translate): string {
  if (measure === "cpu" || measure === "gpu") {
    if (value > 0 && value < 1) return t("number.underOne");
    return new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 }).format(value / 100);
  }
  return size(value, locale, measure === "storage");
}

export function size(bytes: number, locale: string, whole = true): string {
  const unit = (value: number, name: "gigabyte" | "megabyte" | "terabyte", digits: number) => new Intl.NumberFormat(locale,
    { style: "unit", unit: name, minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
  const gb = Math.abs(bytes) / GB;
  if (gb < 0.95) {
    const mb = bytes / MB;
    return unit(Math.abs(mb) < 10 ? Math.round(mb) : Math.round(mb / 10) * 10, "megabyte", 0);
  }
  if (gb >= 10_000) return unit(bytes / GB / 1024, "terabyte", 1);
  return unit(bytes / GB, "gigabyte", whole && gb >= 100 ? 0 : 1);
}

/** A limit as it was set: "512 MB", "1.5 GB". */
export function limitSize(bytes: number, locale: string): string {
  const gb = bytes >= GB;
  return new Intl.NumberFormat(locale, { style: "unit", unit: gb ? "gigabyte" : "megabyte", maximumFractionDigits: gb ? 2 : 0 }).format(bytes / (gb ? GB : MB));
}

/** "+610 MB", "−1.2 GB"; null: nothing to speak of. */
export function growth(bytes: number, locale: string): string | null {
  if (Math.abs(bytes) < 10 * MB) return null;
  return `${bytes > 0 ? "+" : "−"}${size(Math.abs(bytes), locale)}`;
}

/** A time as people say it: "08:41" today, else "27 Dec, 21:30" (with the year when it is another one). */
export function moment(iso: string | number, locale: string, now = Date.now()): string {
  const at = new Date(iso);
  const today = new Date(now);
  if (at.toDateString() === today.toDateString()) return new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(at);
  return new Intl.DateTimeFormat(locale, {
    day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", ...(at.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }),
  }).format(at);
}

/** "Running for 3 days", from since when. */
export function runningFor(since: string | null, t: Translate, now = Date.now()): string {
  if (!since) return t("state.running");
  const minutes = Math.floor((now - Date.parse(since)) / 60_000);
  if (minutes < 1) return t("state.runningNow");
  if (minutes < 60) return t("state.minutes", { count: minutes });
  if (minutes < 48 * 60) return t("state.hours", { count: Math.floor(minutes / 60) });
  return t("state.days", { count: Math.floor(minutes / 1440) });
}

/** A step of a chart, by its range. */
export function stepTime(range: UsageRange, at: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, range === "day" ? { weekday: "short", hour: "2-digit", minute: "2-digit" }
    : range === "month" ? { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }
      : { day: "numeric", month: "short", year: "numeric" }).format(at);
}

export interface Tick { x: number; label: string }

/** Where a chart's time axis is labelled: every 6 hours, every week, every quarter, in the reader's own time. */
export function timeTicks(range: UsageRange, from: number, to: number, locale: string): Tick[] {
  const span = to - from;
  const at = new Date(from);
  at.setMinutes(0, 0, 0);
  if (range === "day") at.setHours(Math.ceil((at.getHours() + 1) / 6) * 6);
  else if (range === "month") { at.setHours(0); at.setDate(at.getDate() + 1 + ((8 - (at.getDay() + 1) % 7) % 7)); } else { at.setHours(0); at.setDate(1); at.setMonth(at.getMonth() + 3 - (at.getMonth() % 3)); }
  const format = new Intl.DateTimeFormat(locale, range === "day" ? { hour: "numeric", minute: "2-digit" }
    : range === "month" ? { day: "numeric", month: "short" } : { month: "short" });
  const ticks: Tick[] = [];
  while (at.getTime() <= to && ticks.length < 8) {
    if (at.getTime() >= from) ticks.push({ x: (at.getTime() - from) / span, label: format.format(at) });
    if (range === "day") at.setHours(at.getHours() + 6);
    else if (range === "month") at.setDate(at.getDate() + 7);
    else at.setMonth(at.getMonth() + 3);
  }
  return ticks;
}

const PERCENT_TOPS = [10, 20, 50, 100];
const GB_TOPS = [0.1, 0.2, 0.5, 1, 2, 4, 8, 16, 20, 40, 80, 100, 200, 400, 800, 1000];

/** The top of a chart's scale: the next round number. */
export function niceTop(measure: Measure, highest: number): number {
  if (measure === "cpu" || measure === "gpu") return PERCENT_TOPS.find((top) => highest <= top) ?? Math.ceil(highest / 100) * 100;
  const gb = highest / GB;
  return (GB_TOPS.find((top) => gb <= top) ?? Math.ceil(gb / 500) * 500) * GB;
}

export function axisLabel(measure: Measure, value: number, locale: string): string {
  if (measure === "cpu" || measure === "gpu") return new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 }).format(value / 100);
  if (value === 0) return "0";
  const gb = value / GB;
  const [number, unit] = gb < 1 ? [Math.round(gb * 1000), "megabyte"] : gb >= 1000 ? [gb / 1000, "terabyte"] : [gb, "gigabyte"];
  return new Intl.NumberFormat(locale, { style: "unit", unit, maximumFractionDigits: 1 }).format(number as number);
}

export const lineOf = (lines: Partial<UsageLines> | undefined, measure: Measure) => lines?.[measure] ?? [];
/** A line needs two points somewhere. */
export const drawable = (line: ReadonlyArray<number | null>) => line.filter((value) => value !== null).length > 1;

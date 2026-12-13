/**
 * Days and times in the person's time zone: the Notifications page's day sections (Today, Yesterday, then dates)
 * and the time on each card (9:40 today, Yesterday, a weekday this week, else a date). Pure: `now` and the zone are
 * given, so midnight edges are tested in any zone.
 */

/** The calendar day of an instant in a time zone, as YYYY-MM-DD. */
export function dayKey(date: Date, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(date);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** The day `offset` days from a YYYY-MM-DD day (calendar arithmetic: no clock, no daylight saving). */
export function shiftDay(key: string, offset: number): string {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + offset)).toISOString().slice(0, 10);
}

export type DayKind = "today" | "yesterday" | "date";

export interface DaySection<T> {
  /** YYYY-MM-DD in the zone. */
  key: string;
  kind: DayKind;
  items: T[];
}

/** Splits a newest-first list into day sections. */
export function daySections<T extends { createdAt: string | Date }>(
  list: readonly T[],
  { now = new Date(), timeZone }: { now?: Date; timeZone?: string } = {},
): DaySection<T>[] {
  const today = dayKey(now, timeZone);
  const yesterday = shiftDay(today, -1);
  const sections: DaySection<T>[] = [];
  for (const item of list) {
    const key = dayKey(new Date(item.createdAt), timeZone);
    let section = sections[sections.length - 1];
    if (!section || section.key !== key) {
      section = { key, kind: key === today ? "today" : key === yesterday ? "yesterday" : "date", items: [] };
      sections.push(section);
    }
    section.items.push(item);
  }
  return sections;
}

/** A section's date heading ("Monday, 8 December"; the year only when it is not this year's). */
export function dayHeading(key: string, { now = new Date(), timeZone, locale }: { now?: Date; timeZone?: string; locale?: string } = {}): string {
  const [y, m, d] = key.split("-").map(Number);
  const noonUtc = new Date(Date.UTC(y, m - 1, d, 12));
  const thisYear = dayKey(now, timeZone).slice(0, 4) === key.slice(0, 4);
  return new Intl.DateTimeFormat(locale, {
    timeZone: "UTC", weekday: "long", day: "numeric", month: "long", ...(thisYear ? {} : { year: "numeric" }),
  }).format(noonUtc);
}

export type CardTime = { kind: "time" | "weekday" | "date"; text: string } | { kind: "yesterday"; text: "" };

/** The time on a card: the clock time today, "yesterday", the weekday within the week, else the date. */
export function cardTime(
  createdAt: string | Date,
  { now = new Date(), timeZone, locale }: { now?: Date; timeZone?: string; locale?: string } = {},
): CardTime {
  const date = new Date(createdAt);
  const key = dayKey(date, timeZone);
  const today = dayKey(now, timeZone);
  if (key >= today) return { kind: "time", text: new Intl.DateTimeFormat(locale, { timeZone, hour: "numeric", minute: "2-digit" }).format(date) };
  if (key === shiftDay(today, -1)) return { kind: "yesterday", text: "" };
  if (key > shiftDay(today, -7)) return { kind: "weekday", text: new Intl.DateTimeFormat(locale, { timeZone, weekday: "short" }).format(date) };
  const thisYear = key.slice(0, 4) === today.slice(0, 4);
  return { kind: "date", text: new Intl.DateTimeFormat(locale, { timeZone, day: "numeric", month: "short", ...(thisYear ? {} : { year: "numeric" }) }).format(date) };
}

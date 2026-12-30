/**
 * What the Usage pages show, worked out from the two answers they read (`GET /api/usage`, `GET /api/containers`): names,
 * what isn't as usual, the rows of the table with their numbers, their order and the scale of their small lines.
 * No reading and no drawing here, so every situation has a spec (tests/usage-page.spec.ts).
 */
import type { ContainerApp, ContainerEntry, ContainerInventory } from "@/lib/containers/inventory";
import type { YouEyePart } from "@/lib/containers/parts";
import { YOUEYE_GROUP, groupIdOf, usageHref } from "@/lib/usage/address";
import type { UsageContainer, UsageGroup, UsageNumbers, UsageReport } from "@/lib/usage/types";
import { GB, MEASURES, drawable, lineOf, type Measure, type Period, type Translate } from "./format";

export type Sort = Measure | "name";
type T = Translate;

const PART_KEYS: Record<YouEyePart, string> = {
  dashboard: "part.dashboard", "control-panel": "part.control-panel", id: "part.id", drive: "part.drive", ai: "part.ai", agents: "part.agents",
  database: "part.sharedDatabase", caddy: "part.caddy", pihole: "part.pihole",
};
export const youeyePartName = (part: YouEyePart, t: T) => t(PART_KEYS[part]);

const appName = (id: string | undefined, apps: ReadonlyMap<string, ContainerApp>) => (id === undefined ? "" : apps.get(id)?.name ?? id);
export const appsById = (inventory: ContainerInventory | null) => new Map((inventory?.apps ?? []).map((app) => [app.id, app]));

/** A container's name within its app ("Machine learning"), or for one that stands alone its whole name. */
export function containerName(entry: ContainerEntry, apps: ReadonlyMap<string, ContainerApp>, t: T): string {
  if (entry.kind === "youeye" && entry.youeye) return youeyePartName(entry.youeye, t);
  if (entry.kind === "unknown") return entry.name;
  if (entry.kind === "kept") {
    if (entry.kept === "removed-app") return t("part.keptFrom", { name: appName(entry.appId, apps) });
    const of = entry.youeye ? youeyePartName(entry.youeye, t) : entry.appId ? appName(entry.appId, apps) : entry.name;
    return t("part.beforeUpdate", { name: of });
  }
  if (entry.role === "main") return t("part.main");
  if (entry.role === "database") return t("part.database");
  if (entry.role === "cache") return t("part.cache");
  const words = (entry.part || entry.name).replace(/[-_]+/g, " ").trim();
  return entry.part && entry.part !== entry.name ? words.charAt(0).toUpperCase() + words.slice(1) : entry.name;
}

const TROUBLE = { stopped: "stopped", "keeps-stopping": "keepsStopping", "not-answering": "notAnswering", missing: "missing" } as const;
const OF_TROUBLE = { stopped: "ofStopped", "keeps-stopping": "ofKeepsStopping", "not-answering": "ofNotAnswering", missing: "ofMissing" } as const;
/** "Keeps stopping", on the container itself. */
export const troubleWord = (entry: ContainerEntry, t: T) => (entry.trouble ? t(`trouble.${TROUBLE[entry.trouble.code]}`) : "");
/** It takes nothing now: its cells stay empty, never 0. */
export const still = (entry: ContainerEntry) => entry.state !== "running" && entry.state !== "frozen";

export interface Trouble { entry: ContainerEntry; own: string; full: string }

export interface PartView {
  key: string;
  name: string;
  /** What it does, for the parts whose name doesn't say. */
  hint?: string;
  entry?: ContainerEntry;
  numbers: UsageNumbers;
  lines?: UsageContainer["lines"];
  /** `database`: an app's part of the shared one. `underneath`: the system. `shared`: the shared database itself. */
  special?: "database" | "underneath" | "shared";
  href?: string;
}

export interface GroupView {
  id: string;
  kind: UsageGroup["kind"];
  name: string;
  app?: ContainerApp;
  /** Turned off by a person, or a copy that never runs: only storage is said. */
  off: boolean;
  keptAs?: ContainerEntry["kept"];
  parts: PartView[];
  /** The containers of `parts`. */
  entries: ContainerEntry[];
  troubles: Trouble[];
  numbers: UsageNumbers;
  lines?: UsageGroup["lines"];
  href: string;
}

const NONE: UsageNumbers = { cpu: null, memory: null, storage: null };
const PART_ORDER: YouEyePart[] = ["dashboard", "control-panel", "id", "drive", "ai", "agents", "database", "caddy", "pihole"];
const ROLE_ORDER = { main: 0, other: 1, database: 2, cache: 3 } as const;

/** Every app, YouEye itself and every other container, with the numbers of `report` (none: only what there is). */
export function groupViews(report: UsageReport | null, inventory: ContainerInventory | null, t: T): GroupView[] {
  const apps = appsById(inventory);
  const measured = new Map((report?.groups ?? []).map((group) => [group.id, group]));
  const entries = new Map<string, ContainerEntry[]>();
  for (const entry of inventory?.containers ?? []) {
    const id = groupIdOf(entry);
    entries.set(id, [...(entries.get(id) ?? []), entry]);
  }
  const installed = (inventory?.apps ?? []).filter((app) => app.damaged || entries.has(app.id) || measured.has(app.id)).map((app) => app.id);
  // What the list of containers knows is what there is; the numbers follow it at the next reading.
  const ids = new Set([...installed, ...(inventory ? [YOUEYE_GROUP] : []), ...entries.keys()]);
  const views = [...ids].map((id): GroupView => {
    const own = entries.get(id) ?? [];
    const group = measured.get(id);
    const kind = group?.kind ?? own[0]?.kind ?? (id === YOUEYE_GROUP ? "youeye" : "app");
    const app = kind === "app" ? apps.get(id) : undefined;
    const numbersOf = new Map((group?.containers ?? []).map((container) => [`${container.project}/${container.name}`, container]));
    const alone = kind === "app" && own.length === 1;
    const parts = own.map((entry): PartView => {
      const container = numbersOf.get(`${entry.project}/${entry.name}`);
      return {
        key: `${entry.project}/${entry.name}`, name: containerName(entry, apps, t), entry, numbers: container ?? NONE, lines: container?.lines,
        ...(entry.youeye === "database" && kind === "youeye" ? { special: "shared" as const } : {}),
        ...(entry.youeye === "caddy" ? { hint: t("part.caddyHint") } : entry.youeye === "pihole" ? { hint: t("part.piholeHint") } : {}),
        href: kind === "app" || kind === "youeye" ? usageHref(id, alone ? undefined : entry.name) : usageHref(id),
      };
    }).sort((a, b) => (kind === "youeye" ? PART_ORDER.indexOf(a.entry!.youeye!) - PART_ORDER.indexOf(b.entry!.youeye!)
      : ROLE_ORDER[a.entry!.role ?? "other"] - ROLE_ORDER[b.entry!.role ?? "other"] || a.name.localeCompare(b.name)));
    if (group?.database) {
      parts.push({ key: "database", name: t("part.shared"), numbers: { ...NONE, storage: group.database.storage }, special: "database",
        ...(group.database.lines ? { lines: { cpu: [], memory: [], storage: group.database.lines.storage } } : {}) });
    }
    if (group?.underneath) parts.push({ key: "underneath", name: t("part.underneath"), numbers: group.underneath, lines: group.underneath.lines, special: "underneath" });
    const troubles = own.filter((entry) => entry.trouble).map((entry): Trouble => {
      const own_ = troubleWord(entry, t);
      return { entry, own: own_, full: alone ? own_ : t(`trouble.${OF_TROUBLE[entry.trouble!.code]}`, { name: containerName(entry, apps, t) }) };
    });
    const name = kind === "youeye" ? t("part.itself") : kind === "app" ? app?.name ?? id : own[0] ? containerName(own[0], apps, t) : id.split("/").pop()!;
    return {
      id, kind, name, app, off: kind === "kept" || (kind === "app" && app?.enabled === false), ...(own[0]?.kept ? { keptAs: own[0].kept } : {}),
      parts, entries: own, troubles, numbers: group ?? NONE, lines: group?.lines, href: usageHref(id),
    };
  });
  // Several containers of one app kept by one update carry one name: their own names tell them apart.
  const names = new Map<string, number>();
  for (const view of views) names.set(view.name, (names.get(view.name) ?? 0) + 1);
  return views.map((view) => (view.kind === "kept" && names.get(view.name)! > 1
    ? { ...view, name: t("part.named", { name: view.name, container: view.entries[0].name }) } : view));
}

/** What a row says under its name, folded or not: only when something isn't as usual. */
export function underName(view: GroupView, t: T): { text: string; sign: boolean } | null {
  if (view.kind === "unknown") return { text: t("under.unknown"), sign: false };
  if (view.kind === "kept") return { text: t(view.keptAs === "removed-app" ? "under.keptRemoved" : "under.kept"), sign: false };
  if (view.app?.damaged) return { text: t("under.damaged"), sign: true };
  if (view.off) return { text: t("under.off"), sign: false };
  if (view.troubles.length > 1) return { text: t("trouble.several", { count: view.troubles.length }), sign: true };
  return view.troubles.length ? { text: view.troubles[0].full, sign: true } : null;
}

export type Cell =
  | { kind: "value"; value: number }
  /** It doesn't run: nothing is said. */
  | { kind: "empty" }
  | { kind: "in-apps" }
  /** A dash: `untold` can't be told apart, `unmeasured` wasn't measured. */
  | { kind: "dash"; why: "untold" | "unmeasured" };

const known = (value: number | null | undefined, measure: Measure): Cell => (value === undefined && measure === "gpu" ? { kind: "value", value: 0 }
  : value == null ? { kind: "dash", why: "unmeasured" } : { kind: "value", value });

export function groupCell(view: GroupView, measure: Measure): Cell {
  if (measure !== "storage" && (view.off || (view.entries.length > 0 && view.entries.every(still)))) return { kind: "empty" };
  return known(view.numbers[measure], measure);
}

export function partCell(part: PartView, view: GroupView, measure: Measure): Cell {
  if (measure === "storage") return part.special === "shared" ? { kind: "in-apps" } : known(part.numbers.storage, measure);
  if (view.off || (part.entry && still(part.entry))) return { kind: "empty" };
  if (part.special === "database") return { kind: "dash", why: "untold" };
  return known(part.numbers[measure], measure);
}

/** GPU has a column only when the box has one that can be measured. */
export function measuresOf(report: UsageReport | null): Measure[] {
  return MEASURES.filter((measure) => measure !== "gpu" || report?.box.gpu !== undefined);
}

/** Highest first (names: A to Z); what has no number comes last. */
export function sorted(views: GroupView[], sort: Sort, locale: string): GroupView[] {
  const byName = (a: GroupView, b: GroupView) => a.name.localeCompare(b.name, locale);
  if (sort === "name") return [...views].sort(byName);
  const value = (view: GroupView) => { const cell = groupCell(view, sort); return cell.kind === "value" ? cell.value : -1; };
  return [...views].sort((a, b) => value(b) - value(a) || byName(a, b));
}

export interface Order { key: string; ids: string[] }
/** The rows keep their places while the numbers move: a new order only for another column or period (`key`). */
export function steadyOrder(before: Order | null, key: string, now: GroupView[]): Order {
  const ids = now.map((view) => view.id);
  if (!before || before.key !== key) return { key, ids };
  const there = new Set(ids);
  const placed = new Set(before.ids);
  const kept = [...before.ids.filter((id) => there.has(id)), ...ids.filter((id) => !placed.has(id))];
  return kept.length === before.ids.length && kept.every((id, index) => id === before.ids[index]) ? before : { key, ids: kept };
}
export function inOrder(views: GroupView[], order: Order): GroupView[] {
  const byId = new Map(views.map((view) => [view.id, view]));
  return order.ids.flatMap((id) => byId.get(id) ?? []);
}

const LEAST: Record<Measure, number> = { cpu: 5, gpu: 5, memory: GB / 2, storage: GB };
/** One scale for the small lines of all rows, from 0 to the highest of any app; the whole box has its own. */
export function sharedScale(views: GroupView[], measure: Measure): number {
  return Math.max(LEAST[measure], ...views.flatMap((view) => lineOf(view.lines, measure).map((value) => value ?? 0)));
}

/** Whether a report over a time has anything to show; before that the page shows what is used now. */
export const hasHistory = (report: UsageReport | null | undefined) => !!report?.range
  && (drawable(lineOf(report.box.lines, "cpu")) || drawable(lineOf(report.box.lines, "memory")));

/** Counting began inside the time that is shown. */
export const beganWithin = (report: UsageReport | null | undefined): string | null => (report?.range && report.countingSince
  && Date.parse(report.countingSince) > Date.parse(report.range.from) + 2 * report.range.stepSeconds * 1000 ? report.countingSince : null);

export interface Shown { period: Period; numbers: UsageReport | null; lines: UsageReport | null; linePeriod: "day" | "month" | "year"; counted: boolean }
/** Which answers the table shows: the numbers (now, or a time's averages) and the lines (in Live the last 24 hours'). */
export function shownIn(period: Period, live: UsageReport | null, ranges: Partial<Record<Period, UsageReport>>): Shown {
  const linePeriod = period === "live" ? "day" : period;
  const past = ranges[linePeriod] ?? null;
  const counted = hasHistory(past);
  return { period, linePeriod, counted, lines: counted ? past : null, numbers: period !== "live" && counted ? past : live };
}


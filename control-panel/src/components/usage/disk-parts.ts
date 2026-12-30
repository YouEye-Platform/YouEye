/** What lies on the disks, as Usage lists it under the table: the bar's parts, people's files and what is kept. */
import { folderName } from "@/lib/market/household-dictionary";
import type { UsageDisk, UsageFilling, UsageReport } from "@/lib/usage/types";
import type { ContainerApp } from "@/lib/containers/inventory";
import { usageHref, YOUEYE_GROUP } from "@/lib/usage/address";
import type { Translate } from "./format";

export type DiskPartKind = "people" | "apps" | "kept" | "youeye" | "unknown" | "free";
export const DISK_COLOURS: Record<DiskPartKind, string> = {
  people: "var(--usage-1)", apps: "var(--usage-2)", kept: "var(--usage-3)", youeye: "var(--usage-4)", unknown: "var(--usage-5)", free: "var(--usage-free)",
};
const sum = (list: Array<{ bytes: number }>) => list.reduce((total, entry) => total + entry.bytes, 0);

/** One disk's parts, adding up to its size; what takes nothing is left out. */
export function diskParts(disk: UsageDisk): Array<{ kind: DiskPartKind; bytes: number }> {
  return ([
    { kind: "people", bytes: sum(disk.people) }, { kind: "apps", bytes: disk.apps }, { kind: "kept", bytes: sum(disk.kept) },
    { kind: "youeye", bytes: disk.youeye }, { kind: "unknown", bytes: disk.unknown }, { kind: "free", bytes: disk.free },
  ] satisfies Array<{ kind: DiskPartKind; bytes: number }>).filter((part) => part.bytes > 0 || part.kind === "free");
}

export interface HeldRow { key: string; name: string; hint: string; bytes: number }
const list = (names: string[], locale: string) => new Intl.ListFormat(locale, { type: "conjunction" }).format(names);
const nameOf = (id: string, apps: ReadonlyMap<string, ContainerApp>) => apps.get(id)?.name ?? id;

/** The same thing on two disks is one row. */
function together(rows: HeldRow[]): HeldRow[] {
  const byKey = new Map<string, HeldRow>();
  for (const row of rows) {
    const before = byKey.get(row.key);
    byKey.set(row.key, before ? { ...before, bytes: before.bytes + row.bytes } : row);
  }
  return [...byKey.values()].filter((row) => row.bytes > 0).sort((a, b) => b.bytes - a.bytes);
}

export function peopleRows(report: UsageReport, apps: ReadonlyMap<string, ContainerApp>, locale: string, t: Translate): HeldRow[] {
  return together(report.disks.flatMap((disk) => disk.people.map((entry): HeldRow => {
    if (entry.kind !== "folder") {
      return entry.kind === "homes" ? { key: "homes", name: t("people.homes"), hint: t("people.homesHint"), bytes: entry.bytes }
        : { key: "time-machine", name: t("people.timeMachine"), hint: t("people.timeMachineHint"), bytes: entry.bytes };
    }
    const users = entry.apps.map((id) => nameOf(id, apps));
    return { key: `folder:${entry.folder}`, name: folderName(entry.names, locale, entry.folder), bytes: entry.bytes,
      hint: users.length ? t("people.folderUsed", { apps: list(users, locale), count: users.length }) : t("people.folder") };
  })));
}

export function keptRows(report: UsageReport, apps: ReadonlyMap<string, ContainerApp>, locale: string, t: Translate): HeldRow[] {
  return together(report.disks.flatMap((disk) => disk.kept.map((entry): HeldRow => {
    if (entry.kind === "versions") return { key: "versions", name: t("kept.versions"), hint: t("kept.versionsHint"), bytes: entry.bytes };
    if (entry.kind === "removed-app") {
      const app = nameOf(entry.app, apps);
      return { key: `removed:${entry.app}`, name: t("kept.removed", { app }), hint: t("kept.removedHint", { app }), bytes: entry.bytes };
    }
    const of = entry.apps.map((id) => nameOf(id, apps));
    return { key: "copies", name: t("kept.copies"), hint: of.length ? t("kept.copiesOf", { apps: list(of, locale) }) : t("kept.copiesHint"), bytes: entry.bytes };
  })));
}

/** What fills a disk, by name, and its page when it has one. */
export function growerOf(most: NonNullable<UsageFilling["most"]>, report: UsageReport | null, apps: ReadonlyMap<string, ContainerApp>, locale: string, t: Translate): { name: string; href?: string } {
  switch (most.kind) {
    case "app": return { name: nameOf(most.app, apps), href: usageHref(most.app) };
    case "youeye": return { name: t("part.itself"), href: usageHref(YOUEYE_GROUP) };
    case "container": {
      const group = report?.groups.find((candidate) => candidate.id.endsWith(`/${most.name}`) && candidate.kind !== "app");
      return { name: most.name, ...(group ? { href: usageHref(group.id) } : {}) };
    }
    case "folder": return { name: folderName(most.names, locale, most.folder) };
    case "homes": return { name: t("people.homes") };
    case "time-machine": return { name: t("people.timeMachine") };
    case "versions": return { name: t("kept.versions") };
    case "removed-app": return { name: t("kept.removed", { app: nameOf(most.app, apps) }) };
    case "update-copies": return { name: t("kept.copies") };
    default: return { name: t("disk.unknown") };
  }
}

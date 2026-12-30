"use client";

import { useTranslations } from "next-intl";
import { useSyncExternalStore } from "react";
import { USAGE_PAGE, YOUEYE_GROUP, usageAddress } from "@/lib/usage/address";

/** The apps' names as the Usage pages last read them, for the shell's Back link from a container to its app. */
let names: ReadonlyMap<string, string> = new Map();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export function setUsageNames(next: ReadonlyMap<string, string>): void {
  if (next.size === names.size && [...next].every(([id, name]) => names.get(id) === name)) return;
  names = next;
  listeners.forEach((listener) => listener());
}

const NONE = "";
function useUsageName(id: string | undefined): string {
  return useSyncExternalStore(subscribe, () => (id === undefined ? NONE : names.get(id) ?? NONE), () => NONE);
}

/** What the shell's Back link says when it leads into Usage: "Usage", or the app's name; else nothing. */
export function useUsageBackName(back: string | null): string {
  const t = useTranslations("usage");
  const at = back === USAGE_PAGE ? null : back?.startsWith(`${USAGE_PAGE}/`) ? usageAddress(back.slice(USAGE_PAGE.length + 1).split("/").map(decodeURIComponent)) : undefined;
  const name = useUsageName(at?.group);
  if (at === null) return t("title");
  return at?.group === YOUEYE_GROUP ? t("part.itself") : name;
}

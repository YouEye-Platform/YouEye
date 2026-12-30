"use client";

/**
 * What the Usage pages read and what the reader chose there, kept while they go from one of them to another: Usage opens
 * on Live by processor, and an app's page keeps the time chosen before it. Read only while the page is visible: every
 * 5 seconds in Live, else every 30; the lines over a time every 5 minutes (the box writes them down that often).
 */
import { useEffect, useSyncExternalStore } from "react";
import type { ContainerEntry, ContainerInventory } from "@/lib/containers/inventory";
import type { UsageNumbers, UsageRange, UsageReport } from "@/lib/usage/types";
import type { Period } from "./format";
import type { Order, Sort } from "./model";

export const LIVE_MS = 5_000;
const CALM_MS = 30_000;
const LINES_MS = 5 * 60_000;
/** What a page of Live can draw: the last 10 minutes it was open. */
export const LIVE_SPAN_MS = 10 * 60_000;
/** After a restart was asked for, how long its container may take to come back before the page says so. */
const RESTART_MS = 3 * 60_000;

export interface Sample { at: number; numbers: Map<string, UsageNumbers> }
export type RestartState = { state: "running"; since: string | null; at: number } | { state: "failed"; reason: string; code?: string } | { state: "slow"; since: string | null };

export interface UsageState {
  period: Period;
  sort: Sort;
  /** The rows folded out. */
  open: ReadonlySet<string>;
  live: UsageReport | null;
  inventory: ContainerInventory | null;
  /** Reports over a time by `<range>` (every small line) or `<range>|<group>` (that group's every step). */
  past: Readonly<Record<string, UsageReport>>;
  /** When both answers came last. */
  readAt: number | null;
  /** The last reading failed. */
  failed: boolean;
  samples: readonly Sample[];
  order: Order | null;
  /** By `<project>/<name>`. */
  restarts: Readonly<Record<string, RestartState>>;
}

export const FRESH: UsageState = {
  period: "live", sort: "cpu", open: new Set(), live: null, inventory: null, past: {}, readAt: null, failed: false, samples: [], order: null, restarts: {},
};

let state = FRESH;
const listeners = new Set<() => void>();
const set = (change: Partial<UsageState>) => { state = { ...state, ...change }; listeners.forEach((listener) => listener()); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return await response.json() as T;
}

/** One reading of Live as a point of its lines: the box, every group and every container. */
export function sampleOf(report: UsageReport, at: number): Sample {
  const numbers = new Map<string, UsageNumbers>([["box", report.box]]);
  for (const group of report.groups) {
    numbers.set(group.id, group);
    for (const container of group.containers) numbers.set(`${container.project}/${container.name}`, container);
    if (group.underneath) numbers.set("underneath", group.underneath);
  }
  return { at, numbers };
}

/** A restart is over once its container runs and began after it was asked for, however late. */
export function settleRestarts(restarts: UsageState["restarts"], containers: ContainerEntry[], now: number): UsageState["restarts"] {
  const next = { ...restarts };
  let changed = false;
  for (const [key, restart] of Object.entries(restarts)) {
    if (restart.state === "failed") continue;
    const entry = containers.find((container) => `${container.project}/${container.name}` === key);
    if (entry?.state === "running" && entry.since !== null && entry.since !== restart.since) delete next[key];
    else if (restart.state === "running" && now - restart.at > RESTART_MS) next[key] = { state: "slow", since: restart.since };
    else continue;
    changed = true;
  }
  return changed ? next : restarts;
}

let watched: { group?: string } = {};
let reading: Promise<void> | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let forget: ReturnType<typeof setTimeout> | undefined;
let pages = 0;
const readings = new Map<string, number>();

async function readNow(): Promise<void> {
  const [usage, containers] = await Promise.allSettled([fetchJson<UsageReport>("/api/usage"), fetchJson<ContainerInventory>("/api/containers")]);
  const at = Date.now();
  const change: Partial<UsageState> = { failed: usage.status === "rejected" || containers.status === "rejected" };
  if (usage.status === "fulfilled") {
    change.live = usage.value;
    if (usage.value.available) change.samples = [...state.samples.filter((sample) => at - sample.at < LIVE_SPAN_MS), sampleOf(usage.value, at)];
  }
  if (containers.status === "fulfilled") {
    change.inventory = containers.value;
    change.restarts = settleRestarts(state.restarts, containers.value.containers, at);
  }
  if (!change.failed) change.readAt = at;
  set(change);
}

/** Reads now, or waits for the reading that is under way. */
export function refresh(): Promise<void> {
  reading ??= readNow().finally(() => { reading = null; });
  return reading;
}

export const pastKey = (range: UsageRange, group?: string) => (group === undefined ? range : `${range}|${group}`);

function readPast(): void {
  const { period } = state;
  const range: UsageRange = period === "live" ? "day" : period;
  // The table needs every line, a page its own with every step; the day is also where the warning on top comes from.
  const wanted: Array<[UsageRange, string?]> = watched.group === undefined ? [[range], ...(range === "day" ? [] : [["day"] as [UsageRange]])] : [[range, watched.group]];
  if (watched.group !== undefined && period !== "live") wanted.push(["day", watched.group]);
  for (const [of, group] of wanted) {
    const key = pastKey(of, group);
    if (Date.now() - (readings.get(key) ?? 0) < LINES_MS) continue;
    readings.set(key, Date.now());
    fetchJson<UsageReport>(`/api/usage?range=${of}${group === undefined ? "" : `&app=${encodeURIComponent(group)}`}`)
      .then((report) => set({ past: { ...state.past, [key]: report } }), () => { readings.set(key, Date.now() - LINES_MS + CALM_MS); });
  }
}

function turn(): void {
  clearTimeout(timer);
  if (!pages || document.hidden) return;
  readPast();
  const busy = Object.values(state.restarts).some((restart) => restart.state === "running");
  void refresh().finally(() => {
    clearTimeout(timer);
    if (pages && !document.hidden) timer = setTimeout(turn, state.period === "live" || busy || state.failed ? LIVE_MS : CALM_MS);
  });
}

/** Keeps the numbers coming while a Usage page is open and visible. `group`: the app (or container) whose page it is. */
export function useUsage(group?: string): UsageState {
  useEffect(() => {
    clearTimeout(forget);
    pages += 1;
    watched = { group };
    turn();
    document.addEventListener("visibilitychange", turn);
    return () => {
      document.removeEventListener("visibilitychange", turn);
      pages -= 1;
      if (pages) return;
      clearTimeout(timer);
      // From one Usage page to another nothing is lost; who comes back later starts afresh.
      forget = setTimeout(() => { state = FRESH; readings.clear(); }, 2_000);
    };
  }, [group]);
  return useSyncExternalStore(subscribe, () => state, () => FRESH);
}

export function choosePeriod(period: Period): void {
  if (period === state.period) return;
  set({ period });
  turn();
}
export const chooseSort = (sort: Sort) => set({ sort });
export function fold(id: string): void {
  const open = new Set(state.open);
  if (!open.delete(id)) open.add(id);
  set({ open });
}
export const keepOrder = (order: Order) => { if (state.order !== order) state = { ...state, order }; };

/** Asks for one container's restart. An answer that never comes (Caddy or the Control Panel itself) is part of it. */
export async function restart(entry: ContainerEntry, busyText: string): Promise<void> {
  const key = `${entry.project}/${entry.name}`;
  const note = (restarted: RestartState) => set({ restarts: { ...state.restarts, [key]: restarted } });
  note({ state: "running", since: entry.since, at: Date.now() });
  try {
    const csrf = await fetch("/settings/api/auth/csrf").then((response) => response.json());
    const response = await fetch(`/api/containers/${encodeURIComponent(entry.project)}/${encodeURIComponent(entry.name)}/restart`,
      { method: "POST", headers: { "X-CSRF-Token": csrf.csrfToken } });
    const answer = await response.json().catch(() => null) as { success?: boolean; error?: string; code?: string } | null;
    // A gateway's own page: what stands between was restarted.
    if (!response.ok && answer?.error) note({ state: "failed", reason: answer.code === "operation_in_progress" ? busyText : answer.error, code: answer.code });
  } catch {
    // The connection went away with what was restarted.
  }
  await refresh().catch(() => undefined);
  turn();
}


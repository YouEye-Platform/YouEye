"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { HardDrive, Loader2 } from "lucide-react";
import type { SpineDiskHealth, SpineDiskLevel, SpineDiskReason } from "@/lib/spine/client";

type Disk = SpineDiskHealth["disks"][number];
type Load = { kind: "loading" } | { kind: "ready"; report: SpineDiskHealth } | { kind: "not-available" } | { kind: "not-read-yet" } | { kind: "failed" };

const KNOWN_REASONS = new Set([
  "pool_state", "pool_data_errors", "pool_io_errors", "scrub_errors", "scrub_repaired",
  "spare_low", "reliability_degraded", "read_only", "worn_out", "wear_high", "media_errors", "temperature", "backup_failed",
  "smart_failing", "attribute_failing", "pending_sectors", "offline_uncorrectable", "reallocated_sectors", "reported_uncorrectable",
]);

const DOT: Record<SpineDiskLevel, string> = { ok: "bg-green-500", warning: "bg-amber-500", error: "bg-red-500", critical: "bg-red-500" };

async function readDiskHealthCard(): Promise<Load> {
  try {
    const response = await fetch("/settings/api/appliance/disk", { cache: "no-store" });
    if (response.status === 404) return { kind: "not-available" };
    const body = await response.json().catch(() => null);
    if (response.status === 503 && body?.code === "not_read_yet") return { kind: "not-read-yet" };
    if (!response.ok || body?.schema !== "youeye.disk-health.v1" || body.error) return { kind: "failed" };
    return { kind: "ready", report: body as SpineDiskHealth };
  } catch {
    return { kind: "failed" };
  }
}

/**
 * Settings → System → This machine: the disk the box keeps everything on. Its own health readings (NVMe or SATA),
 * the storage pool's state, and the monthly check and weekly trim Spine runs at night. Spine reads it at its start
 * and hourly; an older Spine has no such reading (404) and the card says so.
 */
export function DiskHealthCard() {
  const t = useTranslations("diskHealth");
  const format = useFormatter();
  const [state, setState] = useState<Load>({ kind: "loading" });

  useEffect(() => {
    let stopped = false;
    void readDiskHealthCard().then((next) => { if (!stopped) setState(next); });
    return () => { stopped = true; };
  }, []);

  const levelWord = (level: SpineDiskLevel) => t(level === "ok" ? "statusOk" : level === "warning" ? "statusWarning" : "statusFailing");
  const date = (iso?: string) => (iso ? format.dateTime(new Date(iso), { dateStyle: "medium", timeStyle: "short" }) : "");
  const bytes = (n?: number) => (n === undefined ? "" : n >= 1e12
    ? `${format.number(n / 1e12, { maximumFractionDigits: 1 })} TB`
    : `${format.number(n / 1e9, { maximumFractionDigits: 0 })} GB`);
  const reasonLine = (reason: SpineDiskReason) => (KNOWN_REASONS.has(reason.code)
    ? t(`reasons.${reason.code}`, { value: reason.value ?? 0, state: reason.state ?? "" })
    : reason.text);

  const report = state.kind === "ready" ? state.report : null;
  const header = (
    <div className="mb-2 flex items-start justify-between gap-4 px-1">
      <div className="min-w-0">
        <h2 className="flex items-center gap-2 text-[15px] font-semibold"><HardDrive className="size-4 shrink-0" aria-hidden="true" />{t("title")}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t("description")}</p>
      </div>
      {state.kind === "loading" ? <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" aria-label={t("reading")} /> : report && (
        <span className="flex shrink-0 items-center gap-1.5 text-sm text-muted-foreground" role="status">
          <span className={`size-2 rounded-full ${DOT[report.level]}`} aria-hidden="true" />
          {levelWord(report.level)}
        </span>
      )}
    </div>
  );

  if (!report) {
    const text = state.kind === "not-available" ? t("notAvailable") : state.kind === "not-read-yet" ? t("notReadYet")
      : state.kind === "failed" ? t("unavailable") : "";
    return (
      <section id="disk" className="scroll-mt-20">
        {header}
        {text && <p className="px-1 text-sm text-muted-foreground" role={state.kind === "failed" ? "alert" : undefined}>{text}</p>}
      </section>
    );
  }

  const pool = report.pool;
  const scrub = pool.scrub;
  const trim = pool.trim;
  const scrubResult = scrub.errors > 0 ? t("checkErrors", { errors: scrub.errors })
    : scrub.repaired_bytes > 0 ? t("checkRepaired") : t("checkClean");
  const scrubText = scrub.state === "finished" ? `${date(scrub.finished_at)} · ${scrubResult}`
    : scrub.state === "running" ? t("checkRunning", { percent: Math.floor((scrub.progress ?? 0) * 100) })
      : scrub.state === "paused" ? t("checkPaused")
        : scrub.state === "cancelled" ? t("checkCancelled") : t("checkNever");
  const trimText = trim.state === "complete" ? date(trim.completed_at)
    : trim.state === "running" ? t("trimRunning")
      : trim.state === "unsupported" ? t("trimUnsupported")
        : trim.state === "paused" || trim.state === "cancelled" ? t("trimStopped") : t("trimNever");
  const worst = report.level;

  return (
    <section id="disk" className="scroll-mt-20">
      {header}
      <div className="space-y-3">
        {report.disks.map((disk) => <DiskRows key={disk.name} disk={disk} levelWord={levelWord} bytes={bytes} reasonLine={reasonLine} />)}
        <ul className="settings-group">
          <Row label={t("pool")} value={
            <span className="flex items-center justify-end gap-1.5">
              <span className={`size-2 rounded-full ${DOT[pool.level]}`} aria-hidden="true" />
              {pool.state === "ONLINE" ? levelWord(pool.level) : t("poolState", { state: pool.state })}
            </span>
          } />
          <Row label={t("lastCheck")} value={scrubText} />
          <Row label={t("lastTrim")} value={trimText} />
        </ul>
        {pool.reasons.length > 0 && (
          <ul className="space-y-1 px-1 text-sm text-amber-700 dark:text-amber-400">
            {pool.reasons.map((reason) => <li key={reason.code}>{reasonLine(reason)}</li>)}
          </ul>
        )}
      </div>
      <div className="mt-2 space-y-1.5 px-1 text-xs text-muted-foreground">
        {worst !== "ok" && (
          <p className="text-sm font-medium text-foreground">
            {t(worst === "warning" ? "adviceWarning" : "adviceFailing")}{" "}
            <Link href="/settings/backup" className="text-primary underline-offset-4 hover:underline">{t("backUpNow")}</Link>
          </p>
        )}
        <p>{t("schedule")}</p>
      </div>
    </section>
  );
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <li className="flex min-h-12 items-center justify-between gap-4 px-4 py-2.5 text-[15px]">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 break-words text-right font-medium tabular-nums">{value}</span>
    </li>
  );
}

function DiskRows({ disk, levelWord, bytes, reasonLine }: {
  disk: Disk;
  levelWord: (level: SpineDiskLevel) => string;
  bytes: (n?: number) => string;
  reasonLine: (reason: SpineDiskReason) => string;
}) {
  const t = useTranslations("diskHealth");
  const format = useFormatter();
  const unreadable = disk.kind === "nvme" ? disk.media_errors
    : disk.pending_sectors !== undefined || disk.offline_uncorrectable !== undefined
      ? Math.max(disk.pending_sectors ?? 0, disk.offline_uncorrectable ?? 0) : undefined;
  const rows: Array<{ label: string; value: React.ReactNode }> = [
    { label: t("model"), value: disk.model?.trim() || disk.name },
    ...(disk.size_bytes ? [{ label: t("size"), value: bytes(disk.size_bytes) }] : []),
    {
      label: t("health"),
      value: disk.readable ? (
        <span className="flex items-center justify-end gap-1.5">
          <span className={`size-2 rounded-full ${DOT[disk.level]}`} aria-hidden="true" />{levelWord(disk.level)}
        </span>
      ) : t("notReadable"),
    },
    ...(disk.percent_used !== undefined ? [{ label: t("wear"), value: t("wearValue", { percent: disk.percent_used }) }] : []),
    ...(disk.temperature_c !== undefined ? [{ label: t("temperature"), value: t("temperatureValue", { celsius: disk.temperature_c }) }] : []),
    ...(disk.power_on_hours !== undefined ? [{ label: t("poweredOn"), value: t("poweredOnValue", { hours: disk.power_on_hours, formatted: format.number(disk.power_on_hours) }) }] : []),
    ...(unreadable !== undefined ? [{ label: t("unreadableBlocks"), value: format.number(unreadable) }] : []),
  ];
  return (
    <div>
      <ul className="settings-group">
        {rows.map((row) => <Row key={row.label} label={row.label} value={row.value} />)}
      </ul>
      {disk.readable && disk.reasons.length > 0 && (
        <ul className="mt-1.5 space-y-1 px-1 text-sm text-amber-700 dark:text-amber-400">
          {disk.reasons.map((reason) => <li key={reason.code}>{reasonLine(reason)}</li>)}
        </ul>
      )}
      {!disk.readable && (
        <p className="mt-1.5 px-1 text-xs text-muted-foreground">{t(disk.not_readable === "read-failed" ? "notReadableFailedHint" : "notReadableHint")}</p>
      )}
    </div>
  );
}

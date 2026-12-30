"use client";

import { Archive, Box, Server, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { AppIcon } from "@youeye/branding/app-icon";
import { groupClass } from "@/components/settings-shell/app-section";
import { amount, PERIODS, type Measure, type Period, type Translate } from "./format";
import type { Cell, GroupView } from "./model";

export const linkClass = "text-left font-medium text-primary hover:underline focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

export function useUsageText() {
  const t = useTranslations("usage");
  const locale = useLocale();
  const text = t as unknown as Translate;
  return { t, text, locale, say: (measure: Measure, value: number | null) => (value === null ? "—" : amount(measure, value, locale, text)) };
}

/** An app's own icon; YouEye, a kept copy and a container of somebody else have a plain sign. */
export function GroupIcon({ view, size = 32 }: { view: GroupView; size?: number }) {
  if (view.kind === "app") return <AppIcon id={view.id} icon={view.app?.icon} iconDark={view.app?.iconDark} category={view.app?.category} size={size} />;
  const Sign = view.kind === "youeye" ? Server : view.kind === "kept" ? Archive : Box;
  return <span className="grid shrink-0 place-items-center text-muted-foreground" style={{ width: size, height: size }} aria-hidden="true"><Sign style={{ width: size * 0.56, height: size * 0.56 }} strokeWidth={1.75} /></span>;
}

/** A word on what isn't as usual, with its sign. */
export function Sign({ children }: { children: ReactNode }) {
  return (
    <span className="flex min-w-0 items-start gap-1.5 text-[13px] font-normal text-muted-foreground">
      <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
    </span>
  );
}

export function CellText({ cell, measure }: { cell: Cell; measure: Measure }) {
  const { t, say } = useUsageText();
  if (cell.kind === "empty") return null;
  if (cell.kind === "in-apps") return <span className="text-muted-foreground">{t("table.inApps")}</span>;
  if (cell.kind === "value") return measure === "gpu" && cell.value === 0 ? <span className="text-muted-foreground">{say(measure, 0)}</span> : say(measure, cell.value);
  const why = t(cell.why === "untold" ? "table.untold" : "table.unmeasured");
  return <span className="text-muted-foreground" title={why}><span aria-hidden="true">—</span><span className="sr-only">{why}</span></span>;
}

/** One choice of time for everything under it. */
export function PeriodBar({ period, choose, children }: { period: Period; choose: (period: Period) => void; children?: ReactNode }) {
  const { t } = useUsageText();
  return (
    <div className="mb-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <div role="group" aria-label={t("period.label")} className="inline-flex max-w-full rounded-[10px] bg-muted p-[3px]">
        {PERIODS.map((option) => (
          <button key={option} type="button" aria-pressed={period === option} onClick={() => choose(option)}
            className={`min-h-[34px] rounded-lg px-3.5 text-[13.5px] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring pointer-coarse:min-h-11 ${
              period === option ? "bg-card font-medium text-foreground ring-1 ring-border" : "text-muted-foreground hover:text-foreground"}`}>
            {t(`period.${option}`)}
          </button>
        ))}
      </div>
      <p className="text-[13px] text-muted-foreground" aria-live="off">{children}</p>
    </div>
  );
}

export function Notice({ children, note }: { children: ReactNode; note?: ReactNode }) {
  return (
    <div role="status" className="mb-5 flex items-start gap-3 rounded-[.875rem] border bg-card px-4 py-3.5 text-sm">
      <TriangleAlert className="mt-0.5 size-[18px] shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
      <div className="min-w-0 [overflow-wrap:anywhere]">{children}{note && <p className="mt-0.5 text-[13px] text-muted-foreground">{note}</p>}</div>
    </div>
  );
}

export function Section({ title, lead, children }: { title: string; lead?: string; children: ReactNode }) {
  return (
    <section className="min-w-0">
      <h2 className="text-base font-semibold">{title}</h2>
      {lead && <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">{lead}</p>}
      <div className="mt-3">{children}</div>
    </section>
  );
}

export interface Row { key: string; name: ReactNode; hint?: ReactNode; value?: ReactNode }
export function Rows({ rows }: { rows: Row[] }) {
  return (
    <div className={groupClass}>
      {rows.map((row) => (
        <div key={row.key} className="flex min-w-0 items-center justify-between gap-3 px-4 py-3">
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium [overflow-wrap:anywhere]">{row.name}</p>
            {row.hint && <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">{row.hint}</p>}
          </div>
          {row.value !== undefined && <p className="shrink-0 text-right text-sm font-medium tabular-nums">{row.value}</p>}
        </div>
      ))}
    </div>
  );
}

/** `row`: the name of a table's row, as tall as a finger needs. */
export function NameLink({ href, row, children }: { href: string; row?: boolean; children: ReactNode }) {
  return <Link href={href} className={row ? `${linkClass} inline-flex items-center pointer-coarse:min-h-11` : linkClass}>{children}</Link>;
}

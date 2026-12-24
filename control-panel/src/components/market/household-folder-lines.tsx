"use client";

import { useLocale, useTranslations } from "next-intl";
import { TriangleAlert } from "lucide-react";
import type { FolderProblem } from "@/lib/market/household-dictionary";
import { folderLines, nameIn, namesIn, type FolderLine, type HouseholdFolderView } from "@/lib/market/household-lines";

/** Why an app's household folders can't be given on this box, in the reader's language. */
export function useFolderRefusals() {
  const t = useTranslations("householdFolders.problems");
  const locale = useLocale();
  return (refusals: FolderProblem[]) => refusals.map((problem) => {
    switch (problem.code) {
      case "unknown-folder": return t("unknownFolder", { kind: problem.kind });
      case "private-whole": return t("privateWhole", { space: nameIn(problem.space, locale) });
      case "whole-not-granted": return t("wholeNotGranted", { space: nameIn(problem.space, locale) });
      case "path-in-whole": return t("pathInWhole", { kind: problem.kind, space: nameIn(problem.space, locale), path: problem.path });
      case "path-missing": return t("pathMissing", { kind: problem.kind, space: nameIn(problem.space, locale) });
      case "place-taken": return t("placeTaken", { folder: nameIn(problem.folder, locale), at: problem.at,
        other: nameIn(problem.other, locale), otherAt: problem.otherAt });
    }
  }).join(" ");
}

/**
 * What an app sees of the household folders, in the reader's language: "Jellyfin will see Movies and TV shows (can't
 * change them)", "Radarr can change Movies", "qBittorrent can change everything in Media", and the warning "Immich
 * can see Photos and can reach the internet". The install dialog, setup's app picker, the app's page and an update that asks
 * for more use it (docs/market.md "Household folders").
 */
export function HouseholdFolderLines({ app, view, internet, tense, className }: {
  app: string;
  view: HouseholdFolderView;
  internet: boolean;
  /** Before the install (or the update) the app "will see"; on its page it "sees". */
  tense: "install" | "installed";
  className?: string;
}) {
  const t = useTranslations("householdFolders");
  const locale = useLocale();
  const lines = folderLines(view, { internet });
  if (!lines.length) return null;
  const text = (line: FolderLine) => {
    const values = { app, folders: namesIn(line.names, locale), count: line.names.length };
    switch (line.kind) {
      case "sees": return t(tense === "install" ? "installSees" : "sees", values);
      case "changes": return t("changes", values);
      case "whole": return t("whole", values);
      case "internet": return t("internet", values);
    }
  };
  return (
    <ul className={className ?? "space-y-1 text-[13px] text-muted-foreground"}>
      {lines.map((line) => line.kind === "internet" ? (
        <li key={line.kind} className="flex items-start gap-1.5 text-amber-700 dark:text-amber-400">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 [overflow-wrap:anywhere]">{text(line)}</span>
        </li>
      ) : (
        <li key={line.kind} className="[overflow-wrap:anywhere]">{text(line)}</li>
      ))}
    </ul>
  );
}

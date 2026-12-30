"use client";

import { RotateCcw } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import type { ContainerApp, ContainerEntry } from "@/lib/containers/inventory";
import type { Translate } from "./format";
import type { GroupView } from "./model";
import { useUsageText } from "./parts";
import type { RestartState } from "./store";

/** Who notices, said before it happens. `sharing`: the apps whose data is in the shared database. */
export function restartWarning(entry: ContainerEntry, view: Pick<GroupView, "name">, sharing: string[], locale: string, t: Translate): string {
  if (entry.youeye === "database") {
    const names = ["YouEye", ...sharing];
    return t("restart.database", { names: new Intl.ListFormat(locale, { type: "conjunction" }).format(names), count: names.length });
  }
  if (entry.youeye) return t(`restart.${entry.youeye}`);
  return t(entry.role === "main" ? "restart.main" : "restart.other", { app: view.name });
}

/** The apps a restart of the shared database stops: those that keep their data there and are on. */
export const sharingApps = (apps: Iterable<ContainerApp>) => [...apps].filter((app) => app.database && app.enabled).map((app) => app.name).sort((a, b) => a.localeCompare(b));

export function RestartButton({ entry, title, warning, state, restart }: {
  entry: ContainerEntry; title: string; warning: string; state: RestartState | undefined; restart: (entry: ContainerEntry, busyText: string) => void;
}) {
  const { t } = useUsageText();
  const [asking, setAsking] = useState(false);
  return (
    <>
      <Button variant="outline" size="sm" className="pointer-coarse:min-h-11" disabled={state?.state === "running"} onClick={() => setAsking(true)}>
        <RotateCcw className="size-4" aria-hidden="true" />{t("restart.button")}
      </Button>
      <ConfirmDialog open={asking} title={t("restart.title", { name: title })} description={warning} confirmLabel={t("restart.button")}
        onCancel={() => setAsking(false)} onConfirm={() => { setAsking(false); restart(entry, t("restart.busy")); }} />
    </>
  );
}

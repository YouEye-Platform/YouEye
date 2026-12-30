"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { gpuLabel, useHostGpu } from "@/components/market/app-gpu";
import { YOUEYE_GROUP, usageAddress, usageHref } from "@/lib/usage/address";
import { setUsageNames } from "./back-name";
import { useWidth } from "./lines";
import { useUsageText } from "./parts";
import { chooseSort, choosePeriod, fold, keepOrder, refresh, restart, useUsage } from "./store";
import { NotThere, UsageDetail } from "./usage-detail";
import { UsageStart, type UsageActions } from "./usage-start";

const actions: UsageActions = { choosePeriod, chooseSort, fold, keepOrder, refresh: () => { void refresh(); } };

/** Settings → System → Usage, and every page below it. `path`: what stands behind its address. */
export function UsageClient({ path, siteName }: { path: string[]; siteName: string }) {
  const { t } = useUsageText();
  const router = useRouter();
  const at = usageAddress(path);
  const state = useUsage(at ? at.group : undefined);
  const [frame, width] = useWidth<HTMLDivElement>(720);
  const gpu = useHostGpu(at === null && state.live?.box.gpu !== undefined);
  const { inventory } = state;

  useEffect(() => {
    if (inventory) setUsageNames(new Map([[YOUEYE_GROUP, t("part.itself")], ...inventory.apps.map((app) => [app.id, app.name] as const)]));
  }, [inventory, t]);

  // An app with one container carries that container's page itself: one page, one address.
  const only = at?.container !== undefined && at.group !== YOUEYE_GROUP
    && inventory?.containers.filter((entry) => entry.kind === "app" && entry.appId === at.group).map((entry) => entry.name).join("/") === at.container;
  const own = only ? usageHref(at.group) : null;
  useEffect(() => { if (own) router.replace(own); }, [own, router]);

  return (
    <div ref={frame} className="min-w-0">
      {at === undefined ? <NotThere />
        : at === null ? <UsageStart state={state} actions={actions} width={width} siteName={siteName} gpuName={gpu.gpu ? gpuLabel(gpu.gpu) : undefined} />
          : <UsageDetail key={path.join("/")} state={state} actions={actions} restart={(entry, busyText) => { void restart(entry, busyText); }} group={at.group} container={own ? undefined : at.container} />}
    </div>
  );
}

"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import type { SpineNetworkChange } from "@/lib/spine/client";
import { changeInProgress, keepSecondsLeft, minutesSeconds, NETWORK_CHANGE_POLL_MS } from "@/lib/host-network/change";

const API = "/settings/api/appliance/network";
/** Without a change under way, Settings looks again this rarely (and on every page change). */
const IDLE_POLL_MS = 60_000;
export const MACHINE_PAGE = "/settings/system/machine";

/** The route's answer, or null when it can't be read (the Control Panel restarts while the box's services move). */
async function readNetwork(): Promise<Record<string, unknown> | null> {
  try {
    const response = await fetch(API, { cache: "no-store" });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

/** The line itself: shown only while a change waits for Keep. */
export function NetworkKeepNotice({ change, boxNow }: { change: SpineNetworkChange | undefined; boxNow: number }) {
  const t = useTranslations("hostNetwork");
  if (change?.phase !== "waiting_keep") return null;
  const seconds = keepSecondsLeft(change, boxNow);
  return (
    <Link href={`${MACHINE_PAGE}#network`}
      className="mb-4 flex min-h-11 items-center gap-2.5 rounded-xl border px-4 py-2.5 text-sm font-medium hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
      <span className="size-2 shrink-0 rounded-full bg-amber-500" aria-hidden="true" />
      <span className="min-w-0">
        {seconds === null ? t("keepLine") : t("keepLineTime", { time: minutesSeconds(seconds) })}
      </span>
    </Link>
  );
}

/**
 * Every Settings page (admins): while a network change waits, one line "Keep the new network setting (m:ss)" that
 * opens the Host network card. It looks every few seconds while a change is under way, else on each page change
 * and once a minute. A Spine without the change (no `saved_ipv4` in its answer) is not asked again until the next
 * page. Hidden on the card's own page, which shows Keep itself.
 */
export function NetworkKeepLine({ isAdmin, pathname }: { isAdmin: boolean; pathname: string }) {
  const [change, setChange] = useState<SpineNetworkChange | undefined>(undefined);
  const offset = useRef(0);
  const [boxNow, setBoxNow] = useState(0);
  // This Spine can change the box's address (its answer has the saved setting): only then does Settings keep looking.
  const [supported, setSupported] = useState(false);

  const apply = useCallback((body: Record<string, unknown>) => {
    setSupported(Boolean(body.saved_ipv4));
    const now = Date.parse(typeof body.now === "string" ? body.now : "");
    offset.current = Number.isNaN(now) ? 0 : now - Date.now();
    setBoxNow(Date.now() + offset.current);
    setChange(body.change && typeof body.change === "object" ? body.change as SpineNetworkChange : undefined);
  }, []);
  const load = useCallback(() => readNetwork().then((body) => { if (body) apply(body); }), [apply]);

  useEffect(() => {
    if (!isAdmin) return;
    let stopped = false;
    void readNetwork().then((body) => { if (body && !stopped) apply(body); });
    return () => { stopped = true; };
  }, [isAdmin, pathname, apply]);

  const running = changeInProgress(change);
  useEffect(() => {
    if (!isAdmin || !supported) return;
    const timer = window.setInterval(() => void load(), running ? NETWORK_CHANGE_POLL_MS : IDLE_POLL_MS);
    return () => window.clearInterval(timer);
  }, [isAdmin, supported, running, load]);

  const waiting = change?.phase === "waiting_keep";
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(() => setBoxNow(Date.now() + offset.current), 1000);
    return () => window.clearInterval(timer);
  }, [waiting]);

  if (!isAdmin || pathname === MACHINE_PAGE) return null;
  return <NetworkKeepNotice change={change} boxNow={boxNow} />;
}

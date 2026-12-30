"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { ContainerDetails, ContainerDisk } from "@/lib/containers/details";
import type { ContainerEntry } from "@/lib/containers/inventory";
import type { ContainerLogAnswer } from "@/lib/containers/read-details";
import { folderName } from "@/lib/market/household-dictionary";
import { tabFromKey } from "@/lib/tab-keys";
import { limitSize, moment, size } from "./format";
import { still } from "./model";
import { linkClass, Rows, Section, useUsageText, type Row } from "./parts";

export const TABS = ["summary", "network", "log"] as const;
export type Tab = (typeof TABS)[number];
const at = (entry: ContainerEntry) => `/api/containers/${encodeURIComponent(entry.project)}/${encodeURIComponent(entry.name)}`;
const Mono = ({ children }: { children: ReactNode }) => <span className="font-mono text-[13px]">{children}</span>;

export function TabBar({ tab, choose, name }: { tab: Tab; choose: (tab: Tab) => void; name: string }) {
  const { t } = useUsageText();
  return (
    <div role="tablist" aria-label={t("page.tabs.label", { name })} className="mb-6 mt-5 flex min-w-0 gap-1 overflow-x-auto">
      {TABS.map((id, index) => (
        <button key={id} type="button" role="tab" id={`usage-tab-${id}`} aria-selected={tab === id} aria-controls="usage-tabpanel" tabIndex={tab === id ? 0 : -1}
          className={`flex min-h-11 shrink-0 items-center border-b-2 px-3 py-2.5 text-sm font-medium focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:px-4 ${
            tab === id ? "border-primary text-primary" : "border-transparent text-muted-foreground hover:border-muted-foreground/30 hover:text-foreground"}`}
          onClick={() => choose(id)}
          onKeyDown={(event) => {
            const next = tabFromKey(event, index, TABS.length);
            if (next === null) return;
            choose(TABS[next]);
            document.getElementById(`usage-tab-${TABS[next]}`)?.focus();
          }}>
          {t(`page.tabs.${id}`)}
        </button>
      ))}
    </div>
  );
}

export type Loaded = { state: "reading" } | { state: "failed" } | { state: "read"; details: ContainerDetails };

/** A container's network, disks and copies; read again when it starts, stops or is replaced, and until they were read. */
export function useDetails(entry: ContainerEntry | undefined): Loaded {
  const [loaded, setLoaded] = useState<{ key: string; value: Loaded }>({ key: "", value: { state: "reading" } });
  const url = entry && at(entry);
  const moved = `${url} ${entry?.state} ${entry?.since}`;
  const [again, setAgain] = useState(0);
  useEffect(() => {
    if (!url) return;
    let gone = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    fetch(url, { cache: "no-store", signal: AbortSignal.timeout(20_000) })
      .then(async (response) => { if (!response.ok) throw new Error(String(response.status)); return await response.json() as ContainerDetails; })
      .then((details) => { if (!gone) setLoaded({ key: url, value: { state: "read", details } }); },
        // What was read before stays while its container is away for a moment.
        () => {
          if (gone) return;
          retry = setTimeout(() => setAgain((tries) => tries + 1), 15_000);
          setLoaded((before) => (before.key === url && before.value.state === "read" ? before : { key: url, value: { state: "failed" } }));
        });
    return () => { gone = true; clearTimeout(retry); };
  }, [url, moved, again]);
  return loaded.key === url ? loaded.value : { state: "reading" };
}

/** `folderBytes`: how much lies in a household folder, on an app's own page. */
export function ContainerSummary({ loaded, folderBytes }: { loaded: Loaded; folderBytes?: (folder: string) => number | undefined }) {
  const { t, locale } = useUsageText();
  if (loaded.state !== "read") return loaded.state === "failed" ? <p className="text-sm text-muted-foreground">{t("network.unreadable")}</p> : null;
  const { container, disks, snapshots, limits } = loaded.details;
  if (container.kind === "kept") return null;
  const limited = [limits.memoryBytes !== undefined && t("disks.memory", { size: limitSize(limits.memoryBytes, locale) }), limits.cores !== undefined && t("disks.cores", { count: limits.cores })].filter(Boolean);
  return (
    <>
      {disks.length > 0 && <Section title={t("disks.title")}><Rows rows={disks.map((disk, index) => ({ key: `${index}`, ...diskRow(disk) }))} /></Section>}
      {snapshots.length > 0 && (
        <Section title={t("snapshots.title")} lead={t("snapshots.lead")}>
          <Rows rows={snapshots.map((copy) => ({ key: copy.name, name: copy.at ? moment(copy.at, locale) : copy.name, hint: t(copy.why === "before-update" ? "snapshots.beforeUpdate" : "snapshots.other") }))} />
        </Section>
      )}
      {limited.length > 0 && <Section title={t("disks.limits")}><p className="text-sm">{limited.join(" ")}</p></Section>}
    </>
  );

  function diskRow(disk: ContainerDisk): Omit<Row, "key"> {
    const path = { path: () => <Mono>{"path" in disk ? disk.path : "/"}</Mono> };
    const holds = (bytes: number | null) => (bytes === null ? "—" : size(bytes, locale));
    const sized = (bytes: number | undefined) => (bytes === undefined ? {} : { value: size(bytes, locale) });
    switch (disk.kind) {
      case "root": return { name: t("disks.root"), hint: t("disks.rootHint"), value: holds(disk.bytes) };
      case "volume": return { name: <Mono>{disk.name}</Mono>, hint: t.rich(disk.readOnly ? "disks.ownRead" : "disks.own", path), value: holds(disk.bytes) };
      case "folder": return { name: folderName(disk.names, locale, disk.folder), hint: t.rich("disks.folder", path), ...sized(folderBytes?.(disk.folder)) };
      case "homes": return { name: t("disks.homesName"), hint: t.rich("disks.homes", path) };
      case "time-machine": return { name: t("disks.timeMachineName"), hint: t.rich("disks.timeMachine", path) };
      default: return { name: t("disks.hostName"), hint: t.rich("disks.host", path) };
    }
  }
}

export function ContainerNetwork({ entry, loaded, app, off }: { entry: ContainerEntry; loaded: Loaded; app: string; off: boolean }) {
  const { t, locale } = useUsageText();
  if (loaded.state !== "read") return <p role="status" className="text-sm text-muted-foreground">{t(loaded.state === "failed" ? "network.unreadable" : "network.loading")}</p>;
  const { addresses, ports, reach, container } = loaded.details;
  const list = (items: string[]) => <Mono>{new Intl.ListFormat(locale, { type: "unit" }).format(items)}</Mono>;
  const of = (network: "box" | "home") => addresses.filter((address) => address.network === network).map((address) => address.address);
  const none = off ? t("network.noneOff") : still(entry) ? t("network.noneStopped") : t("network.none");
  const through = (() => {
    if (entry.kind === "kept") return entry.kept === "app-update" ? t("network.nobodyKept", { app }) : t("network.nobody");
    if (entry.kind === "unknown") return t("network.unknown");
    switch (reach.by) {
      case "address": return <span className="[overflow-wrap:anywhere]">{reach.addresses.map((address, index) => <span key={address}>{index > 0 && <br />}<Mono>{address}</Mono></span>)}</span>;
      case "every-page": return t("network.everyPage");
      case "names": return t("network.names");
      case "own-app": return t("network.ownApp", { app });
      case "youeye": return t("network.youeye");
      default: return t("network.nobody");
    }
  })();
  const image = container.image;
  return (
    <Rows rows={[
      { key: "address", name: t("network.address"), hint: of("box").length ? list(of("box")) : none },
      ...(of("home").length ? [{ key: "home", name: t("network.homeAddress"), hint: list(of("home")) }] : []),
      { key: "reach", name: t("network.reach"), hint: through },
      ...(ports.length ? [{ key: "ports", name: t("network.ports"), hint: list(ports.map((port) => `${port.port}/${port.protocol.toUpperCase()}`)) }] : []),
      ...(image ? [{ key: "image", name: t("network.image"), hint: <Mono>{image.version && !image.name.includes(image.version) ? t("network.version", { name: image.name, version: image.version }) : image.name}</Mono> }] : []),
    ]} />
  );
}

export function ContainerLog({ entry, name }: { entry: ContainerEntry; name: string }) {
  const { t } = useUsageText();
  const [answer, setAnswer] = useState<ContainerLogAnswer | "failed" | null>(null);
  const [reading, setReading] = useState(false);
  /** The last reading failed; what an earlier one brought stays. */
  const [failed, setFailed] = useState(false);
  const box = useRef<HTMLPreElement>(null);
  const url = `${at(entry)}/log`;
  const read = useCallback(async () => {
    setReading(true);
    try {
      const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(20_000) });
      if (!response.ok) throw new Error(String(response.status));
      const next = await response.json() as ContainerLogAnswer;
      if (next.reason === "unreadable") throw new Error(next.reason);
      setAnswer(next);
      setFailed(false);
    } catch {
      setAnswer((before) => (before && before !== "failed" && before.text ? before : "failed"));
      setFailed(true);
    } finally {
      setReading(false);
    }
  }, [url]);
  useEffect(() => { void read(); }, [read]);
  // The newest lines are at the end.
  useEffect(() => { if (box.current) box.current.scrollTop = box.current.scrollHeight; }, [answer]);

  const text = answer && answer !== "failed" ? answer.text : "";
  const said = answer === null ? t("network.loading") : answer === "failed" ? t("log.unreadable") : !answer.available ? t("log.notYet")
    : answer.reason === "no-log" ? t("log.none") : answer.reason === "stopped" ? t("log.stopped") : text ? null : t("log.empty");
  const download = () => {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
    link.download = `${entry.name}.log`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
  };
  const button = `${linkClass} min-h-9 text-sm disabled:opacity-60 pointer-coarse:min-h-11`;
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-4">
        <p className="text-[13px] text-muted-foreground">{t("log.lead")}</p>
        <span className="flex gap-5">
          <button type="button" className={button} disabled={reading} onClick={() => void read()}>{t("log.refresh")}</button>
          {text && <button type="button" className={button} onClick={download}>{t("log.download")}</button>}
        </span>
      </div>
      {!said && failed && <p role="status" className="mt-1 text-[13px] text-muted-foreground">{t("log.unreadable")}</p>}
      {said ? <p role="status" className="mt-3 text-sm text-muted-foreground">{said}</p>
        : <pre ref={box} tabIndex={0} aria-label={t("log.label", { name })} className="mt-2 max-h-[60vh] overflow-auto rounded-[.875rem] bg-muted px-4 py-3 font-mono text-[12.5px] leading-relaxed [overflow-wrap:normal] focus-visible:outline-2 focus-visible:outline-ring">{text}</pre>}
    </>
  );
}

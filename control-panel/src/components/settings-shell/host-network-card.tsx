"use client";

import { useTranslations as useInterfaceTranslations, useFormatter, useTranslations } from "next-intl";
import { useCallback, useEffect, useId, useReducer, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { Cable, Check, Loader2, Wifi, WifiOff, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  addressOnly, checkIpv4Draft, toSpineIpv4, type Ipv4Draft, type Ipv4Field, type Ipv4Problem,
} from "@/lib/host-network/ipv4-setting";
import { changeInProgress, keepSecondsLeft, minutesSeconds, NETWORK_CHANGE_POLL_MS } from "@/lib/host-network/change";
import { EMPTY_PICKER, networkKey, pickerText, signalStrength, wifiPicker } from "@/lib/host-network/wifi-list";
import { lookForWiFi } from "@/lib/host-network/wifi-look";
import type { SpineHostNetworkStatus, SpineNetworkChange, WiFiJoin, WiFiNetwork, WiFiScan } from "@/lib/spine/client";

/** What the Control Panel's route answers: Spine's status and the box's clock (`now`) for the Keep countdown. */
export type HostNetworkView = SpineHostNetworkStatus & { now?: string };

const API = "/settings/api/appliance/network";
/** The reasons Spine gives that have words of their own here; any other shows Spine's `detail`. */
const KNOWN_REASONS = new Set([
  "link_down", "address_unavailable", "route_unavailable", "dns_unavailable", "clock_unusable", "source_unavailable",
  "source_invalid", "invalid_source", "unavailable", "invalid_profile", "no_adapter", "move_failed", "check_failed",
  "save_failed", "launch_failed", "not_kept", "undo_requested", "interrupted",
]);
/** Spine's 409 codes with words of their own here; any other shows Spine's `error`. */
const REFUSED_CODES = new Set(["busy", "update_pending", "pending", "unchanged", "not_ready", "app_work"]);
const FIELD_LABEL = "text-[13px] font-medium text-muted-foreground";
const noSubscription = () => () => {};

/** Where the box's Settings page opens at another address. */
export function machinePageAt(address: string): string {
  return `https://${address}/settings/system/machine`;
}

async function csrfToken(): Promise<string> {
  const body = await fetch("/settings/api/auth/csrf").then((response) => response.json());
  return body.csrfToken as string;
}

async function send(path: string, method: "PUT" | "POST", body: Record<string, unknown>): Promise<Response> {
  return fetch(path, {
    method,
    headers: { "Content-Type": "application/json", "X-CSRF-Token": await csrfToken() },
    body: JSON.stringify(body),
  });
}

/** The form starts from the live values (the saved ones where the live ones are missing). */
export function draftFrom(status: SpineHostNetworkStatus | null): Ipv4Draft {
  const saved = status?.saved_ipv4;
  if (status?.kind === "wifi") {
    return { mode: saved?.mode ?? "dhcp", address: addressOnly(saved?.address), subnet: saved?.address?.split("/")[1] ?? "",
      gateway: saved?.gateway ?? "", dns: saved?.dns ?? "" };
  }
  const savedPrefix = saved?.address?.split("/")[1] ?? "";
  return {
    mode: status?.ipv4_mode === "static" ? "static" : "dhcp",
    address: addressOnly(status?.ipv4_address) || addressOnly(saved?.address),
    subnet: status?.ipv4_prefix !== undefined ? String(status.ipv4_prefix) : savedPrefix,
    gateway: status?.ipv4_gateway || saved?.gateway || "",
    dns: status?.ipv4_dns || saved?.dns || "",
  };
}

type FieldErrors = Partial<Record<Ipv4Field, string>>;

/** The form in the Change sheet: DHCP or a fixed address, two plain hints and what will happen when it is applied. */
export function NetworkChangeForm({ draft, onDraft, fieldErrors, formError, busy, currentAddress, onSubmit, onCancel }: {
  draft: Ipv4Draft;
  onDraft: (next: Ipv4Draft) => void;
  fieldErrors: FieldErrors;
  formError: string;
  busy: boolean;
  /** The box's address now, to say whether it moves. */
  currentAddress: string;
  onSubmit: (event: FormEvent) => void;
  onCancel: () => void;
}) {
  const t = useTranslations("hostNetwork");
  const id = useId();
  const shaped = toSpineIpv4(draft);
  const target = shaped.ok && shaped.ipv4.mode === "static" ? addressOnly(shaped.ipv4.address) : "";
  const consequence = draft.mode === "dhcp" ? t("consequenceDhcp")
    : !target ? t("consequenceFixedIncomplete")
      : target === currentAddress ? t("consequenceStays", { address: target })
        : t("consequenceMoves", { address: target, url: machinePageAt(target) });

  const field = (name: Exclude<Ipv4Field, "mode">, label: string, placeholder: string) => {
    const error = fieldErrors[name];
    return (
      <label className="block min-w-0 space-y-1.5">
        <span className={FIELD_LABEL}>{label}</span>
        <Input value={draft[name]} placeholder={placeholder} inputMode="decimal" autoComplete="off" spellCheck={false}
          disabled={busy} aria-invalid={error ? true : undefined} aria-describedby={error ? `${id}-${name}-error` : undefined}
          onChange={(event) => onDraft({ ...draft, [name]: event.target.value })} />
        {error && <span id={`${id}-${name}-error`} className="block text-[13px] text-destructive">{error}</span>}
      </label>
    );
  };

  return (
    <form onSubmit={onSubmit} className="space-y-4" noValidate>
      <div role="radiogroup" aria-label={t("modeLabel")} className="settings-segments">
        {(["dhcp", "static"] as const).map((mode) => (
          <button key={mode} type="button" role="radio" aria-checked={draft.mode === mode} disabled={busy}
            className="settings-segment" onClick={() => onDraft({ ...draft, mode })}>
            <span className="truncate">{mode === "dhcp" ? t("modeDhcp") : t("modeStatic")}</span>
          </button>
        ))}
      </div>
      {fieldErrors.mode && <p className="text-[13px] text-destructive">{fieldErrors.mode}</p>}
      {draft.mode === "static" && (
        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            {field("address", t("address"), "192.168.1.50")}
            {field("subnet", t("subnet"), "24")}
            {field("gateway", t("gateway"), "192.168.1.1")}
            {field("dns", t("dns"), "192.168.1.1")}
          </div>
          <p className="text-[13px] text-muted-foreground">{t("hintRange")}</p>
        </div>
      )}
      <p className="text-[13px] text-muted-foreground">{t("hintDns")}</p>
      <p className="rounded-lg bg-muted/60 px-3 py-2.5 text-sm [overflow-wrap:anywhere]" role="status">{consequence}</p>
      {formError && <p className="text-sm text-destructive" role="alert">{formError}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>{t("cancel")}</Button>
        <Button type="submit" disabled={busy}>{busy && <Loader2 className="size-4 animate-spin" />}{t("apply")}</Button>
      </div>
    </form>
  );
}

/** Words for why a change went back: the Control Panel's own, else Spine's, else a plain fallback. */
function useReason() {
  const t = useTranslations("hostNetwork");
  return (change: SpineNetworkChange) => change.error_code === "wifi_failed" ? t("wifiFailed") : (change.error_code && KNOWN_REASONS.has(change.error_code)
    ? t(`reasons.${change.error_code}`)
    : change.detail || t("reasons.unknown"));
}

/** A change under way, or how the last one ended: its phase, Keep and Undo with the time left, the new address. */
export function NetworkChangeProgress({ change, secondsLeft, busy, error, unreachable, here, onKeep, onUndo }: {
  change: SpineNetworkChange;
  secondsLeft: number | null;
  busy: "" | "keep" | "undo";
  error: string;
  /** The Control Panel did not answer the last look (it restarts while the box's services move, or the box moved). */
  unreachable: boolean;
  /** The host name this page was opened at ("" when not known). */
  here: string;
  onKeep: () => void;
  onUndo: () => void;
}) {
  const t = useTranslations("hostNetwork");
  const format = useFormatter();
  const reason = useReason();
  const running = changeInProgress(change);
  const target = change.new_address || addressOnly(change.requested.address);
  const elsewhere = Boolean(target) && target !== here;

  if (!running) {
    const when = Date.parse(change.updated_at);
    const date = Number.isNaN(when) ? "" : format.dateTime(new Date(when), { dateStyle: "medium", timeStyle: "short" });
    return (
      <p className={`text-sm ${change.phase === "kept" ? "text-muted-foreground" : "text-amber-700 dark:text-amber-400"}`} role="status">
        {change.phase === "kept"
          ? t("lastKept", { date })
          : t("lastWentBack", { date, reason: reason(change) })}
      </p>
    );
  }

  const phase = change.phase === "applying" ? t("phase.applying")
    : change.phase === "checking" ? t("phase.checking")
      : change.phase === "moving" ? t("phase.moving")
        : change.phase === "undoing" ? t("phase.undoing")
          : t("phase.waiting_keep");
  const label = change.phase === "waiting_keep" && secondsLeft !== null ? t("waitingTime", { time: minutesSeconds(secondsLeft) }) : phase;
  return (
    <div className="space-y-3 rounded-lg bg-muted/60 px-3 py-3">
      {/* Screen readers hear each phase once, not the countdown every second. */}
      <span className="sr-only" role="status">{phase}</span>
      <p className="flex items-center gap-2 text-sm font-medium">
        {change.phase === "waiting_keep"
          ? <span className="size-2 shrink-0 rounded-full bg-amber-500" aria-hidden="true" />
          : <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" aria-hidden="true" />}
        <span className="tabular-nums">{label}</span>
      </p>
      {change.phase === "waiting_keep" && (
        <>
          <p className="text-sm text-muted-foreground">{t("waitingHint")}</p>
          {change.wifi && !change.wifi_both_slots && <p className="text-sm font-medium">{t("fallback")}</p>}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={Boolean(busy)} onClick={onKeep}>{busy === "keep" && <Loader2 className="size-4 animate-spin" />}{t("keep")}</Button>
            <Button size="sm" variant="outline" disabled={Boolean(busy)} onClick={onUndo}>{busy === "undo" && <Loader2 className="size-4 animate-spin" />}{t("undo")}</Button>
          </div>
        </>
      )}
      {elsewhere && change.phase !== "undoing" && (
        <p className="text-sm [overflow-wrap:anywhere]">
          {t.rich("openAt", { link: (chunks) => <a className="settings-link" href={machinePageAt(target)}>{chunks}</a>, url: machinePageAt(target) })}
        </p>
      )}
      {!target && change.requested.mode === "dhcp" && <p className="text-sm text-muted-foreground">{t("consequenceDhcp")}</p>}
      {unreachable && <p className="text-[13px] text-muted-foreground">{t("unreachable")}</p>}
      {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
    </div>
  );
}

/** The Change sheet: a bottom sheet on a phone, a dialog on a larger screen. Escape and the backdrop close it. */
function ChangeSheet({ open, onClose, closeLabel, title, description, children }: {
  open: boolean;
  onClose: () => void;
  closeLabel: string;
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  const titleId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => { onCloseRef.current = onClose; }, [onClose]);
  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement as HTMLElement | null;
    panel.current?.focus({ preventScroll: true });
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onCloseRef.current(); };
    window.addEventListener("keydown", onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
      opener?.focus?.({ preventScroll: true });
    };
  }, [open]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-4">
      <button type="button" tabIndex={-1} aria-label={closeLabel} className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div ref={panel} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}
        className="relative z-10 flex max-h-[calc(100dvh-24px)] w-full flex-col rounded-t-2xl border bg-card shadow-lg outline-none sm:max-w-lg sm:rounded-2xl">
        <div className="flex shrink-0 items-start justify-between gap-3 px-5 pb-2 pt-4">
          <div className="min-w-0">
            <h3 id={titleId} className="text-[17px] font-semibold leading-tight">{title}</h3>
            <p className="mt-1 text-[13px] text-muted-foreground">{description}</p>
          </div>
          <Button type="button" variant="ghost" size="icon" className="-mr-2 shrink-0" onClick={onClose} aria-label={closeLabel}><X className="size-4" /></Button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pb-[calc(1.25rem+env(safe-area-inset-bottom))] pt-2">{children}</div>
      </div>
    </div>
  );
}

/**
 * Settings → System → This machine: the box's wired adapter. An admin can change its address (DHCP or a fixed one)
 * when Spine can (its answer has `saved_ipv4`, and its PUT is not a 404 or 405). Spine applies the change, checks it,
 * moves the box's services and waits five minutes for Keep, else it goes back by itself. The card follows the change
 * while the Control Panel restarts and links to the new address. `initial` skips the first read (tests).
 */
export function HostNetworkCard({ isAdmin = false, initial }: { isAdmin?: boolean; initial?: HostNetworkView }) {
  const translateInterface = useInterfaceTranslations("interface");
  const t = useTranslations("hostNetwork");
  const [status, setStatus] = useState<HostNetworkView | null>(initial ?? null);
  const [loading, setLoading] = useState(initial === undefined);
  const [error, setError] = useState("");
  const [unreachable, setUnreachable] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [wireless, setWireless] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [draft, setDraft] = useState<Ipv4Draft>(() => draftFrom(initial ?? null));
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [busy, setBusy] = useState<"" | "keep" | "undo">("");
  const [actionError, setActionError] = useState("");
  // The box's clock: the route's `now`, moved on by this browser's clock between looks.
  const offset = useRef(0);
  const [boxNow, setBoxNow] = useState(() => Date.parse(initial?.now ?? "") || 0);
  // The host name this page was opened at, to tell whether the box moved away from it ("" in the server render).
  const here = useSyncExternalStore(noSubscription, () => window.location.hostname, () => "");

  const phaseLabel = (phase?: SpineHostNetworkStatus["phase"]) => {
    switch (phase) {
      case "ready": return translateInterface("m22965568d22a");
      case "needs_attention": return translateInterface("mc1ebc7817870");
      default: return translateInterface("m0dfe1d63c9d8");
    }
  };

  // A change was under way at the last answer: a failed look is then the Control Panel restarting, not an error.
  const hadChange = useRef(changeInProgress(initial?.change));

  const load = useCallback(async () => {
    try {
      const response = await fetch(API, { cache: "no-store" });
      const body = await response.json().catch(() => null);
      if (response.ok && body?.schema) {
        const now = Date.parse(body.now ?? "");
        offset.current = Number.isNaN(now) ? 0 : now - Date.now();
        setBoxNow(Date.now() + offset.current);
        setStatus(body as HostNetworkView);
        hadChange.current = changeInProgress((body as HostNetworkView).change);
        setUnreachable(false);
        setError("");
      } else if (hadChange.current && (!response.ok && response.status >= 500)) {
        // The Control Panel restarts while the box's services move: keep what is known and look again.
        setUnreachable(true);
      } else {
        setError(body?.error || translateInterface("m0cdc63b6ff5f"));
      }
    } catch {
      if (hadChange.current) setUnreachable(true);
      else setError(translateInterface("m0cdc63b6ff5f"));
    } finally {
      setLoading(false);
    }
  }, [translateInterface]);

  useEffect(() => {
    if (initial === undefined) void load();
  }, [initial, load]);

  const running = changeInProgress(status?.change);
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => void load(), NETWORK_CHANGE_POLL_MS);
    return () => window.clearInterval(timer);
  }, [running, load]);

  const waiting = status?.change?.phase === "waiting_keep";
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(() => setBoxNow(Date.now() + offset.current), 1000);
    return () => window.clearInterval(timer);
  }, [waiting]);

  const canChange = isAdmin && Boolean(status?.saved_ipv4) && !unsupported && !running;

  function openSheet(wifi = false) {
    setWireless(wifi);
    setDraft(draftFrom(status));
    setFieldErrors({});
    setFormError("");
    setSheetOpen(true);
  }

  const problemText = (problem: Ipv4Problem) => t(`problems.${problem}`);

  async function apply(event: FormEvent, wifi?: WiFiJoin) {
    event.preventDefault();
    const checked = checkIpv4Draft(draft);
    if (!wifi && !checked.ok) {
      setFieldErrors({ [checked.field]: problemText(checked.problem) });
      setFormError("");
      return;
    }
    setSubmitting(true);
    setFieldErrors({});
    setFormError("");
    try {
      const ipv4 = draft.mode === "dhcp" ? { mode: "dhcp" } : { ...draft };
      const response = await send(API, "PUT", wifi ? { wifi } : { ipv4 });
      const body = await response.json().catch(() => ({}));
      if (response.status === 404 || response.status === 405) {
        // A Spine without the change: Change goes away.
        setUnsupported(true);
        setSheetOpen(false);
        return;
      }
      if (!response.ok) {
        const field = body?.field as Ipv4Field | undefined;
        const text = response.status === 409 && typeof body?.code === "string" && REFUSED_CODES.has(body.code)
          ? t(`refused.${body.code}`) : body?.error || t("applyFailed");
        if (response.status === 400 && field && ["mode", "address", "subnet", "gateway", "dns"].includes(field)) setFieldErrors({ [field]: text });
        else setFormError(text);
        // Another change waits or runs: the card shows it.
        if (response.status === 409) void load();
        return;
      }
      if (body?.change) {
        hadChange.current = true;
        setStatus((current) => (current ? { ...current, change: body.change } : current));
      }
      setSheetOpen(false);
      void load();
    } catch {
      setFormError(t("applyFailed"));
    } finally {
      setSubmitting(false);
    }
  }

  async function act(action: "keep" | "undo") {
    setBusy(action);
    setActionError("");
    try {
      const response = await send(`${API}/${action}`, "POST", {});
      const body = await response.json().catch(() => ({}));
      if (!response.ok && !(response.status === 409 && body?.code === "nothing_pending")) {
        setActionError(body?.error || t("actionFailed"));
        return;
      }
      if (body?.change) setStatus((current) => (current ? { ...current, change: body.change } : current));
      await load();
    } catch {
      setActionError(t("actionFailed"));
    } finally {
      setBusy("");
    }
  }

  const healthy = status?.phase === "ready";
  const rows = [
    { label: t("connection"), value: status?.kind === "wifi" ? "Wi-Fi" : t("ethernet") },
    ...(status?.kind === "wifi" && status.ssid ? [{ label: t("ssid"), value: status.ssid }] : []),
    { label: translateInterface("m0252b8490103"), value: status?.adapter || translateInterface("m87504d17e5c1") },
    { label: "IPv4", value: status?.ipv4_address || translateInterface("m13075c233611") },
    { label: translateInterface("mb332c3492d5e"), value: status?.ipv4_mode === "static" ? translateInterface("m7e1077448b4c") : translateInterface("mdf7c8f177d2e") },
    ...(status?.ipv4_gateway ? [{ label: t("gateway"), value: status.ipv4_gateway }] : []),
    ...(status?.ipv4_dns ? [{ label: t("dns"), value: status.ipv4_dns }] : []),
  ];
  return (
    <section id="network" className="scroll-mt-20">
      <div className="mb-2 flex items-start justify-between gap-4 px-1">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-[15px] font-semibold">{status?.kind === "wifi" ? <Wifi className="size-4" aria-hidden="true" /> : <Cable className="size-4 shrink-0" aria-hidden="true" />}{translateInterface("m21496cdb9d67")}</h2>
          {!status?.wifi_supported && status?.kind !== "wifi" && <p className="mt-1 text-sm text-muted-foreground">{translateInterface("me113781dfa0f")}</p>}
        </div>
        {loading ? <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" /> : (
          <span className="flex shrink-0 items-center gap-1.5 text-sm text-muted-foreground" role="status">
            <span className={`size-2 rounded-full ${healthy ? "bg-green-500" : "bg-amber-500"}`} aria-hidden="true" />
            {phaseLabel(status?.phase)}
          </span>
        )}
      </div>
      <ul className="settings-group">
        {rows.map((row) => (
          <li key={row.label} className="flex min-h-12 items-center justify-between gap-4 px-4 py-2.5 text-[15px]">
            <span className="shrink-0 text-muted-foreground">{row.label}</span>
            <span className="min-w-0 break-all text-right font-medium tabular-nums">{row.value}</span>
          </li>
        ))}
        {canChange && status?.wifi_supported && (
          <li className="flex min-h-12 items-center justify-between gap-4 px-4 py-2">
            <span className="text-sm text-muted-foreground">{t("personal")}</span>
            <Button type="button" variant="outline" size="sm" aria-haspopup="dialog" onClick={() => openSheet(true)}>{t("join")}</Button>
          </li>
        )}
        {canChange && (
          <li className="flex min-h-12 items-center justify-between gap-4 px-4 py-2">
            <span className="min-w-0 text-sm text-muted-foreground">{status?.kind === "wifi" ? t("ethernetHint") : t("changeHint")}</span>
            <Button type="button" variant="outline" size="sm" aria-haspopup="dialog" onClick={() => openSheet()}>{status?.kind === "wifi" ? t("ethernet") : t("change")}</Button>
          </li>
        )}
      </ul>
      {status?.change && (
        <div className="mt-3">
          <NetworkChangeProgress change={status.change} secondsLeft={keepSecondsLeft(status.change, boxNow)} busy={busy}
            error={actionError} unreachable={unreachable} here={here} onKeep={() => void act("keep")} onUndo={() => void act("undo")} />
        </div>
      )}
      <div className="mt-2 space-y-1.5 px-1 text-xs text-muted-foreground">
        {status?.detail && <p className={status.phase === "needs_attention" ? "text-destructive" : undefined}>{status.detail}</p>}
        {error && <p className="text-destructive" role="alert">{error}</p>}
        {!status?.wifi_supported && status?.kind !== "wifi" && <p className="flex items-start gap-2"><WifiOff className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />{canChange ? t("wiredOnly") : translateInterface("ma3f089766734")}</p>}
      </div>
      {isAdmin && (
        <ChangeSheet open={sheetOpen} onClose={() => { if (!submitting) setSheetOpen(false); }} closeLabel={t("close")}
          title={wireless ? t("join") : t("sheetTitle")} description={t("sheetDescription")}>
          {wireless ? <WiFiForm busy={submitting} error={formError} onApply={apply} onCancel={() => setSheetOpen(false)} /> :
          <NetworkChangeForm draft={draft} onDraft={(next) => { setDraft(next); setFieldErrors({}); setFormError(""); }}
            fieldErrors={fieldErrors} formError={formError} busy={submitting}
            currentAddress={addressOnly(status?.ipv4_address)} onSubmit={(event) => void apply(event)} onCancel={() => setSheetOpen(false)} />}
        </ChangeSheet>
      )}
    </section>
  );
}

const isTyping = (field: HTMLInputElement | null) => Boolean(field) && (document.activeElement === field || Boolean(field?.value));

async function scanWiFi(): Promise<WiFiScan> {
  try {
    const response = await send(`${API}/scan`, "POST", {});
    return response.ok ? await response.json() as WiFiScan : { state: "scan-failed" };
  } catch {
    return { state: "scan-failed" };
  }
}

/** The Join Wi-Fi sheet: the networks in range, refreshed by themselves while it is open, and the chosen one's password. */
export function WiFiForm({ busy, error, onApply, onCancel }: {
  busy: boolean;
  error: string;
  onApply: (event: FormEvent, credentials: WiFiJoin) => void;
  onCancel: () => void;
}) {
  const t = useTranslations("hostNetwork");
  const id = useId();
  const [picker, change] = useReducer(wifiPicker, EMPTY_PICKER);
  const name = useRef<HTMLInputElement>(null);
  const password = useRef<HTMLInputElement>(null);
  const { rows, chosen } = picker;
  const chosenKey = chosen === "hidden" ? "hidden" : chosen ? networkKey(chosen) : "";
  const text = pickerText(picker);

  // A change needs the radio for itself, so nothing is looked for while one is being started.
  useEffect(() => {
    if (busy) return;
    const look = lookForWiFi({
      scan: scanWiFi,
      held: () => document.hidden || isTyping(name.current) || isTyping(password.current),
      onScan: (scan) => change({ scan }),
      onLooking: (looking) => change({ looking }),
    });
    change({ looking: true });
    const { wake, stop } = look;
    document.addEventListener("pointerdown", wake);
    document.addEventListener("keydown", wake);
    return () => {
      stop();
      document.removeEventListener("pointerdown", wake);
      document.removeEventListener("keydown", wake);
    };
  }, [busy]);

  const row = (value: string, label: string, detail: string, next: WiFiNetwork | "hidden") => (
    <label key={value} className="settings-row settings-row-compact cursor-pointer has-[:focus-visible]:bg-muted/60">
      <input type="radio" name={`${id}-network`} value={value} checked={chosenKey === value} disabled={busy} className="sr-only"
        onChange={() => { if (password.current) password.current.value = ""; change({ choose: next }); }} />
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <span className={chosenKey === value ? "font-medium" : undefined}>{label}</span>
        {detail && <>{" "}<span className="ml-1 text-[13px] text-muted-foreground">{detail}</span></>}
      </span>
      {chosenKey === value && <Check className="size-4 shrink-0 text-primary" aria-hidden="true" />}
    </label>
  );

  return (
    <form className="space-y-4" onSubmit={(event) => {
      event.preventDefault();
      if (!password.current || !chosen || busy) return;
      const value = password.current.value;
      password.current.value = "";
      onApply(event, chosen === "hidden" ? { ssid: name.current?.value ?? "", security: "", password: value }
        : { ssid: chosen.ssid, security: chosen.security, password: value });
    }}>
      <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground empty:hidden">
        {text && <>{picker.looking && (text === "looking" || text === "noneYet") && <Loader2 className="size-4 shrink-0 animate-spin" aria-hidden="true" />}{t(`look.${text}`)}</>}
      </p>
      <div role="radiogroup" aria-label={t("networks")} className="settings-group relative max-h-[min(40dvh,17rem)] overflow-y-auto overscroll-contain">
        {rows.map((network) => row(networkKey(network), network.ssid,
          t("networkDetail", { security: network.security, signal: t(`signal.${signalStrength(network.signal)}`) }), { ssid: network.ssid, security: network.security, signal: network.signal }))}
        {row("hidden", t("hidden"), "", "hidden")}
      </div>
      {chosen === "hidden" && <label className="block space-y-1.5">
        <span className={FIELD_LABEL}>{t("ssid")}</span>
        <Input ref={name} required disabled={busy} autoComplete="off" autoCapitalize="none" spellCheck={false} />
      </label>}
      {chosen && <label className="block space-y-1.5">
        <span className={FIELD_LABEL}>{t("wifiPassword")}</span>
        <Input type="password" ref={password} required disabled={busy} autoComplete="new-password" minLength={8} maxLength={63} />
      </label>}
      <p className="text-sm text-muted-foreground">{t("consequenceDhcp")}</p>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>{t("cancel")}</Button>
        <Button type="submit" disabled={busy || !chosen}>{busy && <Loader2 className="size-4 animate-spin" />}{t("join")}</Button>
      </div>
    </form>
  );
}

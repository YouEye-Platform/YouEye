"use client";





import { useTranslations as useInterfaceTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import Link from "next/link";
import { AutomaticUpdatesLine } from "./updates-summary";
import { useReleaseNotes, WhatsNew, WhatsNewSinceUpdate } from "./release-notes";
import { displayRelease } from "@/lib/version";
import type { CoreUpdateAction, CoreUpdateCandidate, CoreUpdateRequest } from "@/lib/spine/client";
import type { CoreUpdateStatusWithPostgres } from "@/lib/infrastructure/postgres-cleanup";

type Pending = { action: CoreUpdateAction; request: CoreUpdateRequest };
const retainedAction = "youeye.core-update.pending";






/**
 * The major the offered update moves the system database from, or null: only when the move is due and a request
 * for this candidate has Spine's move step (it installs something; a promotion does not).
 */
export function postgresMoveOffer(status: CoreUpdateStatusWithPostgres, candidate: CoreUpdateCandidate | null): number | null {
  return status.postgres_move && candidate?.postgres_move && !candidate.behind ? status.postgres_move.from : null;
}

/** An update undone because the box had no network address after its restart: said in words, with what happens next
 * (automatic System updates try it again; without them the owner updates again). */
function NoAddressUndone({ minutes }: { minutes: number }) {
  const t = useInterfaceTranslations("settingsSystem");
  const [automatic, setAutomatic] = useState<boolean | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void fetch("/settings/api/settings/updates", { cache: "no-store", signal: controller.signal })
      .then(async (response) => { const body = await response.json(); if (response.ok && body?.settings) setAutomatic(!!body.settings.system); })
      .catch(() => {});
    return () => controller.abort();
  }, []);
  return <p className="text-sm text-muted-foreground" role="status">
    {t("update.noAddress", { minutes })}{automatic === null ? "" : " " + (automatic ? t("update.noAddressRetry") : t("update.noAddressByHand"))}
  </p>;
}

export function CoreSystemUpdate({ initial }: { initial: CoreUpdateStatusWithPostgres }) {
  const translateInterface = useInterfaceTranslations("interface");
  const t = useInterfaceTranslations("settingsSystem");
  const releaseNotes = useInterfaceTranslations("releaseNotes");
const phaseLabels: Record<string, string> = {
  prepared: translateInterface("me2562d8c9913"), applying: translateInterface("m9ec16b3ede4f"), "awaiting-restart": translateInterface("m6a6c90ba7ebe"),
  "needs-recovery": translateInterface("mc1ebc7817870"), recovering: translateInterface("mad2ddfb8e585"), cancelling: translateInterface("m63ce917c7015"), cancelled: translateInterface("m92e1f6f46f0d"),
  committed: translateInterface("mac2821082f9f"), "rolled-back": translateInterface("m1fb88a547a76"),
};

const stepLabels: Record<string, string> = {
  "verify-members": translateInterface("me1c766e34d0b"), "stage-host": translateInterface("mcd2a8c7bc9cc"),
  checkpoint: translateInterface("m11ce7e3352db"), "activate-host": translateInterface("m0cfbfb691a4c"), "host-health": translateInterface("m3c8240e64aff"),
  "apply-cp": translateInterface("m44fffeb50e16"), "apply-ui": translateInterface("m97bbf4f3d821"),
  "authenticated-health": translateInterface("m08532b63b8a0"), "commit-host": translateInterface("md0de48c5bf79"),
  "move-postgres": translateInterface("m661f83fb2504"), "recovery-postgres": translateInterface("m8a10e3134962"),
  "recovery-fence": translateInterface("m61fb44db5058"), "recovery-paired-restore": translateInterface("mf336e24d9f03"),
  "recovery-host": translateInterface("m523563cf5392"), "recovery-health": translateInterface("m2d7a68d53935"),
};

const recoveryMessages: Record<string, string> = {
  recovery_services_unavailable: translateInterface("m2a26c7e577b4"),
  recovery_power_unavailable: translateInterface("m5a553d70587a"),
  recovery_health_unavailable: translateInterface("m55d954e377fc"),
};

async function headers() {
  const response = await fetch("/settings/api/auth/csrf", { cache: "no-store" });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || typeof body.csrfToken !== "string") throw new Error(translateInterface("m40bc9725985b"));
  return { "Content-Type": "application/json", "X-CSRF-Token": body.csrfToken };
}


  const [status, setStatus] = useState(initial);
  const [candidate, setCandidate] = useState<CoreUpdateCandidate | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [connection, setConnection] = useState("");
  const [pending, setPending] = useState<Pending | null>(null);
  const [notice, setNotice] = useState("");
  // The box never downgrades: a channel behind the installed version offers nothing.
  const available = !!candidate && !candidate.behind && !candidate.reinstall_required && !!candidate.manifest_sha256
    && candidate.manifest_sha256 !== status.installed?.manifest_sha256;
  const postgresMoveFrom = postgresMoveOffer(status, candidate);
  // Release notes: the lines an available update brings, the installed line after an update, and the history.
  const notes = useReleaseNotes(true, available ? candidate.release.version : undefined, `${status.installed?.release.version ?? ""} ${status.transaction?.phase ?? ""}`);
  const refresh = useCallback(async () => {
    try {
      const response = await fetch("/settings/api/appliance/core-update/status", { cache: "no-store" });
      const value = await response.json();
      if (!response.ok || value.managed !== true) throw new Error(translateInterface("mbc9155ae5dc1"));
      setStatus(value); setConnection("");
    } catch { setConnection(translateInterface("me33c362b5356")); }
  }, [translateInterface]);
  useEffect(() => {
    try {
      const value = JSON.parse(sessionStorage.getItem(retainedAction) ?? "null") as Pending | null;
      if (value && ["stage", "activate", "resume", "recover", "cancel"].includes(value.action)
        && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value.request?.request_id ?? "")
        && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value.request?.command_id ?? "")
        && /^[a-f0-9]{64}$/.test(value.request?.manifest_sha256 ?? "")) setPending(value);
    } catch { /* Unreadable browser state grants no action. */ }
    const timer = setInterval(() => { void refresh(); }, 5000);
    return () => clearInterval(timer);
  }, [refresh]);
  async function check() {
    setBusy("check"); setError(""); setNotice("");
    try {
      const response = await fetch("/settings/api/appliance/core-update/check", { cache: "no-store" });
      const body = await response.json();
      if (!response.ok) { setError(body.code === "rate_limited" ? translateInterface("m4d6bfb83f08f") : translateInterface("m5f82ba024447")); return; }
      setCandidate(body);
    } catch (cause) { setError(translateInterface("m5f82ba024447")); }
    finally { setBusy(null); }
  }
  async function submit(action: CoreUpdateAction, retained?: Pending) {
    const transaction = status.transaction;
    const request: CoreUpdateRequest = retained?.request ?? {
      request_id: action === "stage" ? `update-${crypto.randomUUID()}` : transaction?.request_id ?? "",
      manifest_sha256: action === "stage" ? candidate?.manifest_sha256 ?? "" : transaction?.manifest_sha256 ?? "",
      command_id: crypto.randomUUID(),
    };
    if (!request.request_id || !request.manifest_sha256) return;
    const delivery = { action, request };
    setBusy(action); setError(""); setNotice(""); setPending(delivery);
    try {
      sessionStorage.setItem(retainedAction, JSON.stringify(delivery));
      const response = await fetch(`/settings/api/appliance/core-update/${action}`, { method: "POST", headers: await headers(), body: JSON.stringify(request) });
      const body = await response.json();
      if (!response.ok && body?.code === "network_change_pending") {
        // Refused before anything was recorded: no delivery to keep, and the reason in words.
        sessionStorage.removeItem(retainedAction); setPending(null); setError(t("update.networkChangePending")); return;
      }
      if (!response.ok) throw new Error(body.error ?? translateInterface("m095dc2213e36"));
      sessionStorage.removeItem(retainedAction); setPending(null);
      setNotice(body.control?.state === "unknown" ? translateInterface("m22506e6629e8") : translateInterface("m826e8c195fad"));
      await refresh();
    } catch (cause) { setError(translateInterface("m952e104d6521")); }
    finally { setBusy(null); }
  }
  const transaction = status.transaction;
  const unfinished = transaction && !transaction.complete;
  // A failed step is never run again: resuming only records the same failure. The way on is to cancel (when
  // nothing past preparation ran) or to restore the previous release, so the reason is shown and Resume is not.
  const failedStep = unfinished ? transaction.steps.find(step => step.state === "failed") : undefined;
  // Spine cancels a request while only its preparation steps ran. A requested activation hides Cancel because the
  // next step may start at any moment; after a failed step nothing starts, and Cancel is the only way on. Spine
  // publishes "cancelling" over a checkpoint only after proving that it had no effect (its preflight refused, or its
  // admission never ended in a launch), and its Cancel finishes that cancellation; anywhere else a failed checkpoint
  // needs recovery.
  // A checkpoint whose first admission ended before anything was launched (the lifecycle lock stayed busy for the
  // whole wait, "Waiting to retry") has changed nothing either: Spine cancels it on the same proof, so Cancel is
  // offered beside "Retry update", also when activation was requested.
  const admissionEnded = (step: NonNullable<typeof transaction>["steps"][number]) => step.name === "checkpoint" && step.state === "started"
    && step.action_state === "retryable" && step.stage === "admission" && step.effect_state === "not-started";
  const canCancel = unfinished && (!transaction.activation_requested || !!failedStep || transaction.steps.some(admissionEnded)) && transaction.steps.every(step => step.state === "pending"
    || ["verify-members", "stage-host"].includes(step.name)
    || admissionEnded(step)
    || (transaction.phase === "cancelling" && step.name === "checkpoint" && (step.state === "failed" || step.state === "started")));
  // A started step whose outcome is uncertain carries the error its action recorded, when there is one.
  const uncertainStep = unfinished && transaction.phase === "needs-recovery" ? transaction.steps.find(step => step.state === "started" && step.evidence) : undefined;
  // A finished request that did not install its release says so, with the step that stopped it and why.
  const stoppedUpdate = transaction?.complete && (transaction.phase === "cancelled" || transaction.phase === "rolled-back");
  const stoppedStep = stoppedUpdate ? transaction.stopped_step ?? transaction.steps.find(step => step.state === "failed") : undefined;
  const stoppedNotice = !stoppedUpdate ? undefined : transaction.phase === "rolled-back" ? translateInterface("m70549d859aef") : stoppedStep ? translateInterface("m33d5f29d8b07") : undefined;
  // Refused because an app's last start or stop has not finished: said in words, with what to do.
  const unsettledStep = (stoppedStep ?? failedStep)?.code === "app_unsettled" ? transaction?.steps.find(step => step.code === "app_unsettled" && step.app) : undefined;
  const unsettledApp = unsettledStep && <p className="text-sm text-muted-foreground" role="status">{t("update.appUnsettled", { app: unsettledStep.app_name ?? unsettledStep.app! })}</p>;
  const currentStep = transaction?.steps.find(step => step.state !== "succeeded");
  // Spine stops a restart-requiring update before its recovery point until the owner restarts (`awaiting-restart`):
  // nothing runs, so no step is in progress, and Resume would stop at the same place. Restart or Cancel are the ways on.
  const waitingForRestart = unfinished && transaction.phase === "awaiting-restart";
  const waitingForApps = currentStep?.stage === "admission" && currentStep.action_state === "running";
  const canRetryAdmission = currentStep?.action_state === "retryable" && currentStep.stage === "admission" && currentStep.effect_state === "not-started";
  const admissionBlocked = canRetryAdmission && currentStep?.code === "admission_rejected";
  const recovering = currentStep?.name.startsWith("recovery-");
  const recoveryMessage = recovering && currentStep?.code ? recoveryMessages[currentStep.code] : undefined;
  const state = transaction?.complete
    ? transaction.phase === "rolled-back" ? translateInterface("m84ef651255fb") : transaction.phase === "cancelled" ? translateInterface("m92e1f6f46f0d") : translateInterface("m2ca13025d60c")
    : transaction ? phaseLabels[transaction.phase] ?? translateInterface("m01ea9b2b1311") : translateInterface("m06f9580f5c7b");
  // With no update request there is nothing to report beside the version itself.
  const stateLine = waitingForApps ? translateInterface("m331f54039409") : canRetryAdmission ? translateInterface("me8d51f7276c8") : transaction ? state : "";
  return <section className="space-y-4 rounded-xl border bg-card p-4 sm:p-5">
    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0">
        <h2 className="text-[13px] font-medium text-muted-foreground">{t("update.installed")}</h2>
        <p className="mt-0.5 break-words text-xl font-semibold tracking-tight tabular-nums">
          {status.installed?.release.version ? `YouEye ${displayRelease(status.installed.release.version)}` : translateInterface("mc0a7f647c17d")}
        </p>
        {stateLine && <p className="mt-1 text-sm text-muted-foreground" role="status">{stateLine}{unfinished && currentStep && !waitingForRestart && !waitingForApps && !canRetryAdmission ? ` · ${stepLabels[currentStep.name] ?? translateInterface("m89f42c216c85")}` : ""}</p>}
        {!unfinished && <div className="mt-1"><WhatsNewSinceUpdate view={notes} /></div>}
      </div>
      <Button variant="outline" className="shrink-0 self-start" disabled={!!busy || !!unfinished} onClick={() => void check()}>
        {busy === "check" ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}{translateInterface("mf26f3275e735")}</Button>
    </div>
    {connection && <Alert><AlertDescription>{connection}</AlertDescription></Alert>}
    {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
    {notice && <p className="text-sm text-muted-foreground" role="status">{notice}</p>}
    {stoppedStep?.code === "no_host_address" && transaction?.phase === "rolled-back" ? <NoAddressUndone minutes={Number("minutes" in stoppedStep ? stoppedStep.minutes : undefined) || 5} /> : stoppedNotice && unsettledApp ? unsettledApp : stoppedNotice && <div className="space-y-1">
      <p className="text-sm text-muted-foreground">{stoppedNotice}</p>
      {stoppedStep && <p className="text-sm text-destructive">{translateInterface("mc505099f7d0c", {step: stepLabels[stoppedStep.name] ?? translateInterface("m89f42c216c85")})}</p>}
      {stoppedStep?.evidence && <p className="break-words text-sm text-muted-foreground">{translateInterface("mae08e67fc5e9", {reason: stoppedStep.evidence})}</p>}
    </div>}
    {pending && <div className="flex flex-wrap items-center gap-3">
      <p className="text-sm text-muted-foreground">{translateInterface("mde1fe9f85733")}</p>
      <Button variant="outline" disabled={!!busy} onClick={() => void submit(pending.action, pending)}>{translateInterface("m16003a1a9190")}</Button>
    </div>}
    {available && !unfinished && <div className="space-y-3">
      <p className="text-sm">{translateInterface("mdacfb2679d3b", {version: displayRelease(candidate.release.version)})} {candidate.restart_required ? translateInterface("mddd9af48f331") : translateInterface("m435af341384a")}</p>
      {postgresMoveFrom !== null && <p className="text-sm text-muted-foreground">{translateInterface("mda90c9827552", {from: postgresMoveFrom})}</p>}
      <WhatsNew lines={notes?.update} />
      <Button disabled={!!busy || !!pending} onClick={() => void submit("stage")}>{candidate.restart_required ? translateInterface("mb1025ed60c51", { value0: displayRelease(String(candidate.release.version)) }) : translateInterface("mfa4031f94844", { value0: displayRelease(String(candidate.release.version)) })}</Button>
    </div>}
    {candidate && !available && !unfinished && <p className="text-sm text-muted-foreground" role="status">{candidate.reinstall_required ? t("update.reinstall", { version: displayRelease(candidate.release.version) })
      : candidate.behind && candidate.message ? candidate.message : t("update.upToDate")}</p>}
    {unfinished && <div className="space-y-3">
      <p className="text-sm text-muted-foreground">{translateInterface("m9da15bdd0599", {version: displayRelease(transaction.target_version)})}</p>
      {waitingForApps && <p className="text-sm text-muted-foreground">{translateInterface("m7460797e6c6d")}</p>}
      {canRetryAdmission && <p className="text-sm text-muted-foreground">{admissionBlocked ? translateInterface("m2708962963e3") : translateInterface("mfa12e6c66819")}</p>}
      {transaction.error && <p className="text-sm text-destructive">{transaction.error}</p>}
      {uncertainStep?.evidence && <p className="break-words text-sm text-muted-foreground">{translateInterface("mae08e67fc5e9", {reason: uncertainStep.evidence})}</p>}
      {unsettledApp}
      {failedStep && !unsettledApp && <p className="text-sm text-destructive">{translateInterface("mc505099f7d0c", {step: stepLabels[failedStep.name] ?? translateInterface("m89f42c216c85")})}</p>}
      {failedStep?.evidence && !unsettledApp && <p className="break-words text-sm text-muted-foreground">{translateInterface("mae08e67fc5e9", {reason: failedStep.evidence})}</p>}
      {failedStep && canCancel && <p className="text-sm text-muted-foreground">{translateInterface("ma68984fb082f")}</p>}
      {recoveryMessage && <p className="text-sm text-muted-foreground">{recoveryMessage}</p>}
      <div className="flex flex-wrap gap-2">
        {transaction.phase === "awaiting-restart" && <Button disabled={!!busy || !!pending} onClick={() => void submit("activate")}>{translateInterface("m0bf8bea46557", {version: displayRelease(transaction.target_version)})}</Button>}
        {canCancel && <Button variant="outline" disabled={!!busy || !!pending} onClick={() => void submit("cancel")}>{translateInterface("me5013ddb039e")}</Button>}
        {transaction.phase !== "cancelling" && !waitingForRestart && !failedStep && <Button variant="outline" disabled={!!busy || !!pending || waitingForApps} onClick={() => void submit("resume")}>{canRetryAdmission ? recovering ? translateInterface("mf37b055f32a8") : translateInterface("md29ed82b9eeb") : translateInterface("m5aff816e24b2")}</Button>}
        {transaction.phase === "needs-recovery" && !canCancel && <Button variant="outline" disabled={!!busy || !!pending} onClick={() => void submit("recover")}>{translateInterface("mcbc4381b5be7")}</Button>}
      </div>
      {transaction.phase === "awaiting-restart" && <p className="text-sm text-muted-foreground">{translateInterface("m4d6705344b6d")}</p>}
      {transaction.phase === "needs-recovery" && !canCancel && <p className="text-sm text-muted-foreground">{translateInterface("m03c18bc65c6d")}</p>}
    </div>}
    {!unfinished && !!notes?.history.length && <Link href="/settings/system/release-notes" className="inline-flex min-h-10 items-center rounded-md text-sm font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">{releaseNotes("historyLink")}</Link>}
    <AutomaticUpdatesLine />
  </section>;
}

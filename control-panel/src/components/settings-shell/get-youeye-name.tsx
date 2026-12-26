"use client";

/**
 * Settings → Network → Domain: get a YouEye Name for a box set up with another address (a home address, say, when it
 * was set up with no internet). The same steps as setup's: the Names service's notice, a few free names to pick from,
 * the human check, then the Names job claims the name and gets its certificate in the background
 * (POST /api/tls/youeye-names/start). The box moves to the name only when the owner asks (`onMove`, POST
 * /api/tls/youeye-names/move), once the certificate is in.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Loader2, RefreshCw, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import SetupNamesVerification from "@/components/setup/SetupNamesVerification";
import { askBox } from "@/lib/setup/ask-box";
import { claimStartAnswer, followNamesClaim, settingsClaimStatus } from "@/lib/setup/names-claim";
import { acceptRegistrationProof, runNamesEnrollment } from "@/lib/youeye-names/popup";

interface NamePreview { name: string; fqdn: string; available: boolean }
interface Readiness {
  reachable: boolean;
  service?: { managedZone: string; capabilities?: string[] };
  readiness?: { installation: { canProceedNow: boolean } };
}
interface Disclosure { terms: { version: string; summary: string } }

async function csrfToken(): Promise<string> {
  const response = await askBox("/settings/api/auth/csrf");
  return (await response.json()).csrfToken;
}

export function GetYouEyeName({ onStarted }: { onStarted: () => void }) {
  const t = useTranslations("settingsServer.network.getName");
  const setupText = useTranslations("setup");
  const [readiness, setReadiness] = useState<Readiness | null>(null);
  const [disclosure, setDisclosure] = useState<Disclosure | null>(null);
  const [open, setOpen] = useState(false);
  const [options, setOptions] = useState<NamePreview[]>([]);
  const [chosen, setChosen] = useState(0);
  const [verifiedSetup, setVerifiedSetup] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [claiming, setClaiming] = useState(false);
  const [serverAway, setServerAway] = useState(false);
  const [error, setError] = useState("");
  const registered = useRef(false);
  const request = useRef<AbortController | null>(null);
  const claim = useRef<{ stop: () => void } | null>(null);
  useEffect(() => () => { request.current?.abort(); claim.current?.stop(); }, []);

  useEffect(() => {
    let active = true;
    fetch("/api/tls/youeye-names/readiness", { cache: "no-store" })
      .then(async (response) => { if (active) setReadiness(await response.json().catch(() => ({ reachable: false }))); })
      .catch(() => { if (active) setReadiness({ reachable: false }); });
    fetch("/api/tls/youeye-names/disclosure", { cache: "no-store" })
      .then(async (response) => { if (active && response.ok) setDisclosure(await response.json()); })
      .catch(() => undefined);
    return () => { active = false; };
  }, []);

  const previews = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true); setError("");
    try {
      if (!registered.current && !readiness?.service?.capabilities?.includes("verified-setup-v1")) {
        await runNamesEnrollment("install_register", { signal: controller.signal, accept: acceptRegistrationProof });
        registered.current = true;
      }
      const response = await fetch("/api/tls/youeye-names/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": await csrfToken() },
        body: JSON.stringify({ count: 3 }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || t("previewFailed"));
      const available = ((data.previews || []) as NamePreview[]).filter((preview) => preview.available);
      if (!available.length) throw new Error(t("previewFailed"));
      setVerifiedSetup(data.verificationMode === "verified_setup");
      setOptions(available); setChosen(0); setOpen(true);
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error && reason.name !== "TimeoutError" ? reason.message : t("previewFailed"));
    } finally {
      if (request.current === controller) { request.current = null; setBusy(false); }
    }
  }, [readiness, t]);

  async function start(proof: string, kind?: "verified_setup") {
    const option = options[chosen];
    if (!option || !disclosure) return;
    setClaiming(true); setServerAway(false); setError("");
    claim.current?.stop();
    // The same as setup's: the start's answer, or what the server says of the claim, whichever comes first.
    const follower = followNamesClaim({
      fqdn: option.fqdn,
      start: async (signal, attempt) => claimStartAnswer(await fetch("/api/tls/youeye-names/start", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": await csrfToken() },
        body: JSON.stringify({
          name: option.name, fqdn: option.fqdn, termsVersion: disclosure.terms.version, ctAccepted: accepted, attempt,
          ...(kind === "verified_setup" ? { verifiedSetupSession: proof } : { humanVerificationProof: proof }),
        }),
        signal,
      })),
      status: async (signal) => settingsClaimStatus(await fetch("/api/tls/youeye-names/status?claim=1", { cache: "no-store", signal })),
      onAway: setServerAway,
    });
    claim.current = follower;
    const outcome = await follower.done;
    claim.current = null;
    // Signed out meanwhile: the page asks for the sign-in and comes back here.
    if (outcome.kind === "signIn") { window.location.reload(); return; }
    setClaiming(false);
    // Another name that this server holds shows on the page just as well.
    if (outcome.kind === "held" || outcome.kind === "other") onStarted();
    else setError(outcome.kind === "failed" ? outcome.message : setupText("namesStartLost"));
  }

  const reachable = readiness?.reachable === true && readiness.readiness?.installation.canProceedNow !== false;
  const option = options[chosen];
  return (
    <section className="py-7 first:pt-0 last:pb-0" aria-labelledby="get-youeye-name">
      <h2 id="get-youeye-name" className="text-[15px] font-semibold">{t("title")}</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        {t("lead", { zone: readiness?.service?.managedZone || "youeye.me" })}
      </p>
      {readiness && !reachable && <p role="status" className="mt-3 text-sm text-amber-700 dark:text-amber-400">{t("unreachable")}</p>}

      {!checking && (
        <div className="mt-4 space-y-3">
          {open && options.length > 0 && (
            <div className="space-y-2" role="radiogroup" aria-label={t("choose")}>
              {options.map((preview, index) => (
                <label key={preview.fqdn} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border px-3 py-2">
                  <input type="radio" name="youeye-name" checked={chosen === index} onChange={() => setChosen(index)} />
                  <span className="min-w-0 truncate font-mono text-sm" title={preview.fqdn}>{preview.fqdn}</span>
                </label>
              ))}
            </div>
          )}
          {open && disclosure && (
            <label className="flex items-start gap-3 text-sm">
              <input type="checkbox" className="mt-1" checked={accepted} onChange={(event) => setAccepted(event.target.checked)} />
              <span>{t("notice")} <span className="text-muted-foreground">{disclosure.terms.summary}</span></span>
            </label>
          )}
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant={open ? "outline" : "default"} onClick={() => void previews()} disabled={!reachable || busy} className="gap-2">
              {busy ? <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" /> : open ? <RefreshCw className="h-4 w-4" /> : <ShieldCheck className="h-4 w-4" />}
              {open ? t("otherNames") : t("showNames")}
            </Button>
            {open && option && (
              <Button type="button" onClick={() => { setError(""); setChecking(true); }} disabled={!accepted || !disclosure} className="gap-2">
                <ShieldCheck className="h-4 w-4" /> {t("getThis", { fqdn: option.fqdn })}
              </Button>
            )}
          </div>
        </div>
      )}

      {checking && option && (
        <div className="mt-4">
          <SetupNamesVerification
            title={t("checkTitle", { fqdn: option.fqdn })}
            lead={t("checkLead")}
            verify={t("verify")}
            name={option.name}
            fqdn={option.fqdn}
            useVerifiedSetup={verifiedSetup}
            claiming={claiming}
            serverAway={serverAway}
            claimError={error}
            onVerified={(proof, kind) => { void start(proof, kind); }}
            onBack={() => { setChecking(false); setError(""); }}
          />
        </div>
      )}
      {error && !checking && <p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}
    </section>
  );
}

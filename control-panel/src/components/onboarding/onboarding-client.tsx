"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, ImagePlus, Loader2 } from "lucide-react";
import { Brand } from "@youeye/branding/brand";
import { validTimelineSecret } from "../../../../shared/timeline-secret";
import { useTranslations as useInterfaceTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ProfileIconPicker } from "@/components/settings-shell/profile-icon-picker";
import { useLatestRef } from "@/lib/use-latest-ref";
import { randomBrowserUUID } from "@/lib/browser-random";
import { FirstRunActions, FirstRunFrame, FirstRunLoading, PERSONAL_JOURNEY, type FirstRunStep } from "@/components/first-run/first-run";

type Step = "welcome" | "icon" | "timeline" | "review" | "done";
/** Where each step sits in the person's journey; "done" marks every step done. */
const JOURNEY_STEP: Record<Step, FirstRunStep | "complete"> = { welcome: "welcome", icon: "picture", timeline: "timeline", review: "confirm", done: "complete" };
type Snapshot = { completed: boolean; has_pin: boolean; timeline: { configured: boolean; enabled: boolean; revision: string | null } };
export function OnboardingClient({ username }: { username: string }) {
  const translateInterface = useInterfaceTranslations("interface");
  const interfaceTranslationRef = useLatestRef(translateInterface);

  const uploadRef = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const requestId = useRef<string | null>(null);
  const [backward, setBackward] = useState(false);
  const [step, setStep] = useState<Step>("welcome");
  const [branding, setBranding] = useState<{ site_name: string; site_name_style?: { mytitle?: unknown } } | null>(null);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [selectedIcon, setSelectedIcon] = useState<string | null>(null);
  const [choice, setChoice] = useState<boolean | null>(null);
  const [pin, setPin] = useState("");
  const [repeatPin, setRepeatPin] = useState("");
  const [showSecret, setShowSecret] = useState(false);
  const [busy, setBusy] = useState(false);
  const [navigationPending, setNavigationPending] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    setError("");
    try {
      const [brandRes, stateRes] = await Promise.all([fetch("/api/ui/branding", { cache: "no-store" }), fetch("/api/ui-settings/onboarding", { cache: "no-store" })]);
      if (!brandRes.ok || !stateRes.ok) throw new Error(interfaceTranslationRef.current("m0358371cfc56"));
      const state: Snapshot = await stateRes.json();
      // Home belongs to the dashboard's separate Next runtime.
      if (state.completed) { window.location.replace("/"); return; }
      if (!state.timeline || typeof state.has_pin !== "boolean") throw new Error(interfaceTranslationRef.current("m266904f3613d"));
      setBranding(await brandRes.json()); setSnapshot(state);
      if (state.timeline.configured) setChoice(state.timeline.enabled);
    } catch (cause) { setError(cause instanceof Error ? cause.message : interfaceTranslationRef.current("m6ac2382ef63e")); }
  }, [interfaceTranslationRef]);
  useEffect(() => { void load(); }, [load]);
  const snapshotReady = snapshot !== null;
  useEffect(() => { heading.current?.focus(); }, [step, snapshotReady]);
  useEffect(() => {
    // Repeated pointer presses on a disabled entering control can move native
    // focus to the body. Restore the heading without stealing an input's focus.
    if (!navigationPending && document.activeElement === document.body) heading.current?.focus();
  }, [navigationPending]);
  useEffect(() => {
    if (!navigationPending) return;
    // Keep the same short interaction guard with reduced motion: a repeated
    // click must not activate a different control appearing under the pointer.
    const timer = window.setTimeout(() => setNavigationPending(false), 420);
    return () => window.clearTimeout(timer);
  }, [navigationPending]);
  function go(next: Step) { if (!busy && !navigationPending) { const order: Step[] = ["welcome", "icon", "timeline", "review", "done"]; setNavigationPending(true); setBackward(order.indexOf(next) < order.indexOf(step)); setError(""); setStep(next); } }
  async function savePreset(presetId: string) {
    if (busy || navigationPending) return;
    setBusy(true); setError("");
    try {
      const res = await fetch("/api/user/avatar", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ presetId }) });
      if (!res.ok) throw new Error(translateInterface("mbb83bb94fd81"));
      setSelectedIcon(presetId);
    } catch (cause) { setError(cause instanceof Error ? cause.message : translateInterface("mbb83bb94fd81")); }
    finally { setBusy(false); }
  }
  async function uploadPhoto(file: File) {
    if (busy || navigationPending) return;
    setBusy(true); setError("");
    try {
      const body = new FormData(); body.append("file", file);
      const res = await fetch("/api/user/avatar", { method: "POST", body });
      if (!res.ok) throw new Error(translateInterface("mafc0b07d75e9"));
      setSelectedIcon(null);
    } catch (cause) { setError(cause instanceof Error ? cause.message : translateInterface("m33a052b33c3d")); }
    finally { setBusy(false); }
  }
  function review(enabled: boolean) {
    if (busy || navigationPending) return;
    if (enabled && !snapshot?.has_pin) {
      if (!validTimelineSecret(pin)) return setError(translateInterface("mbf545b6cf399"));
      if (pin !== repeatPin) return setError(translateInterface("m78412c57dad6"));
    }
    setChoice(enabled); requestId.current = null;
    go("review");
  }
  async function finish() {
    if (!snapshot || choice === null || busy || navigationPending) return;
    setBusy(true); setError("");
    try {
      requestId.current ||= randomBrowserUUID();
      if (choice && !snapshot.has_pin) {
        if (!validTimelineSecret(pin) || pin !== repeatPin) throw new Error(translateInterface("mb99458a52a21"));
        const res = await fetch("/api/ui-settings/pin/create", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pin }) });
        if (!res.ok) throw new Error(translateInterface("mbcbe2e72249b"));
        setSnapshot((current) => current ? { ...current, has_pin: true } : current);
      }
      const res = await fetch("/api/ui-settings/onboarding/complete", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: choice, expected_revision: snapshot.timeline.revision, request_id: requestId.current }),
      });
      if (!res.ok) throw new Error(translateInterface("m3cea4bf43d9e"));
      const saved = await res.json();
      if (saved.completed !== true || saved.enabled !== choice) throw new Error(translateInterface("m1725f4f6363a"));
      setPin(""); setRepeatPin(""); setStep("done");
    } catch (cause) {
      // Reconcile a lost response without replaying key creation or completion.
      try {
        const res = await fetch("/api/ui-settings/onboarding", { cache: "no-store" });
        if (res.ok) {
          const current: Snapshot = await res.json();
          if (current.completed) { setPin(""); setRepeatPin(""); setStep("done"); return; }
          if (current.timeline.revision !== snapshot.timeline.revision) { setChoice(null); requestId.current = null; setStep("timeline"); }
          setSnapshot(current);
        }
      } catch { /* Keep the last confirmed state; the owner can retry. */ }
      setError(cause instanceof Error ? cause.message : translateInterface("m0d8490767a49"));
    } finally { setBusy(false); }
  }
  const siteName = branding?.site_name || "YouEye";
  const busyOrMoving = busy || navigationPending;
  const errorNote = error ? <p role="alert" className="first-run-note" data-tone="danger">{error}</p> : null;
  const brand = branding ? <div className="mb-5 flex items-center gap-3"><Brand design={branding.site_name_style?.mytitle} view="icon" /><Brand design={branding.site_name_style?.mytitle} name={siteName} /></div> : null;
  const back = (to: Step, disabled: boolean) => <Button variant="ghost" className="first-run-back gap-2" onClick={() => go(to)} disabled={disabled}><ArrowLeft className="h-4 w-4" />{translateInterface("m76900f1bfd16")}</Button>;
  return <main className="onboarding-shell first-run-page">
    <FirstRunFrame journey={PERSONAL_JOURNEY} personal current={JOURNEY_STEP[step]}>
    <section key={step} data-step={step} className={`onboarding-step${backward ? " onboarding-back" : ""}`} aria-busy={busyOrMoving}
      onClickCapture={(event) => { if (navigationPending) { event.preventDefault(); event.stopPropagation(); } }}>
      {!snapshot || !branding ? <>
        {error ? errorNote : <FirstRunLoading label={translateInterface("m4ea4e289784f")} />}
        {error && <FirstRunActions><Button className="first-run-primary" onClick={() => void load()}>{translateInterface("m942087cc2d41")}</Button></FirstRunActions>}
      </> : <>
        {step === "welcome" && <div>
          <header className="first-run-header">{brand}<h1 ref={heading} tabIndex={-1} className="first-run-title">{translateInterface("md509809659b4", { username })}</h1><p className="first-run-lead">{translateInterface("m17d30d61d1fe")}</p></header>
          {errorNote}
          <FirstRunActions><Button className="first-run-primary gap-2" onClick={() => go("icon")} disabled={navigationPending}>{translateInterface("m31fbef162594")}<ArrowRight className="h-4 w-4" /></Button></FirstRunActions>
        </div>}
        {step === "icon" && <div>
          <header className="first-run-header"><h1 ref={heading} tabIndex={-1} className="first-run-title">{translateInterface("m0fa1be2c2372")}</h1><p className="first-run-lead">{translateInterface("m2b30dc5a7e6a")}</p></header>
          <div className="first-run-body">
            <ProfileIconPicker selectedId={selectedIcon} onChoose={(id) => void savePreset(id)} busy={busyOrMoving} />
            <input ref={uploadRef} type="file" accept="image/jpeg,image/png,image/webp,image/gif" className="hidden" onChange={(event) => { const file = event.target.files?.[0]; if (file) void uploadPhoto(file); event.target.value = ""; }} />
            <div><Button variant="outline" className="gap-2" onClick={() => uploadRef.current?.click()} disabled={busyOrMoving}><ImagePlus className="h-4 w-4" />{translateInterface("m32258ba63e80")}</Button></div>
            {errorNote}
          </div>
          <FirstRunActions>{back("welcome", busyOrMoving)}<Button className="first-run-primary gap-2" onClick={() => go("timeline")} disabled={busyOrMoving}>{translateInterface("m31fbef162594")}<ArrowRight className="h-4 w-4" /></Button></FirstRunActions>
        </div>}
        {step === "timeline" && <div>
          <header className="first-run-header"><h1 ref={heading} tabIndex={-1} className="first-run-title">{translateInterface("m71d08801313d")}</h1><p className="first-run-lead">{translateInterface("m759072fc5d13")}</p></header>
          <div className="first-run-body">
            {!snapshot.has_pin && <>
              <p id="onboarding-pin-rules" className="first-run-hint">{translateInterface("m2313b408ef23")} {translateInterface("mbf545b6cf399")}</p>
              <div className="first-run-field"><label htmlFor="onboarding-pin" className="text-sm font-medium">{translateInterface("m8a8145177dc7")}</label><Input id="onboarding-pin" type={showSecret ? "text" : "password"} autoComplete="new-password" autoCapitalize="none" autoCorrect="off" spellCheck={false} aria-describedby="onboarding-pin-rules" value={pin} onChange={(e) => setPin(e.target.value)} /></div>
              <div className="first-run-field"><label htmlFor="onboarding-pin-repeat" className="text-sm font-medium">{translateInterface("mdc82c94d38e3")}</label><Input id="onboarding-pin-repeat" type={showSecret ? "text" : "password"} autoComplete="new-password" autoCapitalize="none" autoCorrect="off" spellCheck={false} value={repeatPin} onChange={(e) => setRepeatPin(e.target.value)} /></div>
              <label className="first-run-check-row text-sm"><input type="checkbox" checked={showSecret} onChange={(e) => setShowSecret(e.target.checked)} />{translateInterface("m5c7aaa27795a")}</label>
            </>}
            {snapshot.has_pin && <p className="first-run-note">{translateInterface("mdb1931586dc6")}</p>}
            {errorNote}
          </div>
          <FirstRunActions>{back("icon", navigationPending)}<Button variant="outline" className="first-run-secondary" onClick={() => review(false)} disabled={navigationPending}>{translateInterface("m9b83b7e4c548")}</Button><Button className="first-run-primary gap-2" onClick={() => review(true)} disabled={navigationPending}>{translateInterface("m1ff57a29d7c9")}<ArrowRight className="h-4 w-4" /></Button></FirstRunActions>
        </div>}
        {step === "review" && <div>
          <header className="first-run-header">{brand}<h1 ref={heading} tabIndex={-1} className="first-run-title">{translateInterface("m297d779c3f82")}</h1></header>
          <div className="first-run-body">
            <div className="first-run-box p-4"><p className="font-medium">{translateInterface("m8f3ae4df112b", { state: choice ? translateInterface("m130011756125") : translateInterface("mca7981b46ecf") })}</p><p className="first-run-hint mt-1">{choice ? translateInterface("m6b7d7fc0ce25") : translateInterface("m440edb6adeb2")}</p></div>
            {errorNote}
          </div>
          <FirstRunActions>{back("timeline", busyOrMoving)}<Button className="first-run-primary gap-2" onClick={() => void finish()} disabled={busyOrMoving}>{busy && <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />}{busy ? translateInterface("m23e39291d613") : translateInterface("mbc01ae77f37c")}</Button></FirstRunActions>
        </div>}
        {step === "done" && <div>
          <header className="first-run-header">{brand}<h1 ref={heading} tabIndex={-1} className="first-run-title">{translateInterface("m987bf1a0149b")}</h1><p className="first-run-lead">{translateInterface("m0807e986007d")}</p></header>
          {errorNote}
          <FirstRunActions><Button className="first-run-primary gap-2" onClick={() => window.location.replace("/")}>{translateInterface("m1cc6459d42c3", { siteName })}<ArrowRight className="h-4 w-4" /></Button></FirstRunActions>
        </div>}
      </>}
    </section>
    </FirstRunFrame>
  </main>;
}

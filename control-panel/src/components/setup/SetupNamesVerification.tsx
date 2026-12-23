'use client';

import { useState, useRef, useEffect } from 'react';
import { useTranslations as useInterfaceTranslations } from "next-intl";
import { ArrowLeft, ChevronDown, Loader2, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { FirstRunActions, FirstRunHeader } from '@/components/first-run/first-run';
import { bindVerifiedSetupChannel, requestVerifiedSetupChallenge } from '@/lib/youeye-names/verified-setup-channel';
import type { VerifiedSetupChallenge } from '@/lib/youeye-names/verified-setup-contract';
import { runNamesEnrollment } from '@/lib/youeye-names/popup';
import { randomBrowserUUID } from '@/lib/browser-random';
import { useLatestRef } from '@/lib/use-latest-ref';

export default function SetupNamesVerification({
  name,
  fqdn,
  onVerified,
  onBack,
  useVerifiedSetup = false,
  claiming = false,
  claimError = '',
  settings,
}: {
  name: string;
  fqdn: string;
  onVerified: (proof: string, kind?: "verified_setup") => void;
  useVerifiedSetup?: boolean;
  onBack: () => void;
  /** The verified name is being claimed (the YouEye Names job is starting). */
  claiming?: boolean;
  /** Claiming failed; the owner runs a new check. */
  claimError?: string;
  /** In Settings (a box set up long ago): its own heading level, lead and button words instead of setup's. */
  settings?: { title: string; lead: string; verify: string };
}) {
  const translateInterface = useInterfaceTranslations("interface");

  const verifiedText = useInterfaceTranslations("setup.verifiedNames");
  const setupText = useInterfaceTranslations("setup");
  const [challenge,setChallenge]=useState<VerifiedSetupChallenge|null>(null);
  const [channelState,setChannelState]=useState<"waiting"|"challenge"|"blocked"|"expired">("waiting");
  const [standalone,setStandalone]=useState(false);
  const [pasted,setPasted]=useState("");
  const frame=useRef<HTMLIFrameElement|null>(null);
  const channel=useRef<ReturnType<typeof bindVerifiedSetupChannel>|null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const verification = useRef<AbortController | null>(null);
  const verifiedCallback=useLatestRef(onVerified);
  useEffect(() => { setChallenge(null);setPasted('');setError('');setLoading(false);return () => { verification.current?.abort();channel.current?.dispose(); }; }, [name, fqdn,useVerifiedSetup]);
  useEffect(()=>{
    if(!challenge || !verification.current || verification.current.signal.aborted)return;
    try {
      const bound=bindVerifiedSetupChannel(challenge,{frameWindow:()=>frame.current?.contentWindow??null,signal:verification.current.signal,
        accept:credential=>verifiedCallback.current(credential,"verified_setup"),state:next=>{setChannelState(next);if(next==="challenge")frame.current?.focus();}});
      channel.current=bound;
      return ()=>{bound.dispose();if(channel.current===bound)channel.current=null;};
    } catch { setChannelState("expired"); }
  },[challenge, verifiedCallback]);

  const verify = async () => {
    if (verification.current) { if(!useVerifiedSetup || loading)return; verification.current.abort();channel.current?.dispose();setChallenge(null); }
    const controller = new AbortController();
    verification.current = controller;
    setLoading(true);
    setError(''); setPasted('');setStandalone(false);setChannelState('waiting');
    try {
      if(useVerifiedSetup) {
        const issued=await requestVerifiedSetupChallenge(name,randomBrowserUUID(),controller.signal);
        if(!controller.signal.aborted)setChallenge(issued);
        return;
      }
      let accepted = '';
      await runNamesEnrollment('lease_claim', {
        name,
        signal: controller.signal,
        accept: (proof) => { accepted = proof; },
      });
      if (!accepted) throw new Error(translateInterface("m7e53f14e46f0"));
      if (!controller.signal.aborted) onVerified(accepted);
    } catch (reason) {
      if(!controller.signal.aborted)setError(useVerifiedSetup ? verifiedText("failed") : translateInterface("meccb34acb8a7"));
    } finally {
      if(!useVerifiedSetup && verification.current===controller)verification.current=null;
      if(!controller.signal.aborted)setLoading(false);
    }
  };

  return (
    <div>
      {settings ? (
        <div className="mb-4">
          <h3 className="text-sm font-semibold">{settings.title}</h3>
          <p className="mt-1 max-w-[65ch] text-sm text-muted-foreground">{settings.lead}</p>
        </div>
      ) : <FirstRunHeader title={translateInterface("mfbb2288ca6b6")} lead={translateInterface("m4029c23fa6cb")} />}
      <div className="first-run-body">
        <p className="text-muted-foreground">
          {useVerifiedSetup ? verifiedText("explanation") : translateInterface("m9df877e8ce4b")}</p>

        <div className="first-run-box p-4">
          <p className="text-sm font-medium text-muted-foreground">{translateInterface("m4377586214cd")}</p>
          <p className="mt-2 truncate font-mono text-[15px] font-medium" title={fqdn}>{fqdn}</p>
          <p className="first-run-hint mt-2">
            {translateInterface("m3460df24b0cd")}</p>
        </div>

        {challenge && useVerifiedSetup && <div className="space-y-3">
          <p role="status" className="first-run-status">{verifiedText(channelState)}</p>
          {!standalone && channelState!=="expired" && <iframe ref={frame} src={challenge.embeddedEnrollmentUrl} title={verifiedText("frameTitle")} referrerPolicy="no-referrer" sandbox="allow-scripts allow-same-origin allow-forms allow-popups" className="min-h-80 w-full rounded-lg border bg-background" />}
          {channelState!=="expired" && <div className="space-y-2">
            <Button type="button" variant="outline" className="min-h-11 w-full" onClick={()=>{if(channel.current?.openStandalone()){setStandalone(true);setChannelState("challenge");}else setChannelState("blocked");}}>{verifiedText("openPage")}</Button>
            <details className="first-run-disclosure text-sm">
              <summary>{verifiedText("manualFallback")}<ChevronDown aria-hidden="true" className="text-muted-foreground" /></summary>
              <div className="space-y-3 pb-1">
                <p className="text-muted-foreground">{verifiedText("pasteHelp")}</p>
                <a href={challenge.enrollmentUrl} target="_blank" rel="noreferrer" className="first-run-link">{verifiedText("openPage")}</a>
                <label className="block space-y-2"><span className="font-medium">{verifiedText("verificationCode")}</span><textarea value={pasted} onChange={event=>setPasted(event.target.value)} autoComplete="off" spellCheck={false} maxLength={8192} className="min-h-24 w-full rounded-md border bg-background p-3 font-mono text-sm" /></label>
                <Button type="button" variant="outline" onClick={()=>{if(!channel.current?.acceptPasted(pasted))setError(verifiedText("invalidCode"));}} disabled={!pasted.trim()}>{verifiedText("useCode")}</Button>
              </div>
            </details>
          </div>}
        </div>}

        {claiming && <p role="status" className="first-run-status"><Loader2 aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" />{setupText("namesStarting")}</p>}
        {(error || claimError) && <p role="alert" className="first-run-note" data-tone="danger">{error || claimError}</p>}
      </div>

      <FirstRunActions>
        <Button variant="ghost" onClick={()=>{verification.current?.abort();channel.current?.dispose();onBack();}} className="first-run-back gap-2">
          <ArrowLeft className="h-4 w-4" /> {" "}{translateInterface("m76900f1bfd16")}</Button>
        <Button onClick={() => void verify()} disabled={loading || claiming} className="first-run-primary gap-2">
          {loading ? <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" /> : <ShieldCheck className="h-4 w-4" />}
          {loading ? translateInterface("m2b69f6c546fd") : challenge ? verifiedText("retry") : settings?.verify ?? translateInterface("m637845e0d3dc")}
        </Button>
      </FirstRunActions>
    </div>
  );
}

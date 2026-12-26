'use client';

import { useEffect, useRef } from 'react';
import { useTranslations } from 'next-intl';
import { ArrowLeft, Loader2, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { FirstRunActions } from '@/components/first-run/first-run';
import { SetupNamesCheck, useNamesCheck } from '@/components/setup/SetupNamesCheck';

/** The YouEye Names check as a page of its own: Settings, for a box set up long ago. Setup shows it in the address box. */
export default function SetupNamesVerification({
  title, lead, verify, name, fqdn, onVerified, onBack, useVerifiedSetup = false, claiming = false, serverAway = false, claimError = '',
}: {
  title: string;
  lead: string;
  /** The words of the button that starts the check. */
  verify: string;
  name: string;
  fqdn: string;
  onVerified: (proof: string, kind?: 'verified_setup') => void;
  useVerifiedSetup?: boolean;
  onBack: () => void;
  /** The verified name is being claimed (the YouEye Names job is starting). */
  claiming?: boolean;
  /** The server does not answer while the claim is followed; the page goes on by itself. */
  serverAway?: boolean;
  /** Claiming failed; the owner runs a new check. */
  claimError?: string;
}) {
  const translateInterface = useTranslations('interface');
  const verifiedText = useTranslations('setup.verifiedNames');
  const setupText = useTranslations('setup');
  const check = useNamesCheck({ name, fqdn, verified: useVerifiedSetup, claiming, onVerified });
  const claimingLine = useRef<HTMLParagraphElement | null>(null);
  useEffect(() => { if (claiming) claimingLine.current?.focus(); }, [claiming]);
  const loading = check.state === 'starting' || check.state === 'popup';
  const running = check.state !== 'idle' && check.state !== 'failed';

  return (
    <div>
      <div className="mb-4">
        <h3 className="text-sm font-semibold">{title}</h3>
        {!claiming && <p className="mt-1 max-w-[65ch] text-sm text-muted-foreground">{lead}</p>}
      </div>
      <div className="first-run-body">
        {!claiming && <p className="text-muted-foreground">
          {useVerifiedSetup ? verifiedText('explanation') : translateInterface("m9df877e8ce4b")}</p>}

        <div className="first-run-box p-4">
          {!claiming && <p className="mb-2 text-sm font-medium text-muted-foreground">{translateInterface("m4377586214cd")}</p>}
          <p className="truncate font-mono text-[15px] font-medium" title={fqdn}>{fqdn}</p>
          {!claiming && <p className="first-run-hint mt-2">
            {translateInterface("m3460df24b0cd")}</p>}
        </div>

        {!claiming && <SetupNamesCheck check={check} />}
        {claiming && <p ref={claimingLine} tabIndex={-1} role="status" className="first-run-status outline-none"><Loader2 aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none" />{setupText(serverAway ? 'serverAway' : 'namesStarting')}</p>}
        {!claiming && claimError && check.state === 'idle' && <p role="alert" className="first-run-note" data-tone="danger">{claimError}</p>}
      </div>

      {!claiming && <FirstRunActions>
        <Button variant="ghost" onClick={() => { check.stop(); onBack(); }} className="first-run-back gap-2">
          <ArrowLeft className="h-4 w-4" /> {" "}{translateInterface("m76900f1bfd16")}</Button>
        <Button onClick={() => void check.start()} disabled={loading} className="first-run-primary gap-2">
          {loading ? <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" /> : <ShieldCheck className="h-4 w-4" />}
          {loading ? translateInterface("m2b69f6c546fd") : running ? verifiedText('retry') : verify}
        </Button>
      </FirstRunActions>}
    </div>
  );
}

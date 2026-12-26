'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ExternalLink, Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { bindVerifiedSetupChannel, requestVerifiedSetupChallenge } from '@/lib/youeye-names/verified-setup-channel';
import type { VerifiedSetupChallenge } from '@/lib/youeye-names/verified-setup-contract';
import { runNamesEnrollment } from '@/lib/youeye-names/popup';
import { randomBrowserUUID } from '@/lib/browser-random';
import { useLatestRef } from '@/lib/use-latest-ref';

/**
 * - `starting`: the check is being asked for; `waiting`: its frame loads; `challenge`: it is the person's turn;
 * - `blocked`: the frame does not load here, or its own page was closed; `expired`: it took too long;
 * - `popup`: an older YouEye Names service checks in a window of its own; `failed`: no check could be started.
 */
export type NamesCheckState = 'idle' | 'starting' | 'waiting' | 'challenge' | 'blocked' | 'expired' | 'popup' | 'failed';

/**
 * The YouEye Names check for one address, without its page: setup shows it in the address box, Settings on a page of its
 * own. `start` runs in the press itself, since the older service's window opens there.
 */
export function useNamesCheck({ name, fqdn, verified, claiming, onVerified }: {
  name: string;
  fqdn: string;
  /** The service checks in a frame of this page; an older one opens its own window. */
  verified: boolean;
  /** The checked address is being claimed: the check is used up. */
  claiming: boolean;
  onVerified: (proof: string, kind?: 'verified_setup') => void;
}) {
  const [state, setState] = useState<NamesCheckState>('idle');
  const [challenge, setChallenge] = useState<VerifiedSetupChallenge | null>(null);
  // The check was opened on its own page: the frame here is gone.
  const [standalone, setStandalone] = useState(false);
  const [code, setCode] = useState('');
  const [codeRefused, setCodeRefused] = useState(false);
  const frame = useRef<HTMLIFrameElement | null>(null);
  const channel = useRef<ReturnType<typeof bindVerifiedSetupChannel> | null>(null);
  const attempt = useRef<AbortController | null>(null);
  const openWhenBound = useRef(false);
  const verifiedCallback = useLatestRef(onVerified);

  const drop = () => {
    attempt.current?.abort();
    attempt.current = null;
    channel.current?.dispose();
    channel.current = null;
    openWhenBound.current = false;
  };
  const stop = () => {
    drop();
    setChallenge(null); setStandalone(false); setCode(''); setCodeRefused(false); setState('idle');
  };
  useEffect(() => { stop(); return drop; }, [name, fqdn, verified]);
  // An accepted check is used up: its frame goes, and a claim that fails starts over with a fresh one.
  useEffect(() => { if (claiming) stop(); }, [claiming]);

  useEffect(() => {
    if (!challenge || !attempt.current || attempt.current.signal.aborted) return;
    try {
      const bound = bindVerifiedSetupChannel(challenge, {
        frameWindow: () => frame.current?.contentWindow ?? null,
        signal: attempt.current.signal,
        accept: (credential) => verifiedCallback.current(credential, 'verified_setup'),
        state: (next) => { setState(next); if (next === 'challenge') frame.current?.focus(); },
      });
      channel.current = bound;
      if (openWhenBound.current) {
        openWhenBound.current = false;
        // A browser that lets no page open this late leaves the button, which then opens it at once.
        if (bound.openStandalone()) setStandalone(true);
        setState('blocked');
      }
      return () => { bound.dispose(); if (channel.current === bound) channel.current = null; };
    } catch { setState('expired'); }
  }, [challenge, verifiedCallback]);

  const start = async (onItsOwnPage = false) => {
    if (state === 'starting' || state === 'popup') return;
    stop();
    const controller = new AbortController();
    attempt.current = controller;
    openWhenBound.current = onItsOwnPage;
    setState(verified ? 'starting' : 'popup');
    try {
      if (verified) {
        const issued = await requestVerifiedSetupChallenge(name, randomBrowserUUID(), controller.signal);
        if (controller.signal.aborted) return;
        setState('waiting');
        setChallenge(issued);
        return;
      }
      let accepted = '';
      await runNamesEnrollment('lease_claim', { name, signal: controller.signal, accept: (proof) => { accepted = proof; } });
      if (!accepted) throw new Error('names_check_unfinished');
      if (!controller.signal.aborted) onVerified(accepted);
    } catch {
      if (!controller.signal.aborted) setState('failed');
    }
  };

  /** "Open the check". False: the browser let no window open, so the link itself opens the page. */
  const openPage = (): boolean => {
    setCodeRefused(false);
    if (state === 'expired') { void start(true); return true; }
    if (!channel.current?.openStandalone()) return false;
    setStandalone(true);
    return true;
  };
  const sendCode = () => setCodeRefused(!channel.current?.acceptPasted(code));

  const frameRef = useCallback((element: HTMLIFrameElement | null) => { frame.current = element; }, []);

  return { state, challenge, standalone, code, setCode, codeRefused, frameRef, start, stop, openPage, sendCode };
}

export type NamesCheck = ReturnType<typeof useNamesCheck>;

/** What the check shows: its frame, or how to go on when it doesn't load here. */
export function SetupNamesCheck({ check }: { check: NamesCheck }) {
  const t = useTranslations('setup.verifiedNames');
  const { state, challenge, standalone, frameRef, openPage, code, setCode, codeRefused, sendCode } = check;
  if (state === 'idle') return null;
  if (state === 'failed') return <p role="alert" className="first-run-note" data-tone="danger">{t('failed')}</p>;
  const stuck = state === 'expired' || state === 'blocked' || standalone;
  const busy = state === 'starting' || state === 'waiting' || state === 'popup';
  return (
    <div className="names-check">
      {!stuck && (
        <p role="status" className={busy ? 'first-run-status' : 'text-muted-foreground'}>
          {busy && <Loader2 aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none" />}
          {state === 'popup' ? t('popup') : busy ? t('waiting') : t('challenge')}
        </p>
      )}
      {/* Kept while it is late: a frame that loads after all shows again. */}
      {challenge && !standalone && state !== 'expired' && (
        <iframe ref={frameRef} hidden={stuck} src={challenge.embeddedEnrollmentUrl} title={t('frameTitle')} referrerPolicy="no-referrer"
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups" />
      )}
      {stuck && (
        <div className="names-check-stuck">
          <p role="status">{t('stuck')}</p>
          {state === 'expired' || !challenge ? (
            <Button type="button" variant="outline" className="gap-2 justify-self-start" onClick={openPage}>
              <ExternalLink aria-hidden="true" className="h-4 w-4" />{t('openPage')}
            </Button>
          ) : (
            // A link, so that a browser that lets the page open no window still opens it.
            <Button asChild variant="outline" className="gap-2 justify-self-start">
              <a href={challenge.enrollmentUrl} target="_blank" rel="noreferrer" onClick={(event) => { if (openPage()) event.preventDefault(); }}>
                <ExternalLink aria-hidden="true" className="h-4 w-4" />{t('openPage')}
              </a>
            </Button>
          )}
          <form className="first-run-field" onSubmit={(event) => { event.preventDefault(); sendCode(); }}>
            <label htmlFor="names-check-code" className="text-sm font-medium">{t('verificationCode')}</label>
            <div className="flex gap-2">
              <Input id="names-check-code" value={code} onChange={(event) => setCode(event.target.value)} autoComplete="off" spellCheck={false}
                autoCapitalize="none" autoCorrect="off" maxLength={8192} aria-invalid={codeRefused || undefined}
                aria-describedby={codeRefused ? 'names-check-refused' : undefined} className="min-w-0 flex-1 font-mono" />
              <Button type="submit" variant="outline" className="shrink-0" disabled={!code.trim()}>{t('useCode')}</Button>
            </div>
            {codeRefused && <p id="names-check-refused" role="alert" className="text-sm text-destructive">{t('invalidCode')}</p>}
          </form>
        </div>
      )}
    </div>
  );
}

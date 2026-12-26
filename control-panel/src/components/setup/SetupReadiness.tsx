'use client';
import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { FirstRunActions } from '@/components/first-run/first-run';
import { useTranslations as useInterfaceTranslations } from "next-intl";
import { useLatestRef } from "@/lib/use-latest-ref";
import { askBox } from "@/lib/setup/ask-box";

/** Normal success advances automatically. Only exceptions interrupt the wizard. */
export default function SetupReadiness({ onReady }: { onReady: () => void }) {
  const translateInterface = useInterfaceTranslations("interface");
  const interfaceTranslationRef = useLatestRef(translateInterface);

  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    void askBox('/api/setup/readiness').catch(() => {
      // No answer at all: plain words, not the browser's.
      throw new Error(interfaceTranslationRef.current("m271f5f0219ba"));
    }).then(async (response) => {
      const result = await response.json().catch(() => ({}));
      if (!response.ok || result.ready !== true) throw new Error(result.error || interfaceTranslationRef.current("m49cb3312ae05"));
      if (active) onReady();
    }).catch((cause) => { if (active) setError(cause instanceof Error ? cause.message : interfaceTranslationRef.current("m271f5f0219ba")); });
    return () => { active = false; };
  }, [attempt, interfaceTranslationRef, onReady]);
  return <div>
    <header className="first-run-header">
      <h1 className="first-run-title">{error ? translateInterface("m39d845bcc1d7") : translateInterface("m479bdd96f73a")}</h1>
    </header>
    {error
      ? <p role="alert" className="first-run-note" data-tone="danger">{error}</p>
      : <p role="status" className="first-run-status"><Loader2 aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none" />{translateInterface("mf2ad191d4c91")}</p>}
    {error && <FirstRunActions>
      <Button className="first-run-primary" onClick={() => { setError(''); setAttempt((value) => value + 1); }}>{translateInterface("m0fec9a1fb3fa")}</Button>
    </FirstRunActions>}
  </div>;
}

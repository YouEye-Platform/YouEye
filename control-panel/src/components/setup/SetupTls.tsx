'use client';

import { useTranslations as useInterfaceTranslations } from "next-intl";


import { useState } from 'react';
import {
  ArrowLeft, Loader2, Upload, ShieldCheck,
  ChevronDown,
} from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { FirstRunActions, FirstRunHeader } from '@/components/first-run/first-run';

interface Props {
  domain: string;
  onComplete: () => void;
  onBack: () => void;
}

// ─── Upload cert flow ───────────────────────────────────────
// ACME (Let's Encrypt) flow is now inline in SetupServerName.
// This component only handles the certificate upload flow.

export default function SetupTls({ domain, onComplete, onBack }: Props) {
  const translateInterface = useInterfaceTranslations("interface");

  const t = useTranslations('setup');
  const [certPem, setCertPem] = useState('');
  const [keyPem, setKeyPem] = useState('');
  const [chainPem, setChainPem] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const [showChain, setShowChain] = useState(false);

  const readFile = (e: React.ChangeEvent<HTMLInputElement>, setter: (v: string) => void) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => setter(reader.result as string);
    reader.readAsText(file);
    e.target.value = '';
  };

  const handleUpload = async () => {
    if (!certPem.trim() || !keyPem.trim()) return;
    setLoading(true);
    setError('');
    try {
      const csrfRes = await fetch('/api/auth/csrf');
      const { csrfToken } = await csrfRes.json();

      const res = await fetch('/api/tls/upload', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
        },
        body: JSON.stringify({
          certificate: certPem.trim(),
          privateKey: keyPem.trim(),
          chain: chainPem.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || translateInterface("m6efc5d27f30b"));
      setDone(true);
    } catch (e) {
      setError(translateInterface("m6efc5d27f30b"));
    } finally {
      setLoading(false);
    }
  };

  if (done) {
    return (
      <div>
        <FirstRunHeader title={t('uploadCertTitle')} />
        <div role="status" className="first-run-note" data-tone="success">
          <ShieldCheck aria-hidden="true" />
          <div>
            <h2 className="font-semibold">{t('uploadCertDone')}</h2>
            <p className="mt-1">{t('uploadCertDoneDesc')}</p>
          </div>
        </div>
        <FirstRunActions>
          <Button type="button" onClick={onComplete} className="first-run-primary gap-2">
            {t('continue')}
          </Button>
        </FirstRunActions>
      </div>
    );
  }

  const pemField = (id: string, label: string, accept: string, value: string, setter: (v: string) => void, placeholder: string, rows: string) => (
    <div className="first-run-field">
      <div className="flex flex-wrap items-center justify-between gap-x-3">
        <label htmlFor={id} className="text-sm font-medium">{label}</label>
        <label className="first-run-file">
          {t('uploadCertBrowse')}
          <input type="file" className="sr-only" accept={accept} onChange={e => readFile(e, setter)} />
        </label>
      </div>
      <textarea
        id={id}
        value={value}
        onChange={e => setter(e.target.value)}
        placeholder={placeholder}
        spellCheck={false}
        autoComplete="off"
        className={`w-full ${rows} resize-y rounded-lg border bg-background px-3 py-2 font-mono text-xs`}
      />
    </div>
  );

  return (
    <div>
      <FirstRunHeader title={t('uploadCertTitle')} lead={t('uploadCertDesc')} />

      <div className="first-run-body">
        {/* Certificate */}
        {pemField('setup-certificate', t('uploadCertLabel'), '.pem,.crt,.cer', certPem, setCertPem, "-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----", 'h-28')}

        {/* Private key */}
        {pemField('setup-private-key', t('uploadKeyLabel'), '.pem,.key', keyPem, setKeyPem, "-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----", 'h-28')}

        {/* Chain (optional) */}
        <div>
          <button
            type="button"
            aria-expanded={showChain}
            onClick={() => setShowChain(!showChain)}
            className="first-run-link text-sm text-muted-foreground hover:text-foreground"
          >
            <ChevronDown aria-hidden="true" className={`h-4 w-4 transition-transform motion-reduce:transition-none ${showChain ? 'rotate-180' : ''}`} />
            {t('uploadChainOptional')}
          </button>

          {showChain && (
            <div className="mt-2">
              {pemField('setup-chain', t('uploadChainLabel'), '.pem,.crt', chainPem, setChainPem, "-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----", 'h-24')}
            </div>
          )}
        </div>

        {error && (
          <p role="alert" className="first-run-note" data-tone="danger">{error}</p>
        )}
      </div>

      <FirstRunActions>
        <Button type="button" variant="ghost" onClick={onBack} className="first-run-back gap-2">
          <ArrowLeft aria-hidden="true" className="h-4 w-4" />
          {t('tlsBackToChoice')}
        </Button>
        <Button
          type="button"
          onClick={handleUpload}
          disabled={loading || !certPem.trim() || !keyPem.trim()}
          className="first-run-primary gap-2"
        >
          {loading ? <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" /> : <Upload className="h-4 w-4" />}
          {t('uploadCertApply')}
        </Button>
      </FirstRunActions>
    </div>
  );
}

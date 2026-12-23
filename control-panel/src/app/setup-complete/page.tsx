'use client';
import { useTranslations as useInterfaceTranslations } from "next-intl";


import { useState, useEffect } from 'react';
import { FirstRunFrame, FirstRunLoading, SETUP_JOURNEY } from '@/components/first-run/first-run';
import SetupDnsExplainer from '@/components/setup/SetupDnsExplainer';
import SetupInstallNext from '@/components/setup/SetupInstallNext';
import type { TlsChoice } from '@/components/setup/SetupServerName';

interface SetupConfig {
  site_name: string;
  domain: string;
  setup_completed: boolean;
  tls_choice?: TlsChoice;
  extra?: { tls_choice?: TlsChoice };
}

function isTlsChoice(value: string | null | undefined): value is TlsChoice {
  return value === 'youeye-names' || value === 'byo-provider' || value === 'letsencrypt' || value === 'selfsigned' || value === 'upload';
}

/**
 * Post-setup landing page — shown when accessing via IP after setup is complete.
 * Displays DNS configuration instructions and a connectivity checker.
 */
export default function SetupCompletePage() {
  const translateInterface = useInterfaceTranslations("interface");

  const [config, setConfig] = useState<SetupConfig | null>(null);
  const [tlsChoice, setTlsChoice] = useState<TlsChoice | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [continuing, setContinuing] = useState(false);
  const [continueError, setContinueError] = useState<string | null>(null);

  useEffect(() => {
    const queryChoice = new URLSearchParams(window.location.search).get('tls');
    fetch('/api/setup/config')
      .then(res => res.json())
      .then((data: SetupConfig) => {
        setConfig(data);
        setTlsChoice(
          isTlsChoice(queryChoice)
            ? queryChoice
            : isTlsChoice(data.tls_choice)
              ? data.tls_choice
              : isTlsChoice(data.extra?.tls_choice)
                ? data.extra.tls_choice
                : undefined
        );
        setLoading(false);
      })
      .catch(() => {
        setTlsChoice(isTlsChoice(queryChoice) ? queryChoice : undefined);
        setLoading(false);
      });
  }, []);

  async function continueToServer() {
    setContinuing(true);
    setContinueError(null);
    try {
      // The setup session's token, when this browser still has one: the hand-off then signs the owner straight in.
      // Without one it answers the server's address, whose sign-in page asks.
      const csrfToken = await fetch('/api/auth/csrf', { cache: 'no-store' })
        .then(res => res.json())
        .then((answer: { csrfToken?: string | null }) => answer.csrfToken || null)
        .catch(() => null);
      const response = await fetch('/api/appliance/handoff', {
        method: 'POST',
        headers: csrfToken ? { 'X-CSRF-Token': csrfToken } : {},
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || translateInterface("mb5ab949113b7"));
      if (typeof body.url === 'string') {
        window.location.assign(body.url);
        return;
      }

      const form = document.createElement('form');
      form.method = 'POST';
      form.action = body.action;
      const code = document.createElement('input');
      code.type = 'hidden';
      code.name = 'code';
      code.value = body.code;
      form.appendChild(code);
      document.body.appendChild(form);
      form.submit();
    } catch (error) {
      setContinueError(error instanceof Error ? error.message : translateInterface("mb5ab949113b7"));
      setContinuing(false);
    }
  }

  if (loading) {
    return (
      <FirstRunFrame>
        <FirstRunLoading />
      </FirstRunFrame>
    );
  }

  return (
    <FirstRunFrame journey={SETUP_JOURNEY} current="connect">
      <SetupDnsExplainer
        domain={config?.domain || ''}
        siteName={config?.site_name || 'YouEye'}
        tlsChoice={tlsChoice}
        standalone
        onContinue={continueToServer}
        continuing={continuing}
        continueError={continueError}
        notice={<SetupInstallNext />}
      />
    </FirstRunFrame>
  );
}

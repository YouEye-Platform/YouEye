'use client';

import { AlertCircle } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';

/**
 * The sign-in page while YouEye ID does not answer (lib/identity/unavailable.ts): sending the person to its sign-in
 * would end on an error page. Says so, how to reach the Control Panel now (the box-password sign-in on the box
 * itself, docs/control-panel.md "Setup hosts and cookies"), and tries again on request.
 */
export function IdentityNotAnswering({ retryHref }: { retryHref: string }) {
  const t = useTranslations('login');
  return (
    <div className="flex min-h-screen w-full items-center justify-center bg-background px-6 py-10 text-foreground">
      <Alert className="w-full max-w-[460px]" role="alert">
        <AlertCircle className="h-4 w-4" />
        <AlertTitle>{t('identityNotAnsweringTitle')}</AlertTitle>
        <AlertDescription className="space-y-3">
          <p>{t('identityNotAnswering')}</p>
          <p>{t('identityNotAnsweringRecovery')}</p>
          <code className="block rounded bg-muted px-2 py-1 text-xs">{t('identityNotAnsweringCommand')}</code>
          <Button asChild size="sm"><a href={retryHref}>{t('identityNotAnsweringRetry')}</a></Button>
        </AlertDescription>
      </Alert>
    </div>
  );
}

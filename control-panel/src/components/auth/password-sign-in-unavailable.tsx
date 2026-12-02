'use client';

import { AlertCircle } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import type { PasswordSignInRefusal } from '@/lib/auth/mode';

/**
 * The sign-in page where the password form would be refused (`passwordSignInRefused`): before YouEye ID is set
 * up, a Host that is neither the setup surface nor loopback over the box's own loopback. Says where to sign in
 * instead, in the words that fit the Host: `Host: localhost` through Caddy or an SSH tunnel works only on the
 * box itself; a named Host (`control.<domain>`) waits for YouEye ID.
 */
export function PasswordSignInUnavailable({ reason }: { reason: PasswordSignInRefusal }) {
  const t = useTranslations('login');
  return (
    <div className="flex min-h-screen w-full items-center justify-center bg-background px-6 py-10 text-foreground">
      <Alert className="w-full max-w-[420px]">
        <AlertCircle className="h-4 w-4" />
        <AlertTitle>{t('unavailableTitle')}</AlertTitle>
        <AlertDescription>{reason === 'loopback' ? t('unavailableHere') : t('unavailableBeforeYouEyeId')}</AlertDescription>
      </Alert>
    </div>
  );
}

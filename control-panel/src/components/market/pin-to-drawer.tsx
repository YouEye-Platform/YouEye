'use client';

import { useTranslations as useInterfaceTranslations } from 'next-intl';
import { useState } from 'react';
import { Check, Loader2, Pin } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { authenticatedFetch } from '@/lib/api-client';
import { pinToDrawer, type DrawerPinTarget } from '@/components/market/drawer-pin';
import { useHasDashboardUser } from '@/components/market/market-person';

/**
 * "Pin to drawer" once an install is done: pins the app (or, for a bundle, the folder its apps arrived in) to the
 * drawer of the person who installed it, and only theirs. Shown only to a person with a dashboard of their own; after
 * the click it says quietly that it is pinned, and a failure keeps the button with a short reason.
 */
export function PinToDrawer({ target }: { target: DrawerPinTarget }) {
  const market = useInterfaceTranslations('marketStore');
  const hasDashboardUser = useHasDashboardUser();
  const [state, setState] = useState<'idle' | 'pinning' | 'pinned' | 'failed'>('idle');
  if (!hasDashboardUser) return null;

  if (state === 'pinned') {
    return (
      <p role="status" className="inline-flex items-center gap-1.5 text-[13px] text-muted-foreground">
        <Check className="h-4 w-4" aria-hidden />{market('pin.pinned')}
      </p>
    );
  }

  const pin = async () => {
    setState('pinning');
    const pinned = await pinToDrawer(target, window.location.pathname, authenticatedFetch);
    setState(pinned ? 'pinned' : 'failed');
  };

  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Button type="button" variant="outline" className="rounded-full" onClick={() => void pin()}
        disabled={state === 'pinning'} aria-busy={state === 'pinning'}>
        {state === 'pinning' ? <Loader2 className="animate-spin" aria-hidden /> : <Pin aria-hidden />}
        {'bundleId' in target ? market('pin.folder') : market('pin.app')}
      </Button>
      {state === 'failed' && <span role="alert" className="text-[13px] text-destructive">{market('pin.failed')}</span>}
    </span>
  );
}

'use client';

import { useTranslations } from 'next-intl';
import { ArchiveRestore, ArrowRight } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { FirstRunActions, FirstRunHeader } from '@/components/first-run/first-run';

interface Props {
  onNewSetup: () => void;
  onRestore: () => void;
}

/**
 * Start: one way forward. Most people set up a new server, so that is the one button; moving from another YouEye is a
 * quiet line under it, so the backup does not crowd the start.
 */
export default function SetupChoice({ onNewSetup, onRestore }: Props) {
  const t = useTranslations('firstRun.start');

  return (
    <div>
      <FirstRunHeader title={t('title')} lead={t('lead')} />
      <FirstRunActions>
        <Button type="button" className="first-run-primary" onClick={onNewSetup}>
          {t('action')}<ArrowRight aria-hidden="true" className="h-4 w-4" />
        </Button>
      </FirstRunActions>
      <p className="first-run-quiet-line">
        <ArchiveRestore aria-hidden="true" className="h-4 w-4 shrink-0" />
        <span>{t('restoreQuestion')}</span>
        <button type="button" className="first-run-text-link" onClick={onRestore}>{t('restoreLink')}</button>
      </p>
    </div>
  );
}

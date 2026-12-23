import { useTranslations } from 'next-intl';
import type { MissingAppData } from '@/lib/market/missing-data';

export function IncompleteData({ missing }: { missing: MissingAppData }) {
  const t = useTranslations('interface');
  const items = [
    ...missing.volumes.map(name => t('lostVolume', { name })),
    ...(missing.database ? [t('lostDatabase')] : []),
    ...(missing.role ? [t('lostRole')] : []),
    ...(missing.credential ? [t('lostCredential')] : []),
  ];
  return <p className="[overflow-wrap:anywhere]">{t('incompleteData', { items: items.join(', ') })}</p>;
}

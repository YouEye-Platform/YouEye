import { useTranslations } from 'next-intl';
import type { KeptDataReason } from '@/lib/admission/retained-answer';
import { displayAppVersion } from '@/lib/version';

/** Why an app's kept data can't be taken back by this install, and that it is safe. */
export function KeptDataReasonText({ reason, app, native }: { reason: KeptDataReason; app: string; native: boolean }) {
  const t = useTranslations('marketStore');
  if (reason.code === 'kept-data-source') {
    return <p className="[overflow-wrap:anywhere]">{reason.fromFile ? t('keptData.fileGone', { app })
      : t('keptData.sourceGone', { app, source: reason.source })}</p>;
  }
  const version = displayAppVersion(reason.version, native);
  const offered = displayAppVersion(reason.offered, native);
  return <p className="[overflow-wrap:anywhere]">{version === offered ? t('keptData.versionChanged', { version })
    : t('keptData.otherVersion', { version, offered })}</p>;
}

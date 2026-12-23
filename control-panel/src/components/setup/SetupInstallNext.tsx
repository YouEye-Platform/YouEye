'use client';

/**
 * What installs next, above `/setup-complete`'s own content (docs/control-panel.md, "Apps picked during setup"):
 * the picks queued one at a time, a line per pick that wasn't, or that none were picked. Nothing on a box with no picks.
 */
import { useEffect, useState } from 'react';
import { Clock, Info } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { installNextLines, type InstallNextLine, type PickOutcomeView } from '@/lib/setup/app-picks-view';

interface PicksAnswer {
  exists: boolean;
  apps: string[];
  confirmed: boolean;
  outcomes?: PickOutcomeView[];
  groups?: Array<{ apps: Array<{ id: string; name: string }> }>;
}

export function SetupInstallNextLines({ lines }: { lines: InstallNextLine[] }) {
  const t = useTranslations('starterApps');
  const locale = useLocale();
  if (lines.length === 0) return null;
  const list = (names: string[]) => new Intl.ListFormat(locale, { type: 'conjunction' }).format(names);
  return (
    <div className="grid gap-2">
      {lines.map((line, index) => line.kind === 'installing' ? (
        <p key={index} className="first-run-note"><Clock aria-hidden="true" />{t('installingNext', { names: list(line.names) })}</p>
      ) : line.kind === 'skipped' ? (
        <p key={index} className="first-run-note" data-tone="warning"><Info aria-hidden="true" />{t('skipped', { name: line.name, reason: t(`reasons.${line.code}`) })}</p>
      ) : (
        <p key={index} className="first-run-note"><Info aria-hidden="true" />{t('nonePicked')}</p>
      ))}
    </div>
  );
}

/** Reads the picks once; any failure shows nothing (the page's own content is what matters). */
export default function SetupInstallNext() {
  const [lines, setLines] = useState<InstallNextLine[]>([]);
  useEffect(() => {
    let active = true;
    void (async () => {
      const read = async (query: string): Promise<PicksAnswer | null> => {
        const response = await fetch(`/api/setup/app-picks${query}`, { cache: 'no-store' }).catch(() => null);
        return response?.ok ? response.json().catch(() => null) : null;
      };
      let picks = await read('?list=0');
      // Not passed on yet (the hand-off does it): the names come from the list.
      if (picks?.exists && !picks.confirmed && picks.apps.length > 0) picks = await read('') ?? picks;
      if (!active || !picks) return;
      const names = new Map((picks.groups ?? []).flatMap((group) => group.apps.map((app) => [app.id, app.name] as const)));
      setLines(installNextLines(picks, names));
    })();
    return () => { active = false; };
  }, []);
  return <SetupInstallNextLines lines={lines} />;
}

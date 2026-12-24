'use client';

/**
 * "While you wait: what would you like your server to do?" on "Setting up your home": the starter apps by group, each
 * a checkbox with the app's icon, what it does and its name; a ticked app says below which household folders it will
 * see (docs/control-panel.md, "Apps picked during setup").
 */
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { HouseholdFolderLines } from '@/components/market/household-folder-lines';
import { folderLines } from '@/lib/market/household-lines';
import { starterAppMessageKey, type PickerList } from '@/lib/setup/app-picks-view';

export default function SetupAppPicker({ list, picks, readOnly = false, onToggle }: {
  list: PickerList;
  picks: readonly string[];
  readOnly?: boolean;
  onToggle(appId: string, picked: boolean): void;
}) {
  const t = useTranslations('starterApps');
  const picked = new Set(picks);
  return (
    <section className="setup-app-picker" aria-labelledby="setup-app-picker-title">
      <div>
        <h2 id="setup-app-picker-title" className="first-run-section-title">{t('pickerTitle')}</h2>
        <p className="first-run-hint mt-1 text-sm">{t('pickerLead')}</p>
      </div>
      {list.state === 'loading' && (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" />
          <span className="sr-only">{t('pickerTitle')}</span>
        </p>
      )}
      {list.state === 'unavailable' && <p className="first-run-note">{t('listUnavailable')}</p>}
      {list.state === 'ready' && list.groups.map((group) => (
        <fieldset key={group.id} className="setup-app-group" disabled={readOnly}>
          <legend className="setup-app-group-title">{t(`groups.${group.id}`)}</legend>
          <div className="first-run-group">
            {group.apps.map((app) => {
              const id = `setup-app-${app.id}`;
              const checked = picked.has(app.id);
              const folders = checked && app.folders && folderLines(app.folders.view, { internet: app.folders.internet }).length > 0
                ? app.folders : null;
              return (
                <div key={app.id} className="setup-app-item">
                  <label htmlFor={id} className="setup-app-row">
                    <input
                      id={id}
                      type="checkbox"
                      checked={checked}
                      aria-describedby={folders ? `${id}-folders` : undefined}
                      onChange={(event) => onToggle(app.id, event.target.checked)}
                    />
                    {app.icon
                      // A sign-in-only picture from the box's Market copy: nothing for next/image to optimise.
                      // eslint-disable-next-line @next/next/no-img-element
                      ? <img className="setup-app-icon" src={app.icon} alt="" width={36} height={36} loading="lazy" decoding="async" />
                      : <span className="setup-app-icon" aria-hidden="true" />}
                    <span className="setup-app-text">
                      <span className="setup-app-does">{t(`apps.${starterAppMessageKey(app.id)}`)}</span>
                      <span className="setup-app-name">{app.name}</span>
                    </span>
                  </label>
                  {folders && (
                    <div id={`${id}-folders`} className="setup-app-folders">
                      <HouseholdFolderLines app={app.name} view={folders.view} internet={folders.internet} tense="install" />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </fieldset>
      ))}
    </section>
  );
}

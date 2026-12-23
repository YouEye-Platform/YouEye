import { useState } from 'react';
import { api, type Opener, type Openers } from './api';
import { t } from './i18n';
import { extension, kindOf } from './format';
import { AppIcon, ChevronRight, KindIcon } from './icons';
import { driveShows } from './media';
import { ASK, typeRows, type TypeRow } from './openwith';
import { errorText } from './errors';
import { Dialog } from './ui';

/** What an app is called for a type: its own name, and its word for the type or that it only shows it. */
export function openerNote(app: Opener, type: string): string {
  const how = app.types[type];
  return [how?.name && how.name !== app.name ? how.name : '', how && !how.write ? t('viewOnly') : ''].filter(Boolean).join(', ');
}

/** Asks which app opens a file. `onPick` gets the app ("" for Drive itself) and whether to keep it. */
export function OpenWithDialog({ name, apps, onPick, onClose }: {
  name: string; apps: Opener[]; onPick: (app: string, always: boolean) => void; onClose: () => void;
}) {
  const type = extension(name);
  const [always, setAlways] = useState(false);
  return (
    <Dialog title={t('openTitle', { name })} onClose={onClose} className="small">
      <ul className="picklist openlist">
        {apps.map((app, index) => (
          <li key={app.app}><button type="button" data-autofocus={index === 0 ? '' : undefined} onClick={() => onPick(app.app, always)}>
            <AppIcon icon={app.icon} size={24} />
            <span>{app.name}{openerNote(app, type) && <span className="small muted mi-hint">{openerNote(app, type)}</span>}</span>
            <ChevronRight size={16} className="muted" aria-hidden="true" />
          </button></li>
        ))}
        {driveShows(name) && (
          <li><button type="button" onClick={() => onPick('', always)}><KindIcon kind={kindOf(name, false)} size={24} /><span>{t('drive')}</span>
            <ChevronRight size={16} className="muted" aria-hidden="true" /></button></li>
        )}
      </ul>
      <label className="check"><input type="checkbox" checked={always} onChange={event => setAlways(event.target.checked)} />
        <span>{t('alwaysUse', { type })}</span></label>
    </Dialog>
  );
}

function TypeSelect({ row, busy, onChange }: { row: TypeRow; busy: boolean; onChange: (app: string) => void }) {
  return (
    <select className="input" value={row.value} disabled={busy} aria-label={t('defaultFor', { type: row.type })} onChange={event => onChange(event.target.value)}>
      {row.own && <option value="">{t('drive')}</option>}
      {/* The app the person picked is starting: it has not said yet what it opens. */}
      {row.value && row.value !== ASK && !row.apps.some(app => app.app === row.value) && <option value={row.value}>{row.value}</option>}
      {row.apps.map(app => <option key={app.app} value={app.app}>{app.name}</option>)}
      <option value={ASK}>{t('askEveryTime')}</option>
    </select>
  );
}

/** Default apps: each type the box's apps open, with the app that opens it. */
export function DefaultAppsDialog({ openers, onChanged, onClose }: { openers: Openers; onChanged: (type: string, app: string) => void; onClose: () => void }) {
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const rows = typeRows(openers);
  const main = rows.filter(row => row.main);
  const shown = all || !main.length ? rows : main;
  const starting = openers.apps.filter(app => !app.ready);
  const change = async (type: string, app: string) => {
    setBusy(type);
    setError('');
    try {
      await api.openDefault(type, app);
      onChanged(type, app);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy('');
    }
  };
  return (
    <Dialog title={t('defaultApps')} onClose={onClose} className="pick">
      <p className="muted small">{t('defaultAppsHint')}</p>
      {starting.map(app => <p key={app.app} className="muted small" role="status">{t('appStarting', { app: app.name })}</p>)}
      {!!shown.length && <ul className="types">
        {shown.map(row => (
          <li key={row.type}><KindIcon kind={kindOf(`x.${row.type}`, false)} /><span className="grow">.{row.type}</span>
            <TypeSelect row={row} busy={busy === row.type} onChange={app => void change(row.type, app)} /></li>
        ))}
      </ul>}
      {shown.length < rows.length && <button type="button" className="btn ghost" onClick={() => setAll(true)}>{t('allTypes', { count: rows.length })}</button>}
      {error && <p className="err" role="alert">{error}</p>}
    </Dialog>
  );
}

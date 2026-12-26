import { useEffect, useRef, useState } from 'react';
import { api, DriveError, type Device, type Listing, type Me, type Restored, type Version, versionURL } from './api';
import { names, rich, t } from './i18n';
import { bytes, moment, validName } from './format';
import { AppsIcon, ChevronRight, Download, Folder, HandHelping, House, PlaceIcon } from './icons';
import { appOfPath } from './appfiles';
import { folderRules, OLDER_DAYS, placeName, takesFiles } from './places';
import { loadShares, useShares } from './shares';
import { CopyField, Dialog } from './ui';
import { codeText, errorText } from './errors';

/** Asks for a name (a new folder, a rename); `onSave` throws a DriveError to show. */
export function NameDialog({ title, label, initial = '', fresh, dots, action, onSave, onClose }: {
  title: string; label: string; initial?: string; /** `initial` is a suggestion for something new: saved as it is, too. */ fresh?: boolean; /** The name may start with a dot (an app's folder). */ dots?: boolean; action: string; onSave: (name: string) => Promise<void>; onClose: () => void;
}) {
  const [value, setValue] = useState(initial);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // The name without its extension is selected, as Finder does.
    const dot = initial.lastIndexOf('.');
    input.current?.setSelectionRange(0, dot > 0 ? dot : initial.length);
  }, [initial]);
  const badName = () => t(dots ? 'errors.bad_name_app' : 'errors.bad_name');
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const name = value.trim();
    if (!validName(name, dots)) {
      setError(badName());
      return;
    }
    if (name === initial && !fresh) { onClose(); return; }
    setSaving(true);
    try {
      await onSave(name);
      onClose();
    } catch (err) {
      setError(err instanceof DriveError && err.code === 'bad_name' ? badName() : errorText(err));
      setSaving(false);
    }
  };
  return (
    <Dialog title={title} onClose={onClose} className="small">
      <form onSubmit={submit}>
        <label className="lbl" htmlFor="name-input">{label}</label>
        <input id="name-input" ref={input} className="input" value={value} maxLength={255} autoComplete="off"
          onChange={event => { setValue(event.target.value); setError(''); }} aria-invalid={!!error}
          aria-describedby={error ? 'name-error' : undefined} />
        {error && <p id="name-error" className="err" role="alert">{error}</p>}
        <div className="dlg-f">
          <span className="grow" />
          <button type="button" className="btn" onClick={onClose}>{t('cancel')}</button>
          <button type="submit" className="btn primary" disabled={saving}>{action}</button>
        </div>
      </form>
    </Dialog>
  );
}

export function ConfirmDialog({ title, text, more, action, onConfirm, onClose }: {
  title: string; text: string; more?: string; action: string; onConfirm: () => Promise<void>; onClose: () => void;
}) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    try {
      await onConfirm();
      onClose();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };
  return (
    <Dialog title={title} onClose={onClose} className="small" footer={<>
      <span className="grow" />
      <button type="button" className="btn" onClick={onClose}>{t('cancel')}</button>
      <button type="button" className="btn danger-solid" onClick={go} disabled={busy}>{action}</button>
    </>}>
      <p>{text}</p>
      {more && <p className="small muted">{more}</p>}
      {error && <p className="err" role="alert">{error}</p>}
    </Dialog>
  );
}

/** What a restore did: back in its place (the one before in the trash, when there was one), or beside what is there. */
export function restoredText(name: string, back: Restored): string {
  const other = back.path.slice(back.path.lastIndexOf('/') + 1);
  return t(other !== name ? 'restoredBeside' : back.replaced ? 'versionRestored' : 'restored', { name, other });
}

/**
 * A file's older versions, newest first: when each was saved and its size, to download or to put back in the file's
 * place (the one there now goes to the trash). Someone who may only look can download.
 */
export function OlderVersionsDialog({ path, change, onRestored, onClose }: {
  path: string; change: boolean; onRestored: (back: Restored) => Promise<void>; onClose: () => void;
}) {
  const [versions, setVersions] = useState<Version[] | null>(null);
  const [failed, setFailed] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [again, setAgain] = useState(0);
  useEffect(() => {
    let live = true;
    api.versions(path).then(answer => { if (live) { setVersions(answer.versions); setFailed(''); } }, err => { if (live) setFailed(errorText(err)); });
    return () => { live = false; };
  }, [path, again]);
  const restore = async (version: Version) => {
    setBusy(version.at);
    setError('');
    try {
      await onRestored(await api.restoreVersion(path, version.at));
      onClose();
    } catch (err) {
      setError(errorText(err));
      // It expired (or went to make room) while the list was open: what is left is read again.
      if (err instanceof DriveError && err.code === 'no_version') setAgain(value => value + 1);
      setBusy('');
    }
  };
  return (
    <Dialog title={t('olderTitle', { name: path.slice(path.lastIndexOf('/') + 1) })} onClose={onClose} className="pick">
      {failed ? <><p className="err" role="alert">{failed}</p>
        <button type="button" className="btn" onClick={() => { setFailed(''); setAgain(value => value + 1); }}>{t('retry')}</button></>
        : !versions ? <p className="muted" aria-busy="true">{t('loading')}</p>
          : <OlderVersionsList path={path} versions={versions} change={change} busy={busy} onRestore={version => void restore(version)} />}
      {error && <p className="err" role="alert">{error}</p>}
    </Dialog>
  );
}

export function OlderVersionsList({ path, versions, change, busy = '', onRestore }: {
  path: string; versions: Version[]; change: boolean; busy?: string; onRestore: (version: Version) => void;
}) {
  if (!versions.length) return <p className="muted">{t('olderNone', { days: OLDER_DAYS })}</p>;
  return <>
    <p className="small muted">{t(change ? 'olderHint' : 'olderHintView')}</p>
    <ul className="vlist">{versions.map(version => (
      <li key={version.at}>
        <span className="grow"><span>{moment(version.modified)}</span><span className="small muted">{bytes(version.size)}</span></span>
        <a className="ib" href={versionURL(path, version.at)} download="" title={t('download')}
          aria-label={t('downloadFrom', { time: moment(version.modified) })}><Download size={18} aria-hidden="true" /></a>
        {change && <button type="button" className="btn" disabled={!!busy} aria-label={t('restoreFrom', { time: moment(version.modified) })}
          onClick={() => onRestore(version)}>{busy === version.at ? t('restoring') : t('restore')}</button>}
      </li>
    ))}</ul>
  </>;
}

/** A folder in the picker: its name, and its path (in Shared with me, the share's). */
interface PickFolder { name: string; path: string }

/**
 * Picks a folder to move or copy into: the places, then their folders. With `apps`, the apps folder too (an app's
 * folder that takes new files). Places the person may only look in aren't offered, and only a folder that takes files
 * can be picked: of what others share, the folders the person can edit.
 */
export function PickFolderDialog({ me, title, action, start, apps = false, onPick, onClose }: {
  me: Me; title: string; action: string; start: string | null; apps?: boolean; onPick: (dir: string) => Promise<void>; onClose: () => void;
}) {
  const [dir, setDir] = useState<string | null>(start);
  const [folders, setFolders] = useState<PickFolder[] | null>(null);
  // What the open folder's listing said: an app's folder that takes files or not, a folder the person may only look in.
  const [listed, setListed] = useState<Listing | null>(null);
  const appsTop = apps && me.apps_root ? `/${me.apps_root}` : '';
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const shares = useShares();
  const withMe = me.places.find(entry => entry.kind === 'with-me');
  const withMeTop = withMe ? `/${withMe.root}` : '';
  const editable = (shares?.with_me ?? []).filter(item => item.kind === 'folder' && item.level === 'edit' && item.state === 'served');
  useEffect(() => { loadShares().catch(() => { /* Then they aren't offered. */ }); }, []);
  useEffect(() => {
    setError('');
    if (dir === null || dir === withMeTop) return;
    let live = true;
    setFolders(null);
    setListed(null);
    api.list(dir).then(listing => {
      if (!live) return;
      // At the apps folder's top: the apps that take files; in an app: the folders.
      setFolders(listing.entries.filter(entry => entry.dir && (dir !== appsTop || entry.write)).map(entry => ({ name: entry.name, path: `${dir.replace(/\/$/, '')}/${entry.name}` })));
      setListed(listing);
    }, err => { if (live) { setError(errorText(err)); setFolders([]); } });
    return () => { live = false; };
  }, [dir, appsTop, withMeTop]);
  const parts = dir ? dir.split('/').filter(Boolean) : [];
  const place = me.places.find(entry => entry.root === parts[0]);
  const inApps = !!me.apps_root && parts[0] === me.apps_root;
  const inWithMe = !!withMe && parts[0] === withMe.root;
  const atWithMe = inWithMe && parts.length === 1;
  const rules = folderRules(place, dir ?? '', listed?.write);
  const shown: PickFolder[] | null = atWithMe ? editable : folders;
  const takes = !atWithMe && !!listed && dir !== appsTop && (listed.app ? listed.app.upload : rules.change);
  const go = async () => {
    if (!dir) return;
    setBusy(true);
    setError('');
    try {
      await onPick(dir);
      onClose();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };
  return (
    <Dialog title={title} onClose={onClose} className="pick" footer={<>
      <span className="grow" />
      <button type="button" className="btn" onClick={onClose}>{t('cancel')}</button>
      <button type="button" className="btn primary" onClick={go} disabled={!dir || busy || !takes || shown === null}>{action}</button>
    </>}>
      <nav className="crumbs small" aria-label={t('folder')}>
        <button type="button" className="lnkb" onClick={() => setDir(null)}>{t('drive')}</button>
        {parts.map((part, index) => inWithMe && index === 1 ? null : (
          <span key={index} className="crumb">
            <ChevronRight size={14} aria-hidden="true" />
            <button type="button" className="lnkb" onClick={() => setDir(`/${parts.slice(0, index + 1).join('/')}`)}>
              {index === 0 ? (inApps ? t('apps') : placeName(place?.kind, place?.name ?? part)) : part}
            </button>
          </span>
        ))}
      </nav>
      <ul className="picklist">
        {dir === null && me.places.filter(takesFiles).map(entry => (
          <li key={entry.root}><button type="button" onClick={() => setDir(`/${entry.root}`)}>
            {entry.kind === 'home' ? <House size={18} aria-hidden="true" /> : <PlaceIcon icon={entry.icon} />}
            <span>{placeName(entry.kind, entry.name)}</span><ChevronRight size={16} aria-hidden="true" />
          </button></li>
        ))}
        {dir === null && !!editable.length && (
          <li><button type="button" onClick={() => setDir(withMeTop)}>
            <HandHelping size={18} aria-hidden="true" /><span>{t('withMe')}</span><ChevronRight size={16} aria-hidden="true" />
          </button></li>
        )}
        {dir === null && appsTop && (
          <li><button type="button" onClick={() => setDir(appsTop)}>
            <AppsIcon /><span>{t('apps')}</span><ChevronRight size={16} aria-hidden="true" />
          </button></li>
        )}
        {dir !== null && shown === null && <li className="muted pad">{t('loading')}</li>}
        {dir !== null && shown?.map(entry => (
          <li key={entry.path}><button type="button" onClick={() => setDir(entry.path)}>
            <Folder size={18} aria-hidden="true" /><span>{entry.name}</span><ChevronRight size={16} aria-hidden="true" />
          </button></li>
        ))}
      </ul>
      {atWithMe && <p className="small muted">{codeText('pick_folder')}</p>}
      {dir !== null && folders !== null && !takes && !error && appOfPath(me, dir) && <p className="small muted">{t('appFolderTakesNone')}</p>}
      {dir !== null && folders !== null && !takes && !error && !inApps && !atWithMe && rules.refusal && <p className="small muted">{codeText(rules.refusal)}</p>}
      {error && <p className="err" role="alert">{error}</p>}
    </Dialog>
  );
}

/** The way to an older version on Windows, for a computer that has Drive as a drive. */
const windowsVersions = (me: Me, system: System) => system === 'windows' && me.places.some(place => place.versions);

type System = 'windows' | 'mac' | 'linux' | 'phone';

function guessSystem(): System {
  const agent = navigator.userAgent;
  if (/iPhone|iPad|Android/i.test(agent) || (/Mac/i.test(agent) && navigator.maxTouchPoints > 1)) return 'phone';
  if (/Mac/i.test(agent)) return 'mac';
  if (/Windows/i.test(agent)) return 'windows';
  return 'linux';
}

/** Connect your computer: the address for each system and a password for the device. */
export function ConnectDialog({ me, onClose }: { me: Me; onClose: () => void }) {
  const [system, setSystem] = useState<System>(guessSystem);
  const [deviceName, setDeviceName] = useState('');
  const [made, setMade] = useState<{ device: Device; password: string } | null>(null);
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { api.devices().then(answer => setDevices(answer.devices), () => setDevices(null)); }, [made]);
  const make = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!deviceName.trim()) return;
    setBusy(true);
    setError('');
    try {
      setMade(await api.newDevice(deviceName.trim()));
      setDeviceName('');
    } catch (err) {
      const code = err instanceof DriveError ? err.code : '';
      setError(code === 'too_many' ? t('tooMany') : code === 'not_ready' ? t('notReady') : errorText(err));
    } finally {
      setBusy(false);
    }
  };
  // The Files app on a phone lists the box's folders once it is connected: it takes the server alone.
  const address = system === 'phone' ? `smb://${me.connect.domain}` : system === 'windows' ? me.connect.windows : me.connect.smb;
  const addressLabel = system === 'mac' || system === 'phone' ? t('serverAddress') : t('folderAddress');
  const tabs: System[] = ['windows', 'mac', 'linux', 'phone'];
  const keys = `${me.dashboard.replace(/\/$/, '')}/settings/keys`;
  return (
    <Dialog title={t('connect')} onClose={onClose} className="conn">
      <p className="muted small">{t('connectIntro')}</p>
      <div className="seg" role="tablist" aria-label={t('connect')}>
        {tabs.map(tab => (
          <button key={tab} type="button" role="tab" aria-selected={system === tab} className={system === tab ? 'on' : ''}
            onClick={() => setSystem(tab)}>{t(tab)}</button>
        ))}
      </div>
      <ol className="steps">
        <li>
          {system === 'mac' && <div>{t('finder', { box: me.site_name || me.connect.domain })}</div>}
          {system === 'windows' && <div>{t('explorer')}</div>}
          <div>{rich(`${system === 'windows' ? 'win' : system}Step1`)}</div>
        </li>
        <li>
          <div>{addressLabel}</div>
          <CopyField value={address} label={addressLabel} />
        </li>
        <li>
          <div>{t('signInWith')}</div>
          {made ? (
            <div className="made" role="status">
              <div className="small">{rich('madeFor', { name: made.device.name })}</div>
              <CopyField value={made.device.login} label={t('userName')} />
              <CopyField value={made.password} label={t('password')} />
              <div className="small muted">{rich('removeIn', {}, text => <a className="lnk" href={keys}>{text}</a>)}</div>
            </div>
          ) : (
            <form className="mk" onSubmit={make}>
              <label className="lbl" htmlFor="device-name">{t('deviceName')}</label>
              <div className="row">
                <input id="device-name" className="input" value={deviceName} maxLength={64} autoComplete="off"
                  placeholder={t('deviceNamePlaceholder')} onChange={event => setDeviceName(event.target.value)} />
                <button type="submit" className="btn primary" disabled={busy || !deviceName.trim()}>{t('makePassword')}</button>
              </div>
              {error && <p className="err" role="alert">{error}</p>}
              {!!devices?.length && <p className="small muted">{t('yourDevices', { count: devices.length })} {names(devices.map(device => device.name))}.</p>}
            </form>
          )}
        </li>
      </ol>
      {windowsVersions(me, system) && <p className="small muted conn-older">{rich('winVersions')}</p>}
      {system === 'mac' && me.connect.time_machine && <p className="small">{t('timeMachine', { box: me.site_name || me.connect.domain })}</p>}
      {system !== 'phone' && <div className="dav">
        <span className="small muted">{t('webdavHint')}</span>
        <CopyField value={me.connect.webdav} label="WebDAV" />
      </div>}
      <p className="small sync"><strong>{t('syncTitle')}</strong> {t('syncHint')}</p>
    </Dialog>
  );
}

import { useCallback, useEffect, useState } from 'react';
import { api, DriveError, versionURL, type Entry, type Place, type Version } from './api';
import { t } from './i18n';
import { bytes, kindOf, moment, when } from './format';
import { ChevronLeft, ChevronRight, Download, Ellipsis, Eye, FolderOpen, History, KindIcon, RotateCcw } from './icons';
import { Menu } from './ui';
import { folderRules, placeName } from './places';
import { errorText } from './errors';
import { restoredText } from './dialogs';
import { baseName, filesURL, itemCount, joinPath, olderURL, parentOf, sorted, type Route, type ViewProps } from './views';

/** The folder now, to say what of an older version is no longer there: null while (or when) that isn't known. */
interface Now { names: Set<string>; write?: boolean }

/** What is in a folder at an earlier time: nothing in it changes; each item can be downloaded or brought back. */
export function OlderList({ entries, now, change, phone, busy = '', path, at, onOpen, onRestore, onMenu }: {
  entries: Entry[]; now: Now | null; change: boolean; phone: boolean; busy?: string; path: string; at: string;
  onOpen: (entry: Entry) => void; onRestore: (entry: Entry) => void; onMenu: (anchor: HTMLElement, entry: Entry) => void;
}) {
  if (!entries.length) {
    return <div className="empty"><FolderOpen size={40} aria-hidden="true" /><h2 className="h">{t('olderEmpty')}</h2></div>;
  }
  const url = (entry: Entry) => versionURL(joinPath(path, entry.name), at);
  const gone = (entry: Entry) => now && !now.names.has(entry.name) ? <span className="small muted">{t('notThereNow')}</span> : null;
  const size = (entry: Entry) => entry.dir ? itemCount(entry) : bytes(entry.size);
  if (phone) {
    return <ul className="prows">{entries.map(entry => {
      const inside = <><KindIcon kind={kindOf(entry.name, entry.dir)} size={22} />
        <span className="grow"><span className="nm">{entry.name}</span>
          <span className="small muted">{entry.dir ? size(entry) : `${when(entry.modified)}, ${size(entry)}`}</span>{gone(entry)}</span></>;
      return <li key={entry.name}>
        {entry.dir ? <button type="button" className="prow-main" onClick={() => onOpen(entry)}>{inside}<ChevronRight size={18} className="muted" aria-hidden="true" /></button>
          : <a className="prow-main" href={url(entry)} download="">{inside}</a>}
        <button type="button" className="ib" disabled={busy === entry.name} aria-label={t('actions', { name: entry.name })} aria-haspopup="menu"
          onClick={event => onMenu(event.currentTarget, entry)}><Ellipsis size={18} /></button></li>;
    })}</ul>;
  }
  return <table className="ftable">
    <thead><tr><th>{t('name')}</th><th className="c-when">{t('changed')}</th><th className="r c-size">{t('size')}</th>
      <th><span className="sr">{t('actionsColumn')}</span></th></tr></thead>
    <tbody>{entries.map(entry => {
      const inside = <><KindIcon kind={kindOf(entry.name, entry.dir)} /><span className="nmw"><span className="nm">{entry.name}</span>{gone(entry)}</span></>;
      return <tr key={entry.name}>
        <td>{entry.dir ? <button type="button" className="fn" onClick={() => onOpen(entry)}>{inside}</button>
          : <a className="fn" href={url(entry)} download="">{inside}</a>}</td>
        <td className="muted c-when">{when(entry.modified)}</td>
        <td className="r muted num c-size">{size(entry)}</td>
        <td className="r nowrap">
          {change && <button type="button" className="btn ghost" disabled={!!busy} aria-label={`${t('restore')}: ${entry.name}`} onClick={() => onRestore(entry)}>
            <RotateCcw size={16} aria-hidden="true" />{t(busy === entry.name ? 'restoring' : 'restore')}</button>}
          <a className="ib" href={url(entry)} download="" title={t(entry.dir ? 'downloadZip' : 'download')}
            aria-label={`${t(entry.dir ? 'downloadZip' : 'download')}: ${entry.name}`}><Download size={16} aria-hidden="true" /></a>
        </td>
      </tr>;
    })}</tbody>
  </table>;
}

/** The times a folder can be seen at: a list to pick from, and one step earlier or later. */
export function OlderTimes({ versions, at, onPick }: { versions: Version[]; at: string; onPick: (at: string) => void }) {
  const index = versions.findIndex(version => version.at === at);
  // (aria-disabled, not disabled: at the last step the button would lose the keyboard's focus.)
  const step = (to: number, label: string, icon: React.ReactNode) => (
    <button type="button" className="ib" title={label} aria-label={label} aria-disabled={!versions[to]}
      onClick={() => { if (versions[to]) onPick(versions[to].at); }}>{icon}</button>
  );
  if (!versions.length) return null;
  return <div className="times">
    {step(index + 1, t('earlier'), <ChevronLeft size={20} aria-hidden="true" />)}
    <select className="input" aria-label={t('asItWasOn')} value={at} onChange={event => onPick(event.target.value)}>
      {versions.map(version => <option key={version.at} value={version.at}>{moment(version.time)}</option>)}
    </select>
    {step(index - 1, t('later'), <ChevronRight size={20} aria-hidden="true" />)}
    <span className="sr" role="status">{versions[index] ? moment(versions[index].time) : ''}</span>
  </div>;
}

/** The way to a folder as it was: each folder above it at the same time, but one that is only several others together. */
export function OlderCrumbs({ path, at, place, go }: { path: string; at?: string; place?: Place; go: (route: Route) => void }) {
  const parts = path.split('/').filter(Boolean);
  return <nav className="crumbs" aria-label={t('folder')}>
    {parts.map((part, index) => {
      const label = index === 0 ? placeName(place?.kind, place?.name ?? part) : part;
      const to = `/${parts.slice(0, index + 1).join('/')}`;
      const now = index === 0 && !!place?.parts?.length;
      return <span key={index} className="crumb">
        {index > 0 && <ChevronRight size={16} className="muted" aria-hidden="true" />}
        {index === parts.length - 1 ? <h1 className="h" aria-current="page">{label}</h1>
          : <a className="muted" href={now ? filesURL(to) : olderURL(to, at)}
            onClick={event => { event.preventDefault(); go(now ? { view: 'files', path: to } : { view: 'older', path: to, at }); }}>{label}</a>}
      </span>;
    })}
  </nav>;
}

/** See as it was: a folder at an earlier time, to look at, download from and bring things back from. */
export function OlderView({ me, phone, go, toast, tick, onChanged, path, at }: ViewProps & { path: string; at?: string }) {
  const [versions, setVersions] = useState<Version[] | null>(null);
  const [shown, setShown] = useState<{ at: string; entries: Entry[] } | null>(null);
  const [now, setNow] = useState<Now | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [again, setAgain] = useState(0);
  const [menu, setMenu] = useState<{ anchor: HTMLElement; entry: Entry } | null>(null);
  const place = me.places.find(entry => entry.root === path.split('/')[1]);
  const change = folderRules(place, path, now?.write).change;
  // One that is gone (or none asked for): the newest there is.
  const time = versions?.find(version => version.at === at) ?? versions?.[0];

  useEffect(() => {
    let live = true;
    api.versions(path).then(answer => { if (live) setVersions(answer.versions); }, err => { if (live) setError(errorText(err)); });
    return () => { live = false; };
  }, [path, again]);
  useEffect(() => {
    if (!time) return;
    let live = true;
    api.versionFiles(path, time.at).then(answer => {
      if (!live) return;
      setShown({ at: time.at, entries: sorted(answer.entries, { by: 'name', up: true }) });
      setError('');
    }, err => { if (live) setError(errorText(err)); });
    return () => { live = false; };
  }, [path, time?.at, again]);
  const readNow = useCallback(async () => {
    try {
      const answer = await api.list(path);
      setNow({ names: new Set(answer.entries.map(entry => entry.name)), write: answer.write });
    } catch (err) {
      setNow(err instanceof DriveError && err.code === 'not_found' ? { names: new Set() } : null);
    }
  }, [path]);
  useEffect(() => { void readNow(); }, [readNow, tick]);

  const restore = async (entry: Entry) => {
    if (!shown || busy) return;
    setBusy(entry.name);
    try {
      const back = await api.restoreVersion(joinPath(path, entry.name), shown.at);
      toast(restoredText(entry.name, back), {
        label: t('showInFolder'), run: () => go({ view: 'files', path: parentOf(back.path), select: baseName(back.path) }),
      });
      await readNow();
      onChanged?.();
    } catch (err) {
      toast(errorText(err));
    } finally {
      setBusy('');
    }
  };
  const open = (entry: Entry) => { if (shown) go({ view: 'older', path: joinPath(path, entry.name), at: shown.at }); };
  const crumbs = <OlderCrumbs path={path} at={time?.at} place={place} go={go} />;
  const times = <OlderTimes versions={versions ?? []} at={time?.at ?? ''} onPick={next => go({ view: 'older', path, at: next }, true)} />;
  const back = <button type="button" className="btn" onClick={() => go({ view: 'files', path })}>{t('backToNow')}</button>;

  return (
    <main className="dmain">
      {phone ? <><div className="ptitle"><div className="grow">{crumbs}</div>{back}</div>{times}</> : <div className="tbar">{crumbs}<div className="tbar-r">{times}{back}</div></div>}
      <div className="members small muted">
        <span className="state"><Eye size={14} aria-hidden="true" />{t(change ? 'asItWasHint' : 'asItWasHintView')}</span>
      </div>
      {error ? <div className="pad"><p className="err" role="alert">{error}</p>
        <button type="button" className="btn" onClick={() => { setError(''); setAgain(value => value + 1); }}>{t('retry')}</button></div>
        : versions && !versions.length ? <div className="empty"><History size={40} aria-hidden="true" /><h2 className="h">{t('olderNoneFolder')}</h2>
          <p className="muted">{t('olderNoneFolderHint')}</p></div>
          : !shown ? <p className="muted pad" aria-busy="true">{t('loading')}</p>
            : <div aria-busy={shown.at !== time?.at}>
              <OlderList entries={shown.entries} now={now} change={change} phone={phone} busy={busy} path={path} at={shown.at}
                onOpen={open} onRestore={entry => void restore(entry)} onMenu={(anchor, entry) => setMenu({ anchor, entry })} /></div>}
      {menu && shown && <Menu anchor={menu.anchor} label={t('actions', { name: menu.entry.name })} onClose={() => setMenu(null)} items={[
        ...(change ? [{ label: t('restore'), icon: <RotateCcw size={16} />, onSelect: () => void restore(menu.entry) }] : []),
        { label: t(menu.entry.dir ? 'downloadZip' : 'download'), icon: <Download size={16} />, href: versionURL(joinPath(path, menu.entry.name), shown.at), download: true },
      ]} />}
    </main>
  );
}

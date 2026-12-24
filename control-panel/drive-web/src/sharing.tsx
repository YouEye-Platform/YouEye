import { useEffect, useId, useState } from 'react';
import { api, type MyShare, type SharePerson, type ShareLevel, type Shares } from './api';
import { t } from './i18n';
import { TriangleAlert, UserRound } from './icons';
import { ConfirmDialog } from './dialogs';
import { higher, loadShares, rank, reach, shareAt } from './shares';
import { Dialog, Initial } from './ui';
import { codeText, errorText } from './errors';

// Sharing from the person's Home: the badge on a shared item, Share… and Stop sharing.

/** On a shared item in Home: how many people see it; their names on hover. */
export function SharedBadge({ share, people }: { share: MyShare; people: SharePerson[] }) {
  const who = reach(share, people);
  const text = t('sharedToLine', { people: who.names });
  return <span className="badge small muted" title={text}><UserRound size={14} aria-hidden="true" />
    <span className="num" aria-hidden="true">{who.count}</span><span className="sr">{text}</span></span>;
}

/** On what has the name of something that was shared: it isn't, and the way to share it with the same people. */
export function SharingEnded({ name, onAgain }: { name: string; onAgain: () => void }) {
  const id = useId();
  return <span className="links small ended"><span className="state"><TriangleAlert size={14} aria-hidden="true" />{t('noLongerShared')}</span>
    <button type="button" id={id} aria-labelledby={`${id} ${id}-name`} className="lnkb lnk" onClick={onAgain}>{t('shareAgain')}</button>
    <span id={`${id}-name`} hidden>{name}</span></span>;
}

const levels: ShareLevel[] = ['none', 'view', 'edit'];
const levelText = (level: ShareLevel) => t(level === 'none' ? 'noAccess' : level === 'view' ? 'canView' : 'canEdit');

/** Everyone at home, then each person: who may do what. Nobody is shown with less than everyone has. */
export function ShareLevels({ people, everyone, own, onEveryone, onPerson }: {
  people: SharePerson[];
  everyone: ShareLevel;
  own: Record<string, ShareLevel>;
  onEveryone: (level: ShareLevel) => void;
  onPerson: (id: string, level: ShareLevel) => void;
}) {
  const id = useId();
  return (
    <ul className="share-rows">
      <li>
        <label htmlFor={`${id}-everyone`}><span className="grow"><span>{t('everyone')}</span>
          <span className="small muted">{t('everyoneHint')}</span></span></label>
        <select id={`${id}-everyone`} className="input" value={everyone} onChange={event => onEveryone(event.target.value as ShareLevel)}>
          {levels.map(level => <option key={level} value={level}>{levelText(level)}</option>)}
        </select>
      </li>
      {people.map(person => (
        <li key={person.id}>
          <label htmlFor={`${id}-${person.id}`}><Initial name={person.name} /><span className="grow">{person.name}</span></label>
          <select id={`${id}-${person.id}`} className="input" value={higher(own[person.id], everyone)} onChange={event => onPerson(person.id, event.target.value as ShareLevel)}>
            {levels.map(level => <option key={level} value={level} disabled={rank[level] < rank[everyone]}>{levelText(level)}</option>)}
          </select>
        </li>
      ))}
    </ul>
  );
}

/** Asks before a share ends, and says who loses access. */
export function StopSharingDialog({ share, people, onStopped, onClose }: { share: MyShare; people: SharePerson[]; onStopped: () => void; onClose: () => void }) {
  const who = reach(share, people);
  const seen = share.state === 'served' && who.count > 0;
  return (
    <ConfirmDialog title={t('stopSharing')} action={t('stopSharing')} onClose={onClose}
      text={seen ? t('stopSharingConfirm', { name: share.name, people: who.names })
        : t('stopSharingUnseen', { name: share.name })}
      onConfirm={async () => {
        await api.stopSharing(share.id);
        await loadShares().catch(() => {});
        onStopped();
      }} />
  );
}

/** What the dialog starts from: the item's share, or an earlier one whose item was replaced (Share again). */
export interface ShareAsk { path: string; name: string; again?: MyShare }

/** Share…: who at home sees an item of the person's Home, and what they may do. */
export function ShareDialog({ ask, onDone, onClose }: { ask: ShareAsk; onDone: (text: string) => void; onClose: () => void }) {
  // Read when it opens: what is shown and changed is what is so now.
  const [shares, setShares] = useState<Shares | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    loadShares().then(answer => { if (live) setShares(answer); }, err => { if (live) setError(errorText(err)); });
    return () => { live = false; };
  }, []);
  if (!shares) {
    return <Dialog title={t('shareTitle', { name: ask.name })} onClose={onClose}>
      {error ? <p className="err" role="alert">{error}</p> : <p className="muted">{t('loading')}</p>}
    </Dialog>;
  }
  return <ShareForm ask={ask} shares={shares} onDone={onDone} onClose={onClose} />;
}

export function ShareForm({ ask, shares, onDone, onClose }: { ask: ShareAsk; shares: Shares; onDone: (text: string) => void; onClose: () => void }) {
  const share = shareAt(shares, ask.path);
  const from = share ?? ask.again;
  const [everyone, setEveryone] = useState<ShareLevel>(from?.everyone ?? 'none');
  const [own, setOwn] = useState<Record<string, ShareLevel>>(() => Object.fromEntries((from?.people ?? []).map(person => [person.id, person.level ?? 'view'])));
  const [stopping, setStopping] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const nobody = everyone === 'none' && Object.values(own).every(level => level === 'none');
  const save = async () => {
    if (nobody) {
      if (share) setStopping(true);
      else setError(codeText('no_one'));
      return;
    }
    setBusy(true);
    setError('');
    try {
      const made = await api.share(ask.path, everyone, own);
      // An earlier share of a file that was here, which this one takes the place of.
      const stale = shares.mine.filter(other => other.id !== made.id && other.path === ask.path && other.state === 'not_found');
      await Promise.all(stale.map(other => api.stopSharing(other.id).catch(() => {})));
      await loadShares().catch(() => {});
      onDone(t('sharedToToast', { name: made.name, people: reach(made, shares.people).names }));
      onClose();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };
  if (stopping && share) {
    return <StopSharingDialog share={share} people={shares.people} onClose={onClose} onStopped={() => onDone(t('sharingStopped', { name: share.name }))} />;
  }
  if (!shares.people.length) {
    return <Dialog title={t('shareTitle', { name: ask.name })} onClose={onClose} footer={<><span className="grow" />
      <button type="button" className="btn" onClick={onClose}>{t('close')}</button></>}><p>{t('shareAlone')}</p></Dialog>;
  }
  return (
    <Dialog title={t('shareTitle', { name: ask.name })} onClose={onClose} className="share" footer={<>
      {share && <button type="button" className="btn ghost danger" onClick={() => setStopping(true)}>{t('stopSharing')}</button>}
      <span className="grow" />
      <button type="button" className="btn" onClick={onClose}>{t('cancel')}</button>
      <button type="button" className="btn primary" onClick={() => void save()} disabled={busy || nobody && !share}>{t(share ? 'save' : 'share')}</button>
    </>}>
      <ShareLevels people={shares.people} everyone={everyone} own={own}
        onEveryone={level => { setEveryone(level); setError(''); }} onPerson={(id, level) => { setOwn(current => ({ ...current, [id]: level })); setError(''); }} />
      <p className="small muted">{t('shareHint')}</p>
      {error && <p className="err" role="alert">{error}</p>}
    </Dialog>
  );
}

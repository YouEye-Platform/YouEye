import { useCallback, useEffect, useState } from 'react';
import { api, downloadURL, firstError, type Entry, type MyShare, type SharedItem } from './api';
import { names, t } from './i18n';
import { kindOf, when } from './format';
import {
  ChevronRight, Copy, Download, Ellipsis, Eye, FolderOpen, HandHelping, House, KindIcon, Pencil, TriangleAlert, Upload, UserRoundPlus, UserRoundX,
} from './icons';
import type { MediaFile } from './media';
import { Initial, Menu, Tabs, type MenuItem } from './ui';
import { StarMark, useStars } from './stars';
import { PickFolderDialog, ConfirmDialog } from './dialogs';
import { placeName } from './places';
import { endedCount, loadShares, useShares } from './shares';
import { ShareDialog, StopSharingDialog, type ShareAsk } from './sharing';
import { errorText } from './errors';
import { enqueue } from './upload';
import { baseName, openItems, parentOf, starItem, Title, useViewer, type StarChoice, type ViewProps } from './views';

export type SharedTab = 'with-me' | 'by-me';

/** A shared file as a folder's list has it, for the viewer and the player. */
export function entryOf(item: SharedItem): Entry {
  return { name: item.name, dir: item.kind === 'folder', size: item.size, modified: item.modified ?? item.changed, items: item.items, thumb: item.thumb };
}

function LevelText({ level }: { level: SharedItem['level'] }) {
  return <span className="state">{level === 'view' ? <Eye size={14} aria-hidden="true" /> : <Pencil size={14} aria-hidden="true" />}
    {t(level === 'view' ? 'viewOnly' : 'canEdit')}</span>;
}

const Unavailable = () => <span className="state small"><TriangleAlert size={14} aria-hidden="true" />{t('unavailable')}</span>;

/** With me: what others share, whose it is, what the person may do with it, and since when. */
export function WithMeList({ items, phone, menuItem, starred, onOpen, onMenu }: {
  items: SharedItem[]; phone: boolean; starred?: (path: string) => boolean; menuItem?: SharedItem | null; onOpen: (item: SharedItem) => void; onMenu: (anchor: HTMLElement, item: SharedItem) => void;
}) {
  if (!items.length) {
    return <div className="empty"><HandHelping size={40} aria-hidden="true" /><h2 className="h">{t('withMeNone')}</h2>
      <p className="muted">{t('shareHow')}</p></div>;
  }
  const gone = (item: SharedItem) => item.state === 'unavailable';
  const name = (item: SharedItem) => <span className="nmr"><span className="nm">{item.name}</span>{starred?.(item.path) && <StarMark />}</span>;
  if (phone) {
    return <ul className="prows">{items.map(item => (
      <li key={item.id}><button type="button" className="prow-main" disabled={gone(item)} onClick={() => onOpen(item)}>
        <KindIcon kind={kindOf(item.name, item.kind === 'folder')} size={22} />
        <span className="grow">{name(item)}
          {gone(item) && <Unavailable />}
          <span className="small muted">{t('sharedByLine', { owner: item.owner.name })}</span>
          <span className="small muted people"><LevelText level={item.level} /><span>{when(item.changed)}</span></span></span>
        {item.kind === 'folder' && !gone(item) && <ChevronRight size={18} className="muted" aria-hidden="true" />}</button>
        {!gone(item) && <button type="button" className="ib" aria-label={t('actions', { name: item.name })} aria-haspopup="menu"
          onClick={event => onMenu(event.currentTarget, item)}><Ellipsis size={18} /></button>}</li>
    ))}</ul>;
  }
  return <table className="ftable tall">
    <thead><tr><th>{t('name')}</th><th>{t('sharedBy')}</th><th>{t('youCan')}</th><th className="c-when">{t('sharedOn')}</th>
      <th className="act"><span className="sr">{t('actionsColumn')}</span></th></tr></thead>
    <tbody>{items.map(item => (
      <tr key={item.id} className={menuItem === item ? 'sel' : ''}>
        <td><button type="button" className="fn" disabled={gone(item)} onClick={() => onOpen(item)}>
          <KindIcon kind={kindOf(item.name, item.kind === 'folder')} /><span className="nmw">{name(item)}{gone(item) && <Unavailable />}</span></button></td>
        <td><span className="who"><Initial name={item.owner.name} small />{item.owner.name}</span></td>
        <td className="muted"><LevelText level={item.level} /></td>
        <td className="muted c-when">{when(item.changed)}</td>
        <td className="act">{!gone(item) && <button type="button" className={`ib${menuItem === item ? ' on' : ''}`} aria-label={t('actions', { name: item.name })} aria-haspopup="menu"
          onClick={event => onMenu(event.currentTarget, item)}><Ellipsis size={18} /></button>}</td>
      </tr>
    ))}</tbody>
  </table>;
}

/** Who a share of the person's is open to: everyone, and those with more than everyone has. */
function PeopleOf({ share }: { share: MyShare }) {
  const view = share.people.filter(person => person.level !== 'edit' && share.everyone === 'none');
  const edit = share.people.filter(person => person.level === 'edit' && share.everyone !== 'edit');
  return <>
    {share.everyone !== 'none' && <span>{t(share.everyone === 'edit' ? 'peopleEdit' : 'peopleView', { people: t('everyone') })}</span>}
    {!!edit.length && <span>{t('peopleEdit', { people: names(edit.map(person => person.name)) })}</span>}
    {!!view.length && <span>{t('peopleView', { people: names(view.map(person => person.name)) })}</span>}
  </>;
}

/** What is wrong with a share of the person's, and what they can do about it ('' while it is served). */
export function shareTrouble(share: MyShare): { text: string; again: boolean } | null {
  if (share.state === 'twice') return { text: t('shareTwice'), again: true };
  if (share.state === 'unavailable') return { text: t('unavailable'), again: false };
  if (share.state !== 'not_found') return null;
  return share.replaced ? { text: t('shareReplaced'), again: true } : { text: t('shareNotFound'), again: false };
}

/** By me: what the person shares, with whom, and what is wrong when nobody can open it. */
export function ByMeList({ items, phone, folderOf, menuItem, onOpen, onMenu, onAgain, onStop }: {
  items: MyShare[]; phone: boolean; folderOf: (share: MyShare) => string; menuItem?: MyShare | null;
  onOpen: (share: MyShare) => void; onMenu: (anchor: HTMLElement, share: MyShare) => void; onAgain: (share: MyShare) => void; onStop: (share: MyShare) => void;
}) {
  if (!items.length) {
    return <div className="empty"><UserRoundPlus size={40} aria-hidden="true" /><h2 className="h">{t('byMeNone')}</h2>
      <p className="muted">{t('shareHow')}</p></div>;
  }
  const state = (share: MyShare) => {
    const trouble = shareTrouble(share);
    return trouble && <span className="state small"><TriangleAlert size={14} aria-hidden="true" />{trouble.text}</span>;
  };
  // A share nobody can open shows its way out in the row, not in a menu.
  const ways = (share: MyShare) => {
    const trouble = shareTrouble(share);
    return trouble && <span className="links small">
      {trouble.again && <button type="button" className="lnkb lnk" onClick={() => onAgain(share)}>{t('shareAgain')}</button>}
      <button type="button" className="lnkb lnk" onClick={() => onStop(share)}>{t('stopSharing')}</button></span>;
  };
  const icon = (share: MyShare, size?: number) => <KindIcon kind={kindOf(share.name, share.kind === 'folder')} size={size} />;
  if (phone) {
    return <ul className="prows">{items.map(share => (
      <li key={share.id}>
        <div className="grow prow-stack">
          <button type="button" className="prow-main" disabled={share.state !== 'served'} onClick={() => onOpen(share)}>{icon(share, 22)}
            <span className="grow"><span className="nm">{share.name}</span>{state(share)}
              <span className="small muted people-list"><PeopleOf share={share} /></span>
              <span className="small muted">{when(share.changed)}, {folderOf(share)}</span></span></button>
          {ways(share)}
        </div>
        {!shareTrouble(share) && <button type="button" className="ib" aria-label={t('actions', { name: share.name })} aria-haspopup="menu"
          onClick={event => onMenu(event.currentTarget, share)}><Ellipsis size={18} /></button>}</li>
    ))}</ul>;
  }
  return <table className="ftable tall">
    <thead><tr><th>{t('name')}</th><th>{t('sharedTo')}</th><th>{t('folder')}</th><th className="c-when">{t('sharedOn')}</th>
      <th className="act"><span className="sr">{t('actionsColumn')}</span></th></tr></thead>
    <tbody>{items.map(share => (
      <tr key={share.id} className={menuItem === share ? 'sel' : ''}>
        <td><span className="nmw"><button type="button" className="fn" disabled={share.state !== 'served'} onClick={() => onOpen(share)}>{icon(share)}
          <span className="nmw"><span className="nm">{share.name}</span>{state(share)}</span></button>{ways(share)}</span></td>
        <td><span className="people"><PeopleOf share={share} /></span></td>
        <td className="muted">{folderOf(share)}</td>
        <td className="muted c-when">{when(share.changed)}</td>
        <td className="act">{!shareTrouble(share) && <button type="button" className={`ib${menuItem === share ? ' on' : ''}`} aria-label={t('actions', { name: share.name })} aria-haspopup="menu"
          onClick={event => onMenu(event.currentTarget, share)}><Ellipsis size={18} /></button>}</td>
      </tr>
    ))}</tbody>
  </table>;
}

/** The menu of something shared with the person: nothing that changes it while they may only look. */
export function sharedMenu(item: SharedItem, { open, openWith = [], replace, star, saveToHome, copy }: {
  /** What it says of the apps that open the file (openItems). */
  openWith?: MenuItem[];
  star?: StarChoice;
  open: (item: SharedItem) => void; replace: (item: SharedItem) => void;
  /** Undefined while the person has no Home. */
  saveToHome?: (item: SharedItem) => void;
  copy: (item: SharedItem) => void;
}): Array<MenuItem | 'separator'> {
  const folder = item.kind === 'folder';
  return [
    ...(folder ? [{ label: t('open'), icon: <FolderOpen size={16} />, onSelect: () => open(item) }] : openWith),
    ...starItem(star),
    { label: folder ? t('downloadZip') : t('download'), icon: <Download size={16} />, href: downloadURL(item.path), download: true },
    ...(!folder && item.level === 'edit' ? [{ label: t('replaceFile'), icon: <Upload size={16} />, onSelect: () => replace(item) }] : []),
    'separator',
    ...(saveToHome ? [{ label: t('saveToHome'), icon: <House size={16} />, onSelect: () => saveToHome(item) }] : []),
    { label: t('copyTo'), icon: <Copy size={16} />, onSelect: () => copy(item) },
  ];
}

/** Picks a file on this device; `accept` keeps the picker to the same kind. */
function pickFile(accept: string, onFile: (file: File) => void) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = accept;
  input.onchange = () => { if (input.files?.[0]) onFile(input.files[0]); };
  input.click();
}

type Asked =
  | { kind: 'replace'; item: SharedItem; file: File }
  | { kind: 'copy'; item: SharedItem }
  | { kind: 'share'; ask: ShareAsk }
  | { kind: 'stop'; share: MyShare }
  | null;

/** Shared with me: what others share with the person, and what the person shares. */
export function SharedView({ me, phone, go, toast, tick, files, tab }: ViewProps & { tab: SharedTab }) {
  const shares = useShares();
  const [error, setError] = useState('');
  const [menu, setMenu] = useState<{ anchor: HTMLElement; item?: SharedItem; share?: MyShare } | null>(null);
  const [asked, setAsked] = useState<Asked>(null);
  const load = useCallback(() => loadShares().then(() => setError(''), err => setError(errorText(err))), []);
  useEffect(() => { void load(); }, [load, tick]);
  const home = me.places.find(place => place.kind === 'home' && place.mounted);
  const media = (item: SharedItem): MediaFile => ({ path: item.path, entry: entryOf(item), person: me.person.id });
  const served = shares?.with_me.filter(item => item.state !== 'unavailable') ?? [];
  const saveToHome = async (item: SharedItem) => {
    try {
      const answer = await api.copy([item.path], `/${home!.root}`);
      const failed = firstError(answer.results);
      if (failed) throw failed;
      toast(t('savedToHome', { name: baseName(answer.results[0]?.to ?? item.name) }));
    } catch (err) {
      toast(errorText(err));
    }
  };
  const stars = useStars(tick, toast);
  const itemMenu = (item: SharedItem) => sharedMenu(item, {
    star: { on: stars.starred(item.path), toggle: () => void stars.toggle(item.path) }, openWith: openItems(files, me, item.path, item.name),
    open: folder => go({ view: 'files', path: folder.path }), saveToHome: home && (found => void saveToHome(found)), copy: found => setAsked({ kind: 'copy', item: found }),
    replace: found => {
      const dot = found.name.lastIndexOf('.');
      pickFile(dot > 0 ? found.name.slice(dot) : '', file => setAsked({ kind: 'replace', item: found, file }));
    },
  });
  const viewer = useViewer(served.map(media), file => itemMenu(served.find(item => item.path === file.path)!), stars.button,
    file => served.find(item => item.path === file.path)?.level === 'edit' ? () => files.edit(file.path) : undefined);
  const open = (item: SharedItem) => {
    if (item.kind === 'folder') go({ view: 'files', path: item.path });
    else files.open(item.path, item.name, () => viewer.open(media(item)));
  };
  const askShare = (share: MyShare, again = false) => setAsked({ kind: 'share', ask: { path: share.path, name: share.name, ...(again ? { again: share } : {}) } });
  const openOwn = (share: MyShare) => go(share.kind === 'folder' ? { view: 'files', path: share.path } : { view: 'files', path: parentOf(share.path), select: share.name });
  const shareMenu = (share: MyShare): Array<MenuItem | 'separator'> => [
    { label: share.kind === 'folder' ? t('open') : t('showInFolder'), icon: <FolderOpen size={16} />, onSelect: () => openOwn(share) },
    { label: t('shareWith'), icon: <UserRoundPlus size={16} />, onSelect: () => askShare(share) },
    'separator',
    { label: t('stopSharing'), icon: <UserRoundX size={16} />, danger: true, onSelect: () => setAsked({ kind: 'stop', share }) },
  ];
  const folderOf = (share: MyShare) => [placeName('home', ''), ...parentOf(share.path).split('/').slice(2)].join(' / ');
  return (
    <main className="dmain">
      <Title>{t('withMe')}</Title>
      <SharedTabs tab={tab} ended={endedCount(shares)} onTab={next => go({ view: 'with-me', tab: next })} />
      <div role="tabpanel" id="shared-panel" aria-labelledby={`shared-tab-${tab}`}>
        {error ? <p className="err pad" role="alert">{error}</p>
          : !shares ? <p className="muted pad">{t('loading')}</p>
            : tab === 'with-me' ? <WithMeList items={shares.with_me} phone={phone} menuItem={menu?.item} starred={stars.starred} onOpen={open} onMenu={(anchor, item) => { files.look(); setMenu({ anchor, item }); }} />
              : <ByMeList items={shares.mine} phone={phone} folderOf={folderOf} menuItem={menu?.share} onOpen={openOwn}
                onMenu={(anchor, share) => setMenu({ anchor, share })} onAgain={share => askShare(share, true)} onStop={share => setAsked({ kind: 'stop', share })} />}
      </div>
      {viewer.viewer}
      {menu && <Menu anchor={menu.anchor} label={t('actions', { name: (menu.item ?? menu.share)!.name })} onClose={() => setMenu(null)}
        items={menu.item ? itemMenu(menu.item) : shareMenu(menu.share!)} />}
      {asked?.kind === 'replace' && (
        <ConfirmDialog title={t('replaceFile')} action={t('replace')} onClose={() => setAsked(null)}
          text={t('replaceConfirm', { name: asked.item.name, file: asked.file.name, owner: asked.item.owner.name })}
          onConfirm={async () => { enqueue([{ file: asked.file, dir: asked.item.path, dirName: asked.item.name, replace: true }]); }} />
      )}
      {asked?.kind === 'copy' && (
        <PickFolderDialog me={me} start={null} apps title={t('copyTitle', { name: asked.item.name })} action={t('copyHere')} onClose={() => setAsked(null)}
          onPick={async dir => {
            const failed = firstError((await api.copy([asked.item.path], dir)).results, dir);
            if (failed) throw failed;
            const target = me.places.find(entry => entry.root === dir.split('/')[1]);
            toast(t('copiedTo', { folder: dir.split('/').length > 2 ? baseName(dir) : placeName(target?.kind, target?.name ?? '') }));
          }} />
      )}
      {asked?.kind === 'share' && <ShareDialog ask={asked.ask} onDone={toast} onClose={() => setAsked(null)} />}
      {asked?.kind === 'stop' && <StopSharingDialog share={asked.share} people={shares?.people ?? []} onClose={() => setAsked(null)}
        onStopped={() => toast(t('sharingStopped', { name: asked.share.name }))} />}
    </main>
  );
}

/** `ended`: how many of the person's shares nobody can open any more, until each is shared again or stopped. */
export function SharedTabs({ tab, ended = 0, onTab }: { tab: SharedTab; ended?: number; onTab: (tab: SharedTab) => void }) {
  const said = t('sharesEnded', { count: ended });
  const byMe = <>{t('byMeTab')}{ended > 0 && <span className="tab-count" title={said}><span className="num" aria-hidden="true">{ended}</span>
    <span className="sr">{said}</span></span>}</>;
  return <Tabs id="shared" label={t('withMe')} tabs={[['with-me', t('withMeTab')], ['by-me', byMe]]} tab={tab} onTab={onTab} />;
}

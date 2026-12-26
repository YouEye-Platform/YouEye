import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, downloadURL, DriveError, firstError, idsOf, type AppPlace, type Entry, type Me, type MeApp, type Openers, type Place, type TrashItem } from './api';
import { currentLanguage, names, rich, t } from './i18n';
import { bytes, extension, isDocument, kindOf, usage, when } from './format';
import {
  AppIcon, AppWindow, ChevronDown, ChevronRight, ChevronUp, Copy, Download, DraftingCompass, Ellipsis, FileSpreadsheet, FileText, FileType, FolderInput, FolderOpen, FolderPlus,
  KindIcon, Laptop, Pencil, Plus, Presentation, RotateCcw, Search, Settings, Store, Trash2, Upload, Camera, Users, ExternalLink, Eye, History, House, PlaceIcon, Send, Shapes, TriangleAlert, UserRoundPlus, Workflow,
} from './icons';
import { appAbilities, appKindText, appOfPath, appsRoot, sendTargets, showsDotNames, stateNote, stateOf } from './appfiles';
import { LayoutGrid, List, Star } from 'lucide-react';
import { useItemActions, type Ask } from './actions';
import { SearchResults } from './results';
import { matching, MAX_QUERY } from './search';
import { loadStars, StarMark, useStars } from './stars';
import { driveShows, previewFiles, previewKind, type MediaFile } from './media';
import { usePlayerActions } from './player';
import { Viewer } from './viewer';
import { TilePicture } from './tiles';
import { Initial, Menu, plainClick, type MenuItem } from './ui';
import { ConfirmDialog, NameDialog, OlderVersionsDialog, PickFolderDialog, restoredText } from './dialogs';
import { freeName, newChoices, type Kind } from './documents';
import { folderRules, keepsVersions, libraryFolders, libraryPlaces, OLDER_DAYS, placeName } from './places';
import { endedAt, loadShares, shareAt, useShares } from './shares';
import { ShareDialog, SharedBadge, SharingEnded } from './sharing';
import { errorText } from './errors';
import { openersOf, startingApp } from './openwith';
import { openerNote } from './opendialogs';
import { droppedFiles, droppedFlat, enqueue, hiddenName } from './upload';

/** A place in Drive. `select` (from Recent's "Show in folder") is a file to show selected in its folder. */
export type Route =
  | { view: 'files'; path: string; select?: string }
  | { view: 'edit'; path: string; app: string }
  /** A text file in Drive's own editor. */
  | { view: 'text'; path: string }
  /** A folder as it was; without `at`, the newest there is. */
  | { view: 'older'; path: string; at?: string }
  | { view: 'with-me'; tab?: 'with-me' | 'by-me' }
  | { view: 'library' } | { view: 'recent' } | { view: 'starred' } | { view: 'apps' } | { view: 'trash' };

export interface ViewProps {
  me: Me;
  phone: boolean;
  /** `instead`: in place of this page in the browser's history, not after it. */
  go: (route: Route, instead?: boolean) => void;
  toast: (text: string, action?: { label: string; run: () => void }) => void;
  /** Bumped when files changed elsewhere (an upload landed). */
  tick: number;
  /** Something may have changed the places themselves (a folder that was empty is shown again): they are read anew. */
  onChanged?: () => void;
  onConnect: () => void;
  files: FileOpening;
}

/** Opening files of the person's own, the Library's and what others share (app.tsx has the one for all pages). */
export interface FileOpening {
  openers: Openers | null;
  /** As a click on the file does: the person's app for its type, Drive itself (`own`), or a question. */
  open: (full: string, name: string, own: () => void) => void;
  openIn: (full: string, app: string) => void;
  /** Opens a text file in Drive's own editor. */
  edit: (full: string) => void;
  /** A file just made: opens where its kind is written. */
  created: (full: string, name: string, kind: Kind) => void;
  /** A menu is opening: apps that were still starting are asked again. */
  look: () => void;
  /** Shows Default apps; absent while no app opens files. */
  onDefaults?: () => void;
}

/** What a file's menu says of the apps that open it: Open with, or for a document nothing opens, where to get an app. */
export function openItems(files: FileOpening, me: Me, full: string, name: string): MenuItem[] {
  const type = extension(name);
  const apps = openersOf(files.openers, name);
  if (apps.length) {
    return [{ label: t('openWith'), icon: <AppWindow size={16} />, items: apps.map(app => ({
      label: app.name, hint: openerNote(app, type) || undefined, icon: <AppIcon app={app} size={18} />, onSelect: () => files.openIn(full, app.app),
    })) }];
  }
  if (!files.openers || !isDocument(name)) return [];
  const starting = startingApp(files.openers, name);
  if (starting) return [{ note: t('appStarting', { app: starting.name }) }];
  // (Only an admin can put one on the box.)
  if (driveShows(name) || !me.person.admin) return [];
  return [{ note: <><span>{t('officeHint')}</span> <a className="lnk" href={officeMarket(me)}>{t('officeMarket')}</a></> }];
}

/** The Market's office apps. */
function officeMarket(me: Me) {
  return `${me.dashboard.replace(/\/$/, '')}/market?q=office`;
}

export function joinPath(dir: string, name: string) {
  return `${dir.replace(/\/$/, '')}/${name}`;
}

export function parentOf(path: string) {
  const at = path.lastIndexOf('/');
  return at > 0 ? path.slice(0, at) : '/';
}

export function baseName(path: string) {
  return path.slice(path.lastIndexOf('/') + 1);
}

type Sort = { by: 'name' | 'modified' | 'size'; up: boolean };

export function sorted(entries: Entry[], sort: Sort) {
  const sign = sort.up ? 1 : -1;
  return [...entries].sort((a, b) => {
    if (a.dir !== b.dir) return a.dir ? -1 : 1;
    let diff = 0;
    if (sort.by === 'modified') diff = Date.parse(a.modified) - Date.parse(b.modified);
    if (sort.by === 'size') diff = a.dir ? (a.items ?? 0) - (b.items ?? 0) : a.size - b.size;
    if (!diff) diff = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    return diff * sign;
  });
}

export function itemCount(entry: Entry) {
  const count = entry.items ?? 0;
  return count >= 10000 ? t('itemsMany', { count: 10000 }) : t('items', { count });
}

/** Upload files into a folder (`dir`, called `dirName` in the progress), without those Drive's lists hide.
 * `folders` are the names of folders left out of it, where only files can go. `dots`: the folder shows such names. */
export function uploadFiles(files: FileList | File[] | null, dir: string, dirName: string, toast: ViewProps['toast'],
  { folders = [], dots = false }: { folders?: string[]; dots?: boolean } = {}) {
  const all = [...files ?? []];
  const left = [hiddenText(all.filter(file => hiddenName(file.name, dots)).map(file => file.name)),
    folders.length === 1 ? t('folderLeftOne', { name: folders[0] }) : folders.length ? t('folderLeftMany', { count: folders.length }) : ''];
  if (left.some(Boolean)) toast(left.filter(Boolean).join(' '));
  enqueue(all.filter(file => !hiddenName(file.name, dots)).map(file => ({ file, dir, dirName })));
}

// What Drive's lists hide (a name that starts with a dot, a computer's own file) is not uploaded: people would never see it.
function hiddenText(names: string[]) {
  if (!names.length) return '';
  return names.length === 1 ? t('hiddenOne', { name: names[0] }) : t('hiddenMany', { count: names.length });
}

/** A file the viewer can't show downloads. */
export function openFile(full: string, id?: string) {
  // A download link, as the menu's Download: leaving the page would ask about the uploads running.
  const link = document.createElement('a');
  link.href = downloadURL(full, false, id);
  link.download = '';
  document.body.appendChild(link);
  link.click();
  link.remove();
}

/**
 * Opening files from a list: the ones the viewer shows open in it, with the list's others before and after (`files`,
 * in the order shown); music plays, with the list's other songs next; anything else downloads.
 */
export function useViewer(shown: MediaFile[] | null, items: (file: MediaFile) => Array<MenuItem | 'separator'>, star?: (path: string) => ReactNode,
  /** Opens a text file to change it; undefined for one the person may only look at. */
  edit?: (file: MediaFile) => (() => void) | undefined) {
  const player = usePlayerActions();
  const [opened, setOpened] = useState<{ path: string; files: MediaFile[] } | null>(null);
  // While the list can't be read again (`shown` is null), the viewer goes on with the files it was opened with.
  const files = shown ? previewFiles(shown) : opened?.files ?? [];
  const current = opened && files.find(file => file.path === opened.path);
  // Its file is gone from the list: closed for good, not open again when a file of that name comes back.
  if (opened && !current) setOpened(null);
  const view = (file: MediaFile) => setOpened({ path: file.path, files });
  const open = (file: MediaFile) => {
    const kind = previewKind(file.entry);
    if (!kind) return openFile(file.path, file.entry.id);
    if (kind === 'audio') player.play(file, files);
    if (kind === 'video') player.pause();
    view(file);
  };
  return { open, viewer: current && <Viewer current={current} files={files} open={open} follow={view} close={() => setOpened(null)} items={items} star={star} edit={edit} /> };
}

type Dialogs =
  | { kind: 'new'; what: 'folder' | Kind }
  | { kind: 'delete-in-app'; entry: Entry }
  | null;

/** What Drive says of an app's folder that can't be read now, with where to go about it. */
function AppStatePanel({ me, app, code, onRetry }: { me: Me; app: MeApp; code: string; onRetry: () => void }) {
  const state = stateOf(code);
  const note = stateNote(state, app, me);
  if (!note) return null;
  return (
    <div className="empty appstate" role="status">
      <AppIcon app={app} size={40} />
      <p className="appstate-text">{note.text}</p>
      <div className="appstate-actions">
        {note.actions.map(action => <a key={action.href + action.label} className="btn" href={action.href}>{action.label}</a>)}
        {(state === 'busy' || state === 'unreachable') && <button type="button" className="btn" onClick={onRetry}>{t('retry')}</button>}
      </div>
    </div>
  );
}

/** What an app says of a file beside its name: a document's title (when it isn't the name) and its tags. */
function about(entry: Entry) {
  const title = entry.title && entry.title !== entry.name && entry.title !== entry.name.replace(/\.[^.]+$/, '') ? entry.title : '';
  return [title, ...(entry.tags ?? [])].filter(Boolean).join(', ');
}

/** An item's star, for its menu. */
export interface StarChoice { on: boolean; toggle: () => void }

export function starItem(star?: StarChoice): MenuItem[] {
  return star ? [{ label: t(star.on ? 'unstar' : 'star'), icon: <Star size={16} fill={star.on ? 'currentColor' : 'none'} />, onSelect: star.toggle }] : [];
}

/**
 * A row's menu in a folder of Home or the Library (the viewer has it too). Where the person may only look, nothing in it
 * changes the folder: it opens, downloads and copies.
 */
export function folderMenu(entry: Entry, { path, change, share = false, older = false, openWith, targets, open, show, star, saveToHome, ask, sendTo, remove }: {
  path: string;
  change: boolean;
  /** In the person's own Home: what is there can be shared. */
  share?: boolean;
  /** Drive has older versions of what is here. */
  older?: boolean;
  /** What it says of the apps that open the file (openItems). */
  openWith: MenuItem[];
  targets: MeApp[];
  open: (entry: Entry) => void;
  /** In a list of files from many folders: shows it where it lies. */
  show?: () => void;
  /** Undefined for what can't be starred (a place's own folders). */
  star?: StarChoice;
  /** Undefined while the person has no Home. */
  saveToHome?: (entry: Entry) => Promise<void>;
  ask: (kind: Ask, entry: Entry) => void;
  sendTo: (entry: Entry, target: MeApp) => Promise<void>;
  remove: (entry: Entry) => Promise<void>;
}): Array<MenuItem | 'separator'> {
  return [
    ...(entry.dir ? [{ label: t('open'), icon: <FolderOpen size={16} />, onSelect: () => open(entry) }] : []),
    ...(!entry.dir ? openWith : []),
    ...(show ? [{ label: t('showInFolder'), icon: <FolderOpen size={16} />, onSelect: show }] : []),
    ...starItem(star),
    { label: entry.dir ? t('downloadZip') : t('download'), icon: <Download size={16} />, href: downloadURL(joinPath(path, entry.name)), download: true },
    'separator',
    ...(share ? [{ label: t('shareWith'), icon: <UserRoundPlus size={16} />, onSelect: () => ask('share', entry) }] : []),
    ...(change ? [
      { label: t('rename'), icon: <Pencil size={16} />, onSelect: () => ask('rename', entry) },
      { label: t('moveTo'), icon: <FolderInput size={16} />, onSelect: () => ask('move', entry) },
    ] : saveToHome ? [{ label: t('saveToHome'), icon: <House size={16} />, onSelect: () => void saveToHome(entry) }] : []),
    { label: t('copyTo'), icon: <Copy size={16} />, onSelect: () => ask('copy', entry) },
    ...(!entry.dir ? targets.slice(0, 3).map(target => ({
      label: t('sendTo', { app: target.name }), icon: <Send size={16} />, onSelect: () => void sendTo(entry, target),
    })) : []),
    ...(older ? [{ label: t(entry.dir ? 'seeAsItWas' : 'olderVersions'), icon: <History size={16} />, onSelect: () => ask('older', entry) }] : []),
    ...(change ? ['separator' as const, { label: t('delete'), icon: <Trash2 size={16} />, danger: true, onSelect: () => void remove(entry) }] : []),
  ];
}

/** A folder: a grid or a list with columns (a phone: rows), the buttons on top, uploads by drop or picker. */
export function FolderView({ me, phone, go, toast, tick, onChanged, onConnect, files, path, select, onUploads }: ViewProps & {
  path: string;
  select?: string;
  /** Told once the folder is listed: '' when files may be put in it, else the code of why not. */
  onUploads?: (path: string, refusal: string) => void;
}) {
  const [grid, setGrid] = useState(() => {
    try { return localStorage.getItem('drive-view') === 'grid'; } catch { return false; }
  });
  const switchView = <button type="button" className="ib" title={t(grid ? 'showList' : 'showGrid')}
    aria-label={t(grid ? 'showList' : 'showGrid')} onClick={() => {
      setGrid(!grid);
      try { localStorage.setItem('drive-view', grid ? 'list' : 'grid'); } catch { /* Device storage disabled. */ }
    }}>{grid ? <List size={20} /> : <LayoutGrid size={20} />}</button>;
  const [listing, setListing] = useState<Entry[] | null>(null);
  const [error, setError] = useState<string>('');
  const [errorCode, setErrorCode] = useState('');
  const [appPlace, setAppPlace] = useState<AppPlace | undefined>();
  const [write, setWrite] = useState<boolean | undefined>();
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  // The search field looks everywhere unless "In this folder" is chosen. An app's own files are only in its folder.
  const [local, setLocal] = useState(false);
  const [revision, setRevision] = useState(0);
  const stars = useStars(tick, toast);
  const [sort, setSort] = useState<Sort>({ by: 'name', up: true });
  const [menu, setMenu] = useState<{ anchor: HTMLElement; entry: Entry } | null>(null);
  const [moreSheet, setMoreSheet] = useState(false);
  const [newMenu, setNewMenu] = useState<HTMLElement | null>(null);
  const [selected, setSelected] = useState(select ?? '');
  const [dialog, setDialog] = useState<Dialogs>(null);
  const [dragging, setDragging] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);
  const addFrom = (kind: 'photo' | 'older' | 'connect' | 'defaults') => {
    if (kind === 'photo') camera.current?.click();
    else if (kind === 'older') go({ view: 'older', path });
    else if (kind === 'defaults') files.onDefaults?.();
    else onConnect();
  };
  const parts = path.split('/').filter(Boolean);
  const place = me.places.find(entry => entry.root === parts[0]);
  // What others share: the folder's own name follows the share's id, which people never see.
  const withMe = place?.kind === 'with-me';
  const inHome = place?.kind === 'home';
  const shares = useShares();
  const sharedItem = withMe ? shares?.with_me.find(item => item.id === parts[1]) : undefined;
  useEffect(() => { if (inHome || withMe) loadShares().catch(() => { /* Without them, a folder still works. */ }); }, [inHome, withMe, tick]);
  const folderName = parts.length > 1 ? parts[parts.length - 1] : placeName(place?.kind, place?.name ?? '');
  // In an app's own folder (the apps folder): only what the app takes.
  const inApps = !!me.apps_root && parts[0] === me.apps_root;
  const app = inApps ? appOfPath(me, path) : undefined;
  // An app's folder that can't be read yet (no key, a key to add, a refused key, not answering): its state, no search.
  const appStuck = !!(error && app && stateOf(errorCode));
  // In an app whose files go by their names, one that starts with a dot is shown like any other.
  const dots = showsDotNames(me, path);
  const can = appAbilities(appPlace);
  const rules = folderRules(place, path, write);
  const canUpload = inApps ? can.upload : rules.change;
  const canMkdir = inApps ? can.mkdir : rules.change;
  const older = keepsVersions(me, path);

  const everywhere = !inApps && !local && !!query.trim();
  const searchLabel = t(inApps || local ? 'searchFolder' : 'search');

  const load = useCallback(async () => {
    try {
      const answer = await api.list(path);
      setListing(answer.entries);
      setAppPlace(answer.app);
      setWrite(answer.write);
      setError('');
      setErrorCode('');
    } catch (err) {
      setListing([]);
      // A folder that can't be read offers no change.
      setAppPlace(undefined);
      setError(errorText(err));
      setErrorCode(err instanceof DriveError ? err.code : '');
    }
  }, [path]);
  useEffect(() => { setListing(null); setQuery(''); setSearching(false); void load(); }, [load]);
  useEffect(() => { setSelected(select ?? ''); }, [select, path]);
  // "Show in folder", and back from a file: in view when the list has it, once, and a keyboard goes on from it.
  const toShow = useRef('');
  useEffect(() => { toShow.current = select ?? ''; }, [select, path]);
  useEffect(() => {
    if (!toShow.current || !listing || everywhere) return;
    const row = document.querySelector(`[data-entry="${CSS.escape(toShow.current)}"]`);
    if (!row) return;
    toShow.current = '';
    row.scrollIntoView({ block: 'center' });
    if (document.activeElement === document.body) row.querySelector<HTMLElement>('.fn, .prow-main, .tile')?.focus({ preventScroll: true });
  }, [select, listing, everywhere]);
  useEffect(() => { if (tick) void load(); }, [tick, load]);
  const uploadRefusal = error ? errorCode || 'other' : canUpload ? '' : inApps ? 'read_only' : rules.refusal;
  useEffect(() => {
    if (!listing) return;
    onUploads?.(path, uploadRefusal);
    // Gone from here, nothing is known: the folder may take files when it is opened again.
    return () => onUploads?.(path, '');
  }, [listing, onUploads, path, uploadRefusal]);

  const search = (text: string) => {
    setQuery(text);
    if (!text) setLocal(false);
  };
  const closeSearch = () => { search(''); setSearching(false); };
  const shown = useMemo(() => matching(sorted(listing ?? [], sort), query), [listing, sort, query]);

  const upload = (files: FileList | File[] | null) => {
    if (canUpload) uploadFiles(files, path, folderName, toast, { dots });
  };
  const mkdirQuiet = async (folder: string) => {
    try { await api.mkdir(folder); } catch (err) { if (!(err instanceof DriveError && err.code === 'exists')) throw err; }
  };
  const onDrop = async (event: React.DragEvent) => {
    event.preventDefault();
    setDragging(false);
    if (!canUpload) return;
    if (!event.dataTransfer.items?.length) return upload(event.dataTransfer.files);
    // A folder made from an app's lists takes files, not folders: those are left out, and said so.
    if (!canMkdir) {
      const { files, folders } = droppedFlat(event.dataTransfer.items);
      return uploadFiles(files, path, folderName, toast, { folders, dots });
    }
    try {
      const { files: found, hidden } = await droppedFiles(event.dataTransfer.items, path, mkdirQuiet, dots);
      if (hidden.length) toast(hiddenText(hidden));
      enqueue(found.map(({ file, dir }) => ({ file, dir, dirName: dir === path ? folderName : baseName(dir) || folderName })));
      if (!found.length) void load();
    } catch (err) {
      toast(errorText(err));
    }
  };

  const openFolder = (entry: Entry) => go({ view: 'files', path: joinPath(path, entry.name) });

  // (The stars too: they follow what was renamed or moved.)
  const reload = async () => { setRevision(value => value + 1); void loadStars(); await load(); };
  const actions = useItemActions({ me, go, toast, reload, onChanged });
  const itemOf = (entry: Entry) => ({ path: joinPath(path, entry.name), entry });
  const ask = (kind: Ask, entry: Entry) => actions.ask(kind, itemOf(entry), inApps || rules.change ? path : null);
  const appMenuItems = (entry: Entry): Array<MenuItem | 'separator'> => {
    const full = joinPath(path, entry.name);
    const changes: Array<MenuItem | 'separator'> = [
      ...(can.rename ? [{ label: t('rename'), icon: <Pencil size={16} />, onSelect: () => ask('rename', entry) }] : []),
      ...(can.move ? [{ label: t('moveTo'), icon: <FolderInput size={16} />, onSelect: () => ask('move', entry) }] : []),
    ];
    return [
      ...(entry.dir ? [{ label: t('open'), icon: <FolderOpen size={16} />, onSelect: () => openFolder(entry) }] : []),
      { label: entry.dir ? t('downloadZip') : t('download'), icon: <Download size={16} />, href: downloadURL(full, false, entry.id), download: true },
      ...(entry.open && app ? [{ label: t('openIn', { app: app.name }), icon: <ExternalLink size={16} />, href: entry.open }] : []),
      'separator',
      ...(!entry.dir && actions.saveToHome ? [{ label: t('saveToHome'), icon: <House size={16} />, onSelect: () => void actions.saveToHome!(itemOf(entry)) }] : []),
      { label: t('copyTo'), icon: <Copy size={16} />, onSelect: () => ask('copy', entry) },
      ...changes,
      ...(can.remove(entry) ? ['separator' as const, {
        label: t('delete'), icon: <Trash2 size={16} />, danger: true, onSelect: () => setDialog({ kind: 'delete-in-app', entry }),
      }] : []),
    ];
  };
  const targets = sendTargets(me);
  // The folders a Library folder is made of are places, as the Library's own are: they have no star.
  const canStar = !inApps && rules.refusal !== 'pick_folder';
  const starred = (entry: Entry) => canStar && stars.starred(joinPath(path, entry.name));
  const menuItems = (entry: Entry): Array<MenuItem | 'separator'> => inApps ? appMenuItems(entry) : folderMenu(entry, {
    path, change: rules.change, share: inHome, older, openWith: openItems(files, me, joinPath(path, entry.name), entry.name), targets, open: openFolder,
    star: canStar ? { on: starred(entry), toggle: () => void stars.toggle(joinPath(path, entry.name)) } : undefined,
    saveToHome: actions.saveToHome && (entry => actions.saveToHome!(itemOf(entry))),
    ask, sendTo: (entry, target) => actions.sendTo(itemOf(entry), target), remove: entry => actions.remove(itemOf(entry)),
  });

  const media = (entry: Entry): MediaFile => ({ path: joinPath(path, entry.name), entry, person: me.person.id });
  const viewer = useViewer(error ? null : shown.map(media), file => menuItems(file.entry), canStar ? stars.button : undefined,
    file => !inApps && rules.change ? () => files.edit(file.path) : undefined);
  const open = (entry: Entry) => {
    if (entry.dir) openFolder(entry);
    // An app's own files open in that app, not here: Drive shows or downloads them.
    else if (inApps) viewer.open(media(entry));
    else files.open(joinPath(path, entry.name), entry.name, () => viewer.open(media(entry)));
  };
  // A double-click is two clicks: only the first opens.
  const openOnce = (event: React.MouseEvent, entry: Entry) => {
    if (event.detail > 1) return;
    open(entry);
  };

  const sortButton = (by: Sort['by'], label: string, className = '') => (
    <th className={className} aria-sort={sort.by === by ? (sort.up ? 'ascending' : 'descending') : 'none'}>
      <button type="button" className="sortb" onClick={() => setSort(current => ({ by, up: current.by === by ? !current.up : true }))}>
        {label}{sort.by === by && (sort.up ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />)}
      </button>
    </th>
  );

  const crumbs = (
    <nav className="crumbs" aria-label={t('folder')}>
      {parts.map((part, index) => {
        if (withMe && index === 1) return null;
        const label = index === 0 ? (inApps ? t('apps') : placeName(place?.kind, place?.name ?? part)) : part;
        const last = index === parts.length - 1;
        const target: Route = index === 0 && inApps ? { view: 'apps' } : index === 0 && withMe ? { view: 'with-me' } : { view: 'files', path: `/${parts.slice(0, index + 1).join('/')}` };
        return (
          <span key={index} className="crumb">
            {index > 0 && <ChevronRight size={16} className="muted" aria-hidden="true" />}
            {last ? <h1 className="h" aria-current="page">{label}</h1>
              : <a className="muted" href={target.view === 'files' ? filesURL(target.path) : target.view === 'with-me' ? WITH_ME_URL : '/apps'}
                onClick={event => { event.preventDefault(); go(target); }}>{label}</a>}
          </span>
        );
      })}
    </nav>
  );

  const badge = (entry: Entry) => {
    const share = inHome ? shareAt(shares, joinPath(path, entry.name)) : undefined;
    return <>{share && shares && <SharedBadge share={share} people={shares.people} />}{starred(entry) && !(grid && !everywhere) && <StarMark />}</>;
  };
  // Not in the row's button: it holds one of its own.
  const ended = (entry: Entry) => {
    const share = inHome ? endedAt(shares, joinPath(path, entry.name)) : undefined;
    return share && <SharingEnded name={entry.name} onAgain={() => actions.shareAgain(itemOf(entry), share)} />;
  };
  const placeNote = withMe ? <SharedNote owner={sharedItem?.owner.name} viewOnly={rules.refusal === 'view_only'} /> : place && !inApps && place.kind !== 'home' ? <PlaceNote place={place} viewOnly={rules.refusal === 'view_only'} /> : null;

  // The phone's More: what the folder takes; Upload is the phone bar's. Connect your computer: from Home, the folder it
  // connects.
  const moreRows = [
    ...(canUpload ? [{ kind: 'photo', icon: <Camera size={20} />, label: t('takePhoto') }] as const : []),
    ...(older ? [{ kind: 'older', icon: <History size={20} />, label: t('seeAsItWas') }] as const : []),
    ...(place?.kind === 'home' ? [{ kind: 'connect', icon: <Laptop size={20} />, label: t('connect') }] as const : []),
    ...(place?.kind === 'home' && files.onDefaults ? [{ kind: 'defaults', icon: <AppWindow size={20} />, label: t('defaultApps') }] as const : []),
  ];

  // New: a folder, and in the person's own folders the files an app here writes. An app's folder takes folders alone.
  const choices = newChoices(files.openers, me);
  const newRows = [{ what: 'folder' as const, icon: (size: number) => <FolderPlus size={size} />, label: t('folder') },
    ...(inApps ? [] : choices.kinds.map(what => ({ what, icon: KIND_ICONS[what], label: t(`newKinds.${what}`) })))];
  const newNote = inApps ? null : choices.starting ? t('appStarting', { app: choices.starting.name })
    : choices.market ? <a className="lnk" href={officeMarket(me)}>{t('officeInMarket')}</a> : null;

  const inputs = <>
    <input ref={picker} type="file" multiple hidden onChange={event => { upload(event.target.files); event.target.value = ''; }} />
    <input ref={camera} type="file" accept="image/*,video/*" capture="environment" hidden
      onChange={event => { upload(event.target.files); event.target.value = ''; }} />
  </>;

  const body = listing === null ? <p className="muted pad">{t('loading')}</p>
    : appStuck && app ? <AppStatePanel me={me} app={app} code={errorCode} onRetry={() => { setListing(null); void load(); }} />
    : error ? <p className="err pad" role="alert">{place && !place.mounted ? t(place.unavailable ? 'errors.storage_missing' : 'notMounted') : error}</p>
      : !listing.length ? (
        <div className="empty"><FolderOpen size={40} aria-hidden="true" /><h2 className="h">{t('emptyFolder')}</h2>
          <p className="muted">{phone ? '' : canUpload ? t('emptyFolderHint') : ''}</p></div>
      ) : !shown.length ? <p className="muted pad">{t('emptySearch', { query })}</p>
        : grid ? (
          <ul className="file-grid">
            {shown.map(entry => <li key={entry.name} data-entry={entry.name} className={menu?.entry === entry || selected === entry.name ? 'sel' : ''}>
              <button type="button" className="tile" onClick={event => openOnce(event, entry)}>
                <TilePicture file={media(entry)} />
                <span className="tile-text" title={[entry.name, about(entry)].filter(Boolean).join('\n')}>
                  <span className="nmr"><span className="nm">{entry.name}</span>{badge(entry)}</span>
                  {about(entry) && <span className="small muted">{about(entry)}</span>}
                </span>
              </button>
              {ended(entry)}
              {canStar && stars.button(joinPath(path, entry.name))}
              <button type="button" className="ib" aria-label={t('actions', { name: entry.name })} aria-haspopup="menu"
                onClick={event => { files.look(); setMenu({ anchor: event.currentTarget, entry }); }}><Ellipsis size={18} /></button>
            </li>)}
          </ul>
        ) : phone ? (
          <ul className="prows">
            {shown.map(entry => (
              <li key={entry.name} data-entry={entry.name} className={selected === entry.name ? 'sel' : ''}>
                <div className="grow prow-stack">
                  <button type="button" className="prow-main" onClick={event => openOnce(event, entry)}>
                    <KindIcon kind={kindOf(entry.name, entry.dir)} size={22} />
                    <span className="grow"><span className="nmr"><span className="nm">{entry.name}</span>{badge(entry)}</span>
                      {about(entry) && <span className="small muted">{about(entry)}</span>}
                      <span className="small muted">{entry.dir ? (inApps ? '' : itemCount(entry)) : [when(entry.taken ?? entry.modified), entry.size >= 0 ? bytes(entry.size) : ''].filter(Boolean).join(', ')}</span></span>
                    {entry.dir && <ChevronRight size={18} className="muted" aria-hidden="true" />}
                  </button>
                  {ended(entry)}
                </div>
                <button type="button" className="ib" aria-label={t('actions', { name: entry.name })} aria-haspopup="menu"
                  onClick={event => { files.look(); setMenu({ anchor: event.currentTarget, entry }); }}><Ellipsis size={18} /></button>
              </li>
            ))}
          </ul>
        ) : (
          <table className="ftable">
            <thead><tr>
              {sortButton('name', t('name'))}{sortButton('modified', t('changed'), 'c-when')}{sortButton('size', t('size'), 'r c-size')}
              <th className="act"><span className="sr">{t('actionsColumn')}</span></th>
            </tr></thead>
            <tbody>
              {shown.map(entry => (
                <tr key={entry.name} data-entry={entry.name} className={menu?.entry === entry || selected === entry.name ? 'sel' : ''}>
                  <td><span className="nmw"><button type="button" className="fn" onClick={event => openOnce(event, entry)}>
                    <KindIcon kind={kindOf(entry.name, entry.dir)} /><span className="nmw"><span className="nmr"><span className="nm">{entry.name}</span>{badge(entry)}</span>
                      {about(entry) && <span className="small muted">{about(entry)}</span>}</span></button>{ended(entry)}</span></td>
                  <td className="muted c-when">{inApps && entry.dir ? '' : when(entry.taken ?? entry.modified)}</td>
                  <td className="r muted num c-size">{entry.dir ? (inApps ? '' : itemCount(entry)) : entry.size >= 0 ? bytes(entry.size) : ''}</td>
                  <td className="act"><button type="button" className={`ib${menu?.entry === entry ? ' on' : ''}`}
                    aria-label={t('actions', { name: entry.name })} aria-haspopup="menu"
                    onClick={event => { files.look(); setMenu({ anchor: event.currentTarget, entry }); }}><Ellipsis size={18} /></button></td>
                </tr>
              ))}
            </tbody>
          </table>
        );

  return (
    <main className={`dmain${dragging ? ' dragging' : ''}`}
      onDragOver={event => {
        if (!event.dataTransfer.types.includes('Files')) return;
        // A folder that takes no files refuses them; the browser would open a dropped file in Drive's place.
        event.preventDefault();
        if (canUpload) setDragging(true);
        else event.dataTransfer.dropEffect = 'none';
      }}
      onDragLeave={event => { if (event.currentTarget === event.target || !event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false); }}
      onDrop={onDrop}>
      {inputs}
      {phone ? (
        <div className="ptitle">
          <div className="grow">{crumbs}
            <div className="small muted">{place && parts.length === 1 ? usage(place.used_bytes, place.limit_bytes) : ''}</div></div>
          {!appStuck && !everywhere && switchView}
          {!appStuck && <button type="button" className={`ib${searching ? ' on' : ''}`} aria-label={searchLabel} aria-expanded={searching} onClick={() => { search(''); setSearching(!searching); }}><Search size={20} /></button>}
          {(moreRows.length > 0 || canMkdir) && <button type="button" className="ib" aria-label={t('more')} title={t('more')} aria-haspopup="dialog" onClick={() => { files.look(); setMoreSheet(true); }}><Ellipsis size={20} /></button>}
        </div>
      ) : (
        <div className="tbar">
          {crumbs}
          <div className="tbar-r">
            {!appStuck && !everywhere && switchView}
            {!appStuck && <label className="field"><Search size={16} aria-hidden="true" />
              <input type="search" maxLength={MAX_QUERY} placeholder={searchLabel} aria-label={searchLabel} value={query} onChange={event => search(event.target.value)} /></label>}
            {older && <button type="button" className="btn ghost" aria-label={t('seeAsItWas')} title={t('seeAsItWas')} onClick={() => go({ view: 'older', path })}>
              <History size={16} aria-hidden="true" /><span className="wide">{t('seeAsItWas')}</span></button>}
            {app?.url && <a className="btn ghost" href={app.url}><ExternalLink size={16} aria-hidden="true" />{t('openIn', { app: app.name })}</a>}
            {canMkdir && <button type="button" className="btn" aria-haspopup="menu" aria-expanded={!!newMenu}
              onClick={event => { files.look(); setNewMenu(newMenu ? null : event.currentTarget); }}><Plus size={16} aria-hidden="true" />{t('new')}<ChevronDown size={14} aria-hidden="true" /></button>}
            {canUpload && <button type="button" className="btn primary" onClick={() => picker.current?.click()}><Upload size={16} aria-hidden="true" />{t('upload')}</button>}
          </div>
        </div>
      )}
      {phone && searching && !appStuck && (
        <label className="field full"><Search size={16} aria-hidden="true" />
          <input type="search" autoFocus maxLength={MAX_QUERY} placeholder={searchLabel} aria-label={searchLabel} value={query} onChange={event => search(event.target.value)} /></label>
      )}
      {!inApps && !!query.trim() && <div className="seg search-scope">
        <button type="button" className={!local ? 'on' : ''} aria-pressed={!local} onClick={() => setLocal(false)}>{t('everywhere')}</button>
        <button type="button" className={local ? 'on' : ''} aria-pressed={local} onClick={() => setLocal(true)}>{t('inFolder')}</button>
      </div>}
      {!everywhere && placeNote}
      {everywhere ? <SearchResults me={me} phone={phone} go={go} toast={toast} onChanged={onChanged} files={files} query={query} tick={tick + revision} stars={stars} reload={reload} onShow={route => {
        // Already there: the search closes over it. The list may be older than what was found.
        if (route.path !== path) return false;
        void load();
        closeSearch();
        setSelected(route.select ?? '');
        toShow.current = route.select ?? '';
        return true;
      }} /> : body}
      {app && appPlace?.more && !error && (
        <p className="small muted foot">{t('appMore', { app: app.name })}{app.url && <> <a className="lnk" href={app.url}>{t('openIn', { app: app.name })}</a></>}</p>
      )}
      {app && appPlace?.unread && !error && <p className="small muted foot">{t('appUnread', { app: app.name })}</p>}
      {!everywhere && viewer.viewer}
      {phone && !everywhere && parts.length === 1 && place?.kind === 'home' && (
        <a className="trash-link small" href="/trash" onClick={event => { event.preventDefault(); go({ view: 'trash' }); }}>
          <Trash2 size={16} aria-hidden="true" />{t('trash')}</a>
      )}
      {dragging && <div className="dropzone" aria-hidden="true"><Upload size={28} /><span>{t('dropHere', { folder: folderName })}</span></div>}
      {menu && <Menu anchor={menu.anchor} label={t('actions', { name: menu.entry.name })} items={menuItems(menu.entry)} onClose={() => setMenu(null)} />}
      {moreSheet && (
        <div className="layer" onKeyDown={event => { if (event.key === 'Escape') setMoreSheet(false); }}>
          <div className="scrim" onClick={() => setMoreSheet(false)} />
          <div className="sheet" role="dialog" aria-modal="true" aria-label={folderName}>
            <div className="grab" aria-hidden="true" />
            <h2 className="h">{folderName}</h2>
            {canMkdir && <div role="group" aria-label={t('new')}>
              <h3 className="sheet-sec small muted" aria-hidden="true">{t('new')}</h3>
              {newRows.map((row, index) => (
                <button key={row.what} type="button" className="sheet-row" autoFocus={index === 0}
                  onClick={() => { setMoreSheet(false); setDialog({ kind: 'new', what: row.what }); }}>{row.icon(20)}{row.label}</button>
              ))}
              {newNote && <p className="small muted sheet-note">{newNote}</p>}
            </div>}
            {moreRows.map((row, index) => (
              <button key={row.kind} type="button" className="sheet-row" autoFocus={index === 0 && !canMkdir}
                onClick={() => { setMoreSheet(false); addFrom(row.kind); }}>{row.icon}{row.label}</button>
            ))}
          </div>
        </div>
      )}
      {newMenu && <Menu anchor={newMenu} label={t('new')} onClose={() => setNewMenu(null)} items={[
        ...newRows.map(row => ({ label: row.label, icon: row.icon(16), onSelect: () => setDialog({ kind: 'new', what: row.what }) })),
        ...(newNote ? [{ note: newNote }] : []),
      ]} />}
      {dialog?.kind === 'new' && <NewDialog what={dialog.what} path={path} dots={dots} taken={(listing ?? []).map(entry => entry.name)} onClose={() => setDialog(null)}
        onMade={async full => {
          if (dialog.what !== 'folder') {
            // This dialog goes first: what opens the file may ask, and then has the keyboard.
            setDialog(null);
            files.created(full, baseName(full), dialog.what);
          }
          await load();
          setSelected(baseName(full));
          toShow.current = baseName(full);
        }} />}
      {actions.dialog}
      {dialog?.kind === 'delete-in-app' && app && (
        <ConfirmDialog title={t('delete')} text={t('deleteInAppConfirm', { name: dialog.entry.name, app: app.name })} action={t('delete')}
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            const failed = firstError((await api.remove([joinPath(path, dialog.entry.name)], idsOf(joinPath(path, dialog.entry.name), dialog.entry))).results);
            if (failed) throw failed;
            await load();
            toast(t('deletedInApp', { name: dialog.entry.name, app: app.name }));
          }} />
      )}
    </main>
  );
}

const KIND_ICONS: Record<Kind, (size: number) => ReactNode> = {
  txt: size => <FileText size={size} />, docx: size => <FileType size={size} />, xlsx: size => <FileSpreadsheet size={size} />,
  pptx: size => <Presentation size={size} />, svg: size => <Shapes size={size} />, drawio: size => <Workflow size={size} />, dxf: size => <DraftingCompass size={size} />,
};

/** Asks for the name of a new folder or file, with a free one filled in, and makes it. */
function NewDialog({ what, path, dots, taken, onMade, onClose }: {
  what: 'folder' | Kind; path: string; dots: boolean; taken: string[]; onMade: (full: string) => Promise<void>; onClose: () => void;
}) {
  const folder = what === 'folder';
  const label = t(folder ? 'newFolder' : `newKinds.${what}`);
  // (As it was when the dialog opened: a list read again must not change what is being typed.)
  const [suggested] = useState(() => freeName(label, folder ? '' : what, taken));
  return <NameDialog title={label} label={t(folder ? 'folderName' : 'fileName')} initial={suggested} fresh dots={dots} action={t('create')} onClose={onClose}
    onSave={async name => { await onMade((folder ? await api.mkdir(joinPath(path, name)) : await api.newDocument(path, name, what)).path); }} />;
}

/** Where Shared with me is, and its tab of what the person shares. */
export const WITH_ME_URL = '/shared-with-me';
export const BY_ME_URL = '/shared-with-me/by-me';

export function filesURL(path: string) {
  return `/files${path.split('/').map(part => encodeURIComponent(part)).join('/')}`;
}

export function olderURL(path: string, at?: string) {
  return `/versions${filesURL(path).slice('/files'.length)}${at ? `?at=${encodeURIComponent(at)}` : ''}`;
}

/** Who can see a folder: their initials and names. Everything in a space is an admin's alone, whoever its folders are for. */
function People({ place }: { place: Place }) {
  if (place.kind === 'space') return <span>{t('adminsOnly')}</span>;
  const list = place.members ?? [];
  return <span className="who"><span className="avs">{list.slice(0, 5).map(m => <Initial key={m.id} name={m.name} small />)}</span>
    {names(list.map(m => m.name))}</span>;
}

/** What a place says of itself beside its name: the person may only look, or its storage isn't there. */
function PlaceState({ place }: { place: Place }) {
  if (place.unavailable) return <span className="state small"><TriangleAlert size={14} aria-hidden="true" />{t('unavailable')}</span>;
  if (place.level === 'view') return <span className="state small muted"><Eye size={14} aria-hidden="true" />{t('viewOnly')}</span>;
  return null;
}

/** Under a Library folder's name: whether the person may only look, and who can see it. */
function PlaceNote({ place, viewOnly }: { place: Place; viewOnly: boolean }) {
  const members = place.kind === 'space' ? [] : place.members ?? [];
  if (!viewOnly && !members.length) return null;
  return <div className="members small muted">
    {viewOnly && <span className="state"><Eye size={14} aria-hidden="true" />{t('viewOnly')}</span>}
    {place.kind === 'space' && <span>{t('whoSeesLine', { people: t('adminsOnly') })}</span>}
    {!!members.length && <span className="who"><span className="avs" aria-hidden="true">{members.slice(0, 5).map(m => <Initial key={m.id} name={m.name} small />)}</span>
      <span>{t('whoSeesLine', { people: names(members.map(m => m.name)) })}</span></span>}
  </div>;
}

/** Under the name of a folder someone else shares: whose it is, and whether the person may only look. */
export function SharedNote({ owner, viewOnly }: { owner?: string; viewOnly: boolean }) {
  if (!owner && !viewOnly) return null;
  return <div className="members small muted">
    {owner && <span className="who"><Initial name={owner} small />{t('sharedByLine', { owner })}</span>}
    {viewOnly && <span className="state"><Eye size={14} aria-hidden="true" />{t('viewOnly')}</span>}
  </div>;
}

function AppsUsing({ me, place }: { me: Me; place: Place }) {
  const apps = me.apps.filter(app => app.roots.includes(place.root));
  if (!apps.length) return <span className="muted">{t('noApps')}</span>;
  return <span className="who"><span className="apps">{apps.slice(0, 6).map(app => <AppIcon key={app.id} app={app} />)}</span>
    {names(apps.map(app => app.name))}</span>;
}

export function Title({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return <div className="tbar"><div className="crumbs"><h1 className="h">{children}</h1></div>{right && <div className="tbar-r">{right}</div>}</div>;
}

/**
 * The Library: the folders everyone at home can be given, each with who can see it and the apps that use it; last, for an
 * admin, everything in each space.
 */
export function LibraryView({ me, phone, go }: ViewProps) {
  const places = libraryPlaces(me);
  const dashboard = me.dashboard.replace(/\/$/, '');
  const openPlace = (place: Place) => go({ view: 'files', path: `/${place.root}` });
  const appsOf = (place: Place) => names(me.apps.filter(app => app.roots.includes(place.root)).map(app => app.name));
  // A Library folder's size isn't known; a whole space's is.
  const sizes = places.some(place => typeof place.used_bytes === 'number');
  return (
    <main className="dmain">
      <Title right={me.person.admin && !phone ? <a className="btn ghost" href={`${dashboard}/settings/drive`}><Settings size={16} aria-hidden="true" />{t('manageInSettings')}</a> : undefined}>
        {t('library')}</Title>
      {!places.length ? <div className="empty"><Users size={40} aria-hidden="true" /><p className="muted">{t('libraryNone')}</p></div>
        : phone ? (
          <ul className="prows">{places.map(place => (
            <li key={place.root}><button type="button" className="prow-main" onClick={() => openPlace(place)}>
              <PlaceIcon icon={place.icon} size={22} className="fic k-folder" />
              <span className="grow"><span className="nm">{placeName(place.kind, place.name)}</span>
                <PlaceState place={place} />
                <span className="small muted"><span className="sr">{t('whoSees')}: </span><People place={place} /></span>
                {appsOf(place) && <span className="small muted">{t('usedByLine', { apps: appsOf(place) })}</span>}</span>
              <ChevronRight size={18} className="muted" aria-hidden="true" /></button></li>
          ))}</ul>
        ) : (
          <table className="ftable tall">
            <thead><tr><th>{t('name')}</th><th>{t('whoSees')}</th><th>{t('usedBy')}</th>{sizes && <th className="r">{t('size')}</th>}</tr></thead>
            <tbody>{places.map(place => (
              <tr key={place.root}>
                <td><button type="button" className="fn" onClick={() => openPlace(place)}><PlaceIcon icon={place.icon} className="fic k-folder" />
                  <span className="nmw"><span className="nm">{placeName(place.kind, place.name)}</span><PlaceState place={place} /></span></button></td>
                <td><People place={place} /></td>
                <td>{place.kind === 'space' ? null : <AppsUsing me={me} place={place} />}</td>
                {sizes && <td className="r muted num">{bytes(place.used_bytes)}</td>}
              </tr>
            ))}</tbody>
          </table>
        )}
      <p className="small muted foot">{t('libraryHint')}</p>
    </main>
  );
}

/**
 * Apps: the apps' own files (an app's files read with the person's own key: Nextcloud's files, Immich's albums), each
 * with how it stands. The folders apps share are the Library's.
 */
export function AppsView({ me, phone, go }: ViewProps) {
  const withFiles = me.apps.filter(app => app.files).sort((a, b) => a.files!.folder.localeCompare(b.files!.folder));
  const usesLibrary = libraryFolders(me).some(place => me.apps.some(app => app.roots.includes(place.root)));
  const top = appsRoot(me);
  const [states, setStates] = useState<Record<string, string> | null>(null);
  useEffect(() => {
    if (!top) return;
    let live = true;
    api.list(top).then(listing => {
      if (live) setStates(Object.fromEntries(listing.entries.map(entry => [entry.name, entry.state ?? ''])));
    }, () => { if (live) setStates({}); });
    return () => { live = false; };
  }, [top]);
  const openApp = (app: MeApp) => go({ view: 'files', path: `${top}/${app.files!.folder}` });
  const stateLine = (app: MeApp) => {
    const note = states ? stateNote(stateOf(states[app.files!.folder]), app, me) : null;
    return note ? note.text : appKindText(app.files!);
  };
  const stateActions = (app: MeApp) => {
    const note = states ? stateNote(stateOf(states[app.files!.folder]), app, me) : null;
    return note?.actions.map(action => <a key={action.label} className="lnk" href={action.href}>{action.label}</a>) ?? [];
  };
  const files = !withFiles.length ? null : (
    <section aria-labelledby="app-files">
      <h2 className="h sec" id="app-files">{t('appFilesTitle')}</h2>
      <p className="muted small lead">{t('appFilesHint')}</p>
      {phone ? (
        <ul className="prows">{withFiles.map(app => (
          <li key={app.id}><button type="button" className="prow-main" onClick={() => openApp(app)}>
            <AppIcon app={app} size={22} />
            <span className="grow"><span className="nm">{app.files!.folder}</span>
              <span className="small muted">{stateLine(app)}</span></span>
            <ChevronRight size={18} className="muted" aria-hidden="true" /></button></li>
        ))}</ul>
      ) : (
        <table className="ftable">
          <thead><tr><th>{t('app')}</th><th>{t('inIt')}</th><th className="act"><span className="sr">{t('actionsColumn')}</span></th></tr></thead>
          <tbody>{withFiles.map(app => (
            <tr key={app.id}>
              <td><button type="button" className="fn" onClick={() => openApp(app)}><AppIcon app={app} /><span className="nm">{app.files!.folder}</span></button></td>
              <td className="muted"><span className="statew">{stateLine(app)}{stateActions(app).length > 0 && <span className="links">{stateActions(app)}</span>}</span></td>
              <td className="r"><button type="button" className="btn ghost" onClick={() => openApp(app)}>{t('open')}</button></td>
            </tr>
          ))}</tbody>
        </table>
      )}
    </section>
  );
  return (
    <main className="dmain">
      <Title>{t('apps')}</Title>
      {!files && <div className="empty"><Store size={40} aria-hidden="true" /><p className="muted">{t('appsNone')}</p>
        {usesLibrary && <p className="muted">{rich('appsInLibrary', {}, text => <a className="lnk" href="/library"
          onClick={event => { if (!plainClick(event)) return; event.preventDefault(); go({ view: 'library' }); }}>{text}</a>)}</p>}</div>}
      {files}
      {!!me.apps.length && (
        <div className="applinks">
          {me.apps.filter(app => app.url).map(app => (
            <a key={app.id} className="btn ghost" href={app.url}><AppIcon app={app} size={18} />{t('openIn', { app: app.name })}</a>
          ))}
        </div>
      )}
    </main>
  );
}

/** Who deleted something, where that wasn't the person ('' where it was). */
export function whoDeleted(item: TrashItem): string {
  // (An earlier version nobody deleted: an app saved over it.)
  if (item.replaced) return '';
  if (item.by) return t('deletedBy', { name: item.by });
  // Someone who is no longer here. What the person deleted from another's folder isn't theirs to delete for good either.
  return !item.mine && !item.path.startsWith('/with-me/') ? t('deletedBySomeone') : '';
}

/** Where something in the trash was, in the names people see. */
export function trashPlace(item: TrashItem, places: Place[]): string {
  const dir = parentOf(item.path);
  const root = dir.split('/')[1];
  const place = places.find(entry => entry.root === root);
  // (Something others share is under its share's id, which people never see.)
  const rest = dir.split('/').slice(place?.kind === 'with-me' ? 3 : 2);
  return [placeName(place?.kind, place?.name ?? item.place ?? root), ...rest].join(' / ');
}

/** Trash: what was deleted, for 30 days. */
export function TrashView({ me, phone, toast, onChanged }: ViewProps) {
  const [items, setItems] = useState<TrashItem[] | null>(null);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState<{ item?: TrashItem } | null>(null);
  const [menu, setMenu] = useState<{ anchor: HTMLElement; item: TrashItem } | null>(null);
  const load = useCallback(async () => {
    try {
      const answer = await api.trash();
      setItems(answer.items.sort((a, b) => b.deleted.localeCompare(a.deleted)));
      setError('');
    } catch (err) {
      setItems([]);
      setError(errorText(err));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const restore = async (item: TrashItem) => {
    try {
      const failed = firstError((await api.restore([item.id])).results);
      if (failed) throw failed;
      toast(t('restored', { name: item.name }));
      onChanged?.();
      await load();
    } catch (err) {
      toast(errorText(err));
    }
  };
  const where = (item: TrashItem) => trashPlace(item, me.places);
  return (
    <main className="dmain">
      <Title right={items?.some(item => item.mine) ? <button type="button" className="btn" onClick={() => setConfirm({})}><Trash2 size={16} aria-hidden="true" />{t('emptyTrash')}</button> : undefined}>
        {t('trash')}</Title>
      <p className="muted small lead">{t('trashHint', { days: me.trash_days })}{me.places.some(place => place.versions) && <> {t('trashOlder', { days: OLDER_DAYS })}</>}</p>
      {items === null ? <p className="muted pad">{t('loading')}</p>
        : error ? <p className="err pad" role="alert">{error}</p>
          : !items.length ? <div className="empty"><Trash2 size={40} aria-hidden="true" /><p className="muted">{t('trashEmpty')}</p></div>
            : phone ? (
              <ul className="prows">{items.map(item => (
                <li key={item.id}><div className="prow-main">
                  <KindIcon kind={kindOf(item.name, item.dir)} size={22} />
                  <span className="grow"><span className="nm">{item.name}</span><span className="small muted">{item.replaced ? `${t('earlierVersion')}, ` : ''}{where(item)}, {when(item.deleted)}</span>
                    {whoDeleted(item) && <span className="small muted">{whoDeleted(item)}</span>}</span></div>
                  <button type="button" className="ib" aria-label={t('actions', { name: item.name })} aria-haspopup="menu"
                    onClick={event => setMenu({ anchor: event.currentTarget, item })}><Ellipsis size={18} /></button></li>
              ))}</ul>
            ) : (
              <table className="ftable">
                <thead><tr><th>{t('name')}</th><th>{t('originalFolder')}</th><th>{t('deleted')}</th><th className="r">{t('size')}</th><th /></tr></thead>
                <tbody>{items.map(item => (
                  <tr key={item.id}>
                    <td><span className="fn"><KindIcon kind={kindOf(item.name, item.dir)} /><span className="nmw"><span className="nm">{item.name}</span>
                      {item.replaced && <span className="small muted">{t('earlierVersion')}</span>}</span></span></td>
                    <td className="muted">{where(item)}</td>
                    <td className="muted" title={t('expires', { date: new Date(item.expires).toLocaleDateString(currentLanguage()) })}>
                      {when(item.deleted)}{whoDeleted(item) && <div className="small">{whoDeleted(item)}</div>}</td>
                    <td className="r muted num">{item.dir ? '' : bytes(item.size)}</td>
                    <td className="r nowrap">
                      <button type="button" className="btn ghost" onClick={() => void restore(item)}><RotateCcw size={16} aria-hidden="true" />{t('restore')}</button>
                      {item.mine && <button type="button" className="ib" aria-label={t('deleteForever')} title={t('deleteForever')}
                        onClick={() => setConfirm({ item })}><Trash2 size={16} /></button>}
                    </td>
                  </tr>
                ))}</tbody>
              </table>
            )}
      {menu && <Menu anchor={menu.anchor} label={t('actions', { name: menu.item.name })} onClose={() => setMenu(null)} items={[
        { label: t('restore'), icon: <RotateCcw size={16} />, onSelect: () => void restore(menu.item) },
        ...(menu.item.mine ? [{ label: t('deleteForever'), icon: <Trash2 size={16} />, danger: true, onSelect: () => setConfirm({ item: menu.item }) }] : []),
      ]} />}
      {confirm && (
        <ConfirmDialog title={confirm.item ? t('deleteForever') : t('emptyTrash')}
          text={confirm.item ? t('deleteForeverConfirm', { name: confirm.item.name }) : t('emptyTrashConfirm')}
          more={(confirm.item ? keepsVersions(me, confirm.item.path) : me.places.some(place => place.versions)) ? t('deletedStillOlder', { days: OLDER_DAYS }) : ''}
          action={confirm.item ? t('deleteForever') : t('emptyTrash')} onClose={() => setConfirm(null)}
          onConfirm={async () => {
            const answer = confirm.item ? await api.purge([confirm.item.id]) : await api.emptyTrash();
            await load();
            const failed = firstError(answer.results);
            if (failed) throw failed;
          }} />
      )}
    </main>
  );
}

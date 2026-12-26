import { Star } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { Me, Place, SidebarOrder } from './api';
import { t } from './i18n';
import { usage } from './format';
import { AppIcon, AppsIcon, AppWindow, ChevronRight, ChevronUp, ChevronDown, Clock, Ellipsis, Folder, HandHelping, House, Laptop, PlaceIcon, RotateCcw, Trash2, Users } from './icons';
import { appsRoot } from './appfiles';
import { inWithMe, rootOf, urlOf } from './routes';
import { keptOrder, libraryKey, movedTo, NO_ORDER, sidebarLists, type EntryKey } from './sidebar';
import { BRANCH_MAX, branchFolders, LIBRARY, onTree, readBranch, retryBranch, setOpen, startTree, treeState, wayTo } from './tree';
import { Menu, Meter, plainClick, type MenuItem } from './ui';
import type { Route } from './views';

/** What every row of the tree needs to know. */
interface Side {
  go: (route: Route) => void;
  /** The folder the page shows ("" on another page), and the branches on the way to it. */
  at: string;
  isOpen: (path: string) => boolean;
  toggle: (path: string) => void;
}

const inside = (path: string, top: string) => path === top || path.startsWith(`${top}/`);

/** A row: the arrow that opens it in place (when it holds folders), its name, which opens its page, and its menu. */
function Row({ side, depth, target, label, icon, on, exact, branch, menu }: {
  side: Side; depth: number; target: Route; label: string; icon: ReactNode; on: boolean; exact: boolean;
  /** The path (or name) its branch is kept under; absent for a row that holds no folders. */
  branch?: string;
  menu?: ReactNode;
}) {
  const open = !!branch && side.isOpen(branch);
  return (
    <div className={`nrow${on ? ' on' : ''}`} style={{ paddingLeft: depth * 14 }}>
      {branch ? <button type="button" className="twist" aria-expanded={open} aria-label={t('foldersIn', { name: label })} title={t('foldersIn', { name: label })}
        onClick={() => side.toggle(branch)}><ChevronRight size={16} aria-hidden="true" /></button> : <span className="twist" />}
      <a className={`nav${depth ? ' in' : ''}${on ? ' on' : ''}`} href={urlOf(target)} title={label} aria-current={on ? exact ? 'page' : 'true' : undefined}
        onClick={event => { if (!plainClick(event)) return; event.preventDefault(); side.go(target); }}>{icon}<span>{label}</span></a>
      {menu}
    </div>
  );
}

/** A folder (a place, an app's folder or one in them), with its own folders under it when it is open. */
function FolderRow({ side, path, depth, label, icon, plain, menu }: {
  side: Side; path: string; depth: number; label: string; icon?: ReactNode; menu?: ReactNode;
  /** It stays a link: what it holds isn't folders, or can't be read now. */
  plain?: boolean;
}) {
  const { branches } = useSyncExternalStore(onTree, treeState, treeState);
  const open = !plain && side.isOpen(path);
  const here = inside(side.at, path);
  // The mark is on the row nearest to where the person is: a closed branch stands for what is in it.
  const next = here && side.at !== path ? side.at.slice(path.length + 1).split('/')[0] : '';
  const deeper = open && !!next && !!branches.get(path)?.folders?.includes(next);
  return <>
    <Row side={side} depth={depth} target={{ view: 'files', path }} label={label} icon={icon ?? <Folder size={18} aria-hidden="true" />}
      on={here && !deeper} exact={side.at === path} branch={plain ? undefined : path} menu={menu} />
    {open && <FolderBranch side={side} path={path} depth={depth + 1} next={next} />}
  </>;
}

/** The folders in a folder: read when it is opened. */
function FolderBranch({ side, path, depth, next }: { side: Side; path: string; depth: number; next: string }) {
  const { branches } = useSyncExternalStore(onTree, treeState, treeState);
  const { folders, error } = branches.get(path) ?? {};
  useEffect(() => { void readBranch(path); }, [path]);
  const indent = { paddingLeft: depth * 14 + 28 };
  if (error) {
    return <div className="side-note small" style={indent} role="alert"><span>{error}</span>{' '}
      <button type="button" className="lnkb lnk" onClick={() => void retryBranch(path)}>{t('retry')}</button></div>;
  }
  if (!folders) return <div className="side-note small" style={indent} role="status">{t('loading')}</div>;
  if (!folders.length) return <div className="side-note small" style={indent}>{t('noFolders')}</div>;
  const all: Route = { view: 'files', path };
  return (
    <ul>
      {branchFolders(folders, next).map(name => <li key={name}><FolderRow side={side} path={`${path}/${name}`} depth={depth} label={name} /></li>)}
      {folders.length > BRANCH_MAX && <li className="side-note small" style={indent}><a className="lnk" href={urlOf(all)}
        onClick={event => { if (!plainClick(event)) return; event.preventDefault(); side.go(all); }}>{t('showAllFolders', { count: folders.length })}</a></li>}
    </ul>
  );
}

/** The arrow keys, as in a computer's folder tree: up and down the names, right opens, left closes or goes up. */
function onTreeKey(event: React.KeyboardEvent<HTMLElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const link = (event.target as HTMLElement).closest('.nrow')?.querySelector<HTMLElement>('a.nav');
  if (!link) return;
  const links = [...event.currentTarget.querySelectorAll<HTMLElement>('.nrow a.nav')];
  const at = links.indexOf(link);
  const item = link.closest('li')!;
  const twist = item.querySelector<HTMLElement>(':scope > .nrow > button.twist');
  const open = twist?.getAttribute('aria-expanded') === 'true';
  let to: HTMLElement | null | undefined;
  switch (event.key) {
    case 'ArrowDown': to = links[at + 1]; break;
    case 'ArrowUp': to = links[at - 1]; break;
    case 'Home': to = links[0]; break;
    case 'End': to = links[links.length - 1]; break;
    case 'ArrowRight':
      if (!twist) return;
      if (open) to = item.querySelector<HTMLElement>(':scope > ul a.nav');
      else twist.click();
      break;
    case 'ArrowLeft':
      if (twist && open) twist.click();
      else to = item.parentElement?.closest('li')?.querySelector<HTMLElement>(':scope > .nrow > a.nav');
      break;
    default: return;
  }
  event.preventDefault();
  to?.focus();
}

type List = 'entries' | 'library';

/** The rows of one list (the entries, or the Library's folders) that the person can put in their own order. */
function useOrder({ list, keys, label, order, onOrder, say }: {
  list: List; keys: string[]; label: (key: string) => string; order: SidebarOrder; onOrder: (order: SidebarOrder) => void; say: (text: string) => void;
}) {
  const [menu, setMenu] = useState<{ anchor: HTMLElement; key: string } | null>(null);
  const [drag, setDrag] = useState<string | null>(null);
  const [drop, setDrop] = useState<{ key: string; after: boolean } | null>(null);
  // A row that was moved from its menu keeps the keyboard: moving it in the page took the focus away.
  const moved = useRef('');
  useEffect(() => {
    if (!moved.current) return;
    document.querySelector<HTMLElement>(`[data-side="${CSS.escape(`${list}:${moved.current}`)}"] > .nrow > .side-menu`)?.focus();
    moved.current = '';
  });
  const put = (next: string[], key: string) => {
    if (next.join('\n') === keys.join('\n')) return;
    onOrder({ ...order, [list]: keptOrder(next, order[list]) });
    say(t('movedToPlace', { name: label(key), place: next.indexOf(key) + 1, count: next.length }));
  };
  const step = (key: string, by: 1 | -1) => {
    moved.current = key;
    put(movedTo(keys, key, keys[keys.indexOf(key) + by], by > 0), key);
  };
  const items = (key: string): Array<MenuItem | 'separator'> => {
    const at = keys.indexOf(key);
    const moves: MenuItem[] = [
      ...(at > 0 ? [{ label: t('moveUp'), icon: <ChevronUp size={16} />, onSelect: () => step(key, -1) }] : []),
      ...(at < keys.length - 1 ? [{ label: t('moveDown'), icon: <ChevronDown size={16} />, onSelect: () => step(key, 1) }] : []),
    ];
    const changed = order.entries.length > 0 || order.library.length > 0;
    return changed ? [...moves, 'separator', { label: t('usualOrder'), icon: <RotateCcw size={16} />, onSelect: () => {
      moved.current = key;
      onOrder(NO_ORDER);
      say(t('usualOrderBack'));
    } }] : moves;
  };
  const place = (event: React.DragEvent<HTMLElement>, key: string) => {
    const row = event.currentTarget.querySelector('.nrow')!.getBoundingClientRect();
    return { key, after: event.clientY > row.top + row.height / 2 };
  };
  /** What makes a row's item one that can be dragged to another place in its list. */
  const itemProps = (key: string) => ({
    'data-side': `${list}:${key}`,
    className: drop?.key === key ? drop.after ? 'drop-after' : 'drop-before' : undefined,
    onDragStart: (event: React.DragEvent<HTMLElement>) => {
      // (A folder in an open branch is a link like any other.)
      if ((event.target as HTMLElement).closest('li') !== event.currentTarget) return;
      event.stopPropagation();
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', label(key));
      setDrag(key);
    },
    onDragOver: (event: React.DragEvent<HTMLElement>) => {
      if (drag === null) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      const next = place(event, key);
      setDrop(now => now?.key === next.key && now.after === next.after ? now : next);
    },
    onDrop: (event: React.DragEvent<HTMLElement>) => {
      if (drag === null) return;
      event.preventDefault();
      event.stopPropagation();
      const { after } = place(event, key);
      put(movedTo(keys, drag, key, after), drag);
      setDrag(null);
      setDrop(null);
    },
    onDragEnd: () => { setDrag(null); setDrop(null); },
  });
  const button = (key: string) => keys.length < 2 ? undefined : (
    <button type="button" className={`side-menu${menu?.key === key ? ' on' : ''}`} aria-label={t('orderOf', { name: label(key) })} title={t('orderOf', { name: label(key) })}
      aria-haspopup="menu" onClick={event => setMenu(menu ? null : { anchor: event.currentTarget, key })}><Ellipsis size={16} aria-hidden="true" /></button>
  );
  return {
    itemProps, button,
    menu: menu && <Menu anchor={menu.anchor} label={t('orderOf', { name: label(menu.key) })} items={items(menu.key)} onClose={() => setMenu(null)} />,
  };
}

/**
 * Drive's sidebar on a desktop: Home, Shared with me, Recent, Starred, Apps, the Library with its folders under it,
 * then Trash, in the person's own order; Home, the Library's folders and apps' folders open in place. At its foot the
 * space used and Connect your computer.
 */
export function Sidebar({ me, route, go, order = me.sidebar ?? NO_ORDER, onOrder, onConnect, onDefaults }: {
  me: Me; route: Route; go: (route: Route) => void;
  order?: SidebarOrder; onOrder: (order: SidebarOrder) => void; onConnect: () => void;
  /** Absent while no app opens files. */
  onDefaults?: () => void;
}) {
  startTree(me.person.id);
  const { open } = useSyncExternalStore(onTree, treeState, treeState);
  const home = me.places.find(place => place.kind === 'home');
  const { entries, library } = useMemo(() => sidebarLists(me, order), [me, order]);
  const at = route.view === 'files' || route.view === 'older' ? route.path : '';
  const apps = appsRoot(me);
  const withFiles = me.apps.filter(app => app.files).sort((a, b) => a.files!.folder.localeCompare(b.files!.folder));

  // The way to the folder the page shows is open while it shows it, unless the person closes a part of it.
  const [shut, setShut] = useState<{ at: string; paths: string[] }>({ at, paths: [] });
  const closed = shut.at === at ? shut.paths : [];
  const way = at ? [...wayTo(at), ...(library.some(place => place.root === rootOf(route)) ? [LIBRARY] : [])] : [];
  const isOpen = (path: string) => !closed.includes(path) && (open.has(path) || way.includes(path));
  const toggle = (path: string) => {
    const now = isOpen(path);
    if (now) setShut({ at, paths: [...closed, path] });
    else setShut({ at, paths: closed.filter(other => other !== path) });
    setOpen(path, !now);
  };
  const side: Side = { go, at, isOpen, toggle };

  const [said, setSaid] = useState('');
  const say = (text: string) => setSaid(text);
  const words: Record<EntryKey, string> = {
    home: t('home'), 'with-me': t('withMe'), recent: t('recent'), starred: t('starred'), apps: t('apps'), library: t('library'), trash: t('trash'),
  };
  const nameOf = new Map(library.map(place => [libraryKey(place), place.name]));
  const top = useOrder({ list: 'entries', keys: entries, label: key => words[key as EntryKey], order, onOrder, say });
  const folders = useOrder({ list: 'library', keys: library.map(libraryKey), label: key => nameOf.get(key) ?? key, order, onOrder, say });

  const placeRow = (place: Place, depth: number, label: string, icon: ReactNode, menu: ReactNode) =>
    <FolderRow side={side} path={`/${place.root}`} depth={depth} label={label} icon={icon} plain={!place.mounted || place.unavailable} menu={menu} />;
  const plainRow = (target: Route, key: EntryKey, icon: ReactNode, on: boolean) =>
    <Row side={side} depth={0} target={target} label={words[key]} icon={icon} on={on} exact={on} menu={top.button(key)} />;
  const entry = (key: EntryKey) => {
    switch (key) {
      case 'home': return home && placeRow(home, 0, words.home, <House size={18} aria-hidden="true" />, top.button(key));
      case 'with-me': return plainRow({ view: 'with-me' }, key, <HandHelping size={18} aria-hidden="true" />, inWithMe(me, route));
      case 'recent': return plainRow({ view: 'recent' }, key, <Clock size={18} aria-hidden="true" />, route.view === 'recent');
      case 'starred': return plainRow({ view: 'starred' }, key, <Star size={18} aria-hidden="true" />, route.view === 'starred');
      case 'trash': return plainRow({ view: 'trash' }, key, <Trash2 size={18} aria-hidden="true" />, route.view === 'trash');
      case 'apps': {
        const branch = withFiles.length ? apps : undefined;
        const opened = !!branch && isOpen(branch);
        const inApp = !!apps && inside(at, apps);
        const shown = opened && withFiles.some(app => inside(at, `${apps}/${app.files!.folder}`));
        return <>
          <Row side={side} depth={0} target={{ view: 'apps' }} label={words.apps} icon={<AppsIcon />} on={route.view === 'apps' || inApp && !shown}
            exact={route.view === 'apps'} branch={branch} menu={top.button(key)} />
          {opened && <ul>{withFiles.map(app => <li key={app.id}><FolderRow side={side} path={`${apps}/${app.files!.folder}`} depth={1}
            label={app.files!.folder} icon={<AppIcon app={app} size={18} />} plain={app.files!.view !== 'files'} /></li>)}</ul>}
        </>;
      }
      case 'library': {
        const branch = library.length ? LIBRARY : undefined;
        const opened = !!branch && isOpen(branch);
        const inIt = library.some(place => inside(at, `/${place.root}`));
        return <>
          <Row side={side} depth={0} target={{ view: 'library' }} label={words.library} icon={<Users size={18} aria-hidden="true" />}
            on={route.view === 'library' || inIt && !opened} exact={route.view === 'library'} branch={branch} menu={top.button(key)} />
          {opened && <ul>{library.map(place => <li key={place.root} {...folders.itemProps(libraryKey(place))}>
            {placeRow(place, 1, place.name, <PlaceIcon icon={place.icon} />, folders.button(libraryKey(place)))}</li>)}</ul>}
        </>;
      }
    }
  };
  return (
    <aside className="dside" aria-label={t('drive')}>
      <nav onKeyDown={onTreeKey}>
        <ul>{entries.map((key, index) => <li key={key} {...top.itemProps(key)}>
          {key === 'trash' && index === entries.length - 1 && <div className="side-gap" />}
          {entry(key)}</li>)}</ul>
      </nav>
      {top.menu}
      {folders.menu}
      <div className="sr" role="status">{said}</div>
      <div className="dside-foot">
        {home?.used_bytes !== null && home?.used_bytes !== undefined && <>
          <div className="small">{usage(home.used_bytes, home.limit_bytes)}</div>
          <Meter used={home.used_bytes} limit={home.limit_bytes} />
        </>}
        {onDefaults && <button type="button" className="nav" onClick={onDefaults}><AppWindow size={18} aria-hidden="true" /><span>{t('defaultApps')}</span></button>}
        <button type="button" className="nav" onClick={onConnect}><Laptop size={18} aria-hidden="true" /><span>{t('connect')}</span></button>
      </div>
    </aside>
  );
}

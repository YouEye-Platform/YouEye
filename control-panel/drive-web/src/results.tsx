import { useEffect, useRef, useState } from 'react';
import { Star } from 'lucide-react';
import { call, type Me, type SearchEntry, type SearchResult } from './api';
import { Clock, Ellipsis, KindIcon } from './icons';
import { t } from './i18n';
import { bytes, kindOf, when } from './format';
import { errorText } from './errors';
import { useItemActions } from './actions';
import { sendTargets } from './appfiles';
import { previewKind, type MediaFile } from './media';
import { keepsVersions } from './places';
import { changed, locationOf, recentGroups, recentPath, resultNotes, searchPath, type Collection } from './search';
import { StarMark, useStars, type Stars } from './stars';
import { Menu, Tabs, type MenuItem } from './ui';
import { filesURL, folderMenu, openFile, openItems, parentOf, Title, useViewer, WITH_ME_URL, type Route, type ViewProps } from './views';

/** An answer to a search, or Recent's; asked again while Drive still looks through the files. Until a new one is there the last answer stays (an error does not): `url` is what it answers. */
export function useResults(url: string, tick: number) {
  const [data, setData] = useState<{ url: string; answer?: SearchResult; error?: string }>();
  useEffect(() => {
    if (!url) return;
    let active = true;
    const load = async () => {
      try {
        const answer = await call<SearchResult>('GET', url, undefined, 20000);
        if (!active) return;
        setData({ url, answer });
        if (answer.partial) timer = setTimeout(load, 5000);
      } catch (err) {
        if (active) setData({ url, error: errorText(err) });
      }
    };
    let timer = setTimeout(load, url.startsWith('/api/search?') ? 200 : 0);
    return () => { active = false; clearTimeout(timer); };
  }, [url, tick]);
  return url && (data?.url === url || data?.answer) ? data : undefined;
}

export interface ResultListProps {
  me: Pick<Me, 'places'>;
  phone: boolean;
  kind: Collection | 'search';
  query: string;
  answer?: SearchResult;
  error?: string;
  now?: Date;
  /** The one whose menu is open. */
  current?: SearchEntry;
  onMenu: (anchor: HTMLElement, file: SearchEntry) => void;
  onShow: (file: SearchEntry) => void;
  onOpen: (file: SearchEntry) => void;
  onRemove: (file: SearchEntry) => void;
  starred: (path: string) => boolean;
}

/** Search results, Recent or Starred, drawn from an answer: a table on a computer and rows on a phone. */
export function ResultList({ me, phone, kind, query, answer, error, now, current, onMenu, onShow, onOpen, onRemove, starred }: ResultListProps) {
  if (error) return <p className="err pad" role="alert">{error}</p>;
  if (!answer) return <p className="muted pad" role="status">{t('loading')}</p>;
  const groups = kind === 'recent' ? recentGroups(answer.entries, now) : [{ group: '', files: answer.entries }];
  const EmptyIcon = kind === 'recent' ? Clock : Star;
  const locate = (file: SearchEntry) => locationOf(file, me.places);
  const action = (file: SearchEntry) => file.missing
    ? <button type="button" className="btn ghost" onClick={() => onRemove(file)}>{t('removeStar')}</button>
    : <button type="button" className={`ib${current === file ? ' on' : ''}`} aria-label={t('actions', { name: file.name })} aria-haspopup="menu"
      onClick={event => onMenu(event.currentTarget, file)}><Ellipsis size={18} /></button>;
  const name = (file: SearchEntry) => <span className="nmr"><span className="nm">{file.name}</span>{starred(file.path) && <StarMark />}</span>;
  const size = (file: SearchEntry) => file.dir ? '' : bytes(file.size);
  // A double-click is two clicks: only the first opens.
  const open = (event: React.MouseEvent, file: SearchEntry) => { if (event.detail < 2) onOpen(file); };
  return <>
    {!answer.entries.length && !answer.partial && (kind === 'search'
      ? <p className="muted pad">{t('emptySearch', { query })}</p>
      : <div className="empty"><EmptyIcon size={40} aria-hidden="true" /><p className="muted">{t(kind === 'recent' ? 'recentEmpty' : 'starredEmpty')}</p></div>)}
    {!!answer.entries.length && (phone ? groups.map(({ group, files }) => <section key={group} className="rgroup results">
      {group && <h2 className="rgroup-h">{t(`recentGroups.${group}`)}</h2>}
      <ul className="prows">{files.map(file => <li key={file.path}>
        {file.missing ? <div className="prow-main missing"><KindIcon kind={kindOf(file.name, file.dir)} size={22} />
          <span className="grow"><span className="nm">{file.name}</span>
            <span className="small muted">{t('recentIn', { folder: locate(file) })}</span>
            <span className="small muted">{t('starMissing')}</span></span></div>
          : <button type="button" className="prow-main" onClick={event => open(event, file)}>
            <KindIcon kind={kindOf(file.name, file.dir)} size={22} />
            <span className="grow">{name(file)}
              <span className="small muted">{t('recentIn', { folder: locate(file) })}, {when(changed(file))}{!file.dir && `, ${size(file)}`}</span></span>
          </button>}
        {action(file)}
      </li>)}</ul>
    </section>) : <table className="ftable results">
      <thead><tr><th>{t('name')}</th><th>{t('folder')}</th><th className="c-when">{t('changed')}</th><th className="r c-size">{t('size')}</th>
        <th className="act"><span className="sr">{t('actionsColumn')}</span></th></tr></thead>
      {groups.map(({ group, files }) => <tbody key={group}>
        {group && <tr><th scope="rowgroup" colSpan={5}>{t(`recentGroups.${group}`)}</th></tr>}
        {files.map(file => <tr key={file.path} className={current === file ? 'sel' : ''}>
          {file.missing ? <><td className="missing"><span className="fn"><KindIcon kind={kindOf(file.name, file.dir)} />{file.name}</span></td>
            <td colSpan={3} className="missing"><span className="muted">{locate(file)}</span>
            <div className="small muted">{t('starMissing')}</div></td></> : <>
            <td><button type="button" className="fn" onClick={event => open(event, file)}><KindIcon kind={kindOf(file.name, file.dir)} />{name(file)}</button></td>
            <td><a className="muted lnkq" href={isTopShared(me, file) ? WITH_ME_URL : filesURL(file.folder)}
              onClick={event => { if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) { event.preventDefault(); onShow(file); } }}>{locate(file)}</a></td>
            <td className="muted c-when">{when(changed(file))}</td>
            <td className="r muted num c-size">{size(file)}</td></>}
          <td className="act">{action(file)}</td>
        </tr>)}
      </tbody>)}
    </table>)}
    {resultNotes(answer, kind).map(note => <p role="status" key={note} className="small muted foot">{note}</p>)}
  </>;
}

/** Whether it is shared by itself: it is listed in Shared with me, not in a folder. */
function isTopShared(me: Pick<Me, 'places'>, file: SearchEntry) {
  return !!file.top && me.places.some(place => place.kind === 'with-me' && file.folder === `/${place.root}`);
}

/** The results with all that can be done with them: opened, shown in their folder, starred, changed where that is allowed. */
export function Results({ me, phone, go, toast, onChanged, kind, query = '', answer, error, busy, stars, files, onShow, onRetry, reload }: Pick<ViewProps, 'me' | 'phone' | 'go' | 'toast' | 'onChanged' | 'files'> & {
  kind: Collection | 'search';
  query?: string;
  answer?: SearchResult;
  error?: string;
  /** The answer is to what was asked before; the new one is on its way. */
  busy?: boolean;
  stars: Stars;
  /** Shows a file where it lies, for a page that is already there. */
  onShow?: (route: Route & { view: 'files' }) => boolean;
  onRetry?: () => void;
  reload: () => Promise<void>;
}) {
  const [menu, setMenu] = useState<{ anchor: HTMLElement; file: SearchEntry } | null>(null);
  // What stays in the viewer, at its place, until it is closed: in Starred what lost its star there, and what was opened
  // from the last answer while a new one was on its way.
  const [held, setHeld] = useState<Array<{ file: SearchEntry; at: number }>>([]);
  const actions = useItemActions({ me, go, toast, onChanged, reload: async () => { setHeld([]); await reload(); } });
  const hold = (path: string) => {
    const at = listed.findIndex(file => file.path === path);
    if (kind === 'starred' && at >= 0) setHeld(before => before.some(({ file }) => file.path === path) ? before : [...before, { file: listed[at], at }]);
  };
  const here = (file: SearchEntry) => ({ path: file.path, entry: file });
  const goTo = (route: Route & { view: 'files' }) => { if (!onShow?.(route)) go(route); };
  const show = (file: SearchEntry) => isTopShared(me, file) ? go({ view: 'with-me' }) : goTo({ view: 'files', path: file.folder, select: file.name });
  const menuItems = (file: SearchEntry): Array<MenuItem | 'separator'> => {
    const change = !file.read_only && !file.top;
    const { saveToHome } = actions;
    return folderMenu(file, {
      path: parentOf(file.path), change, share: me.places.some(place => place.kind === 'home' && file.path.startsWith(`/${place.root}/`)),
      older: keepsVersions(me, file.path), openWith: openItems(files, me, file.path, file.name), targets: sendTargets(me), open: () => goTo({ view: 'files', path: file.path }), show: () => show(file),
      star: { on: stars.starred(file.path), toggle: () => { hold(file.path); void stars.toggle(file.path); } },
      saveToHome: saveToHome && (() => saveToHome(here(file))), sendTo: (_, target) => actions.sendTo(here(file), target), remove: () => actions.remove(here(file)),
      ask: asked => actions.ask(asked, here(file), change ? file.folder : null),
    });
  };
  const media = (file: SearchEntry): MediaFile => ({ path: file.path, entry: file, person: me.person.id });
  // The files in the order shown: Recent's by its groups.
  const listed = (kind === 'recent' ? recentGroups(answer?.entries ?? []).flatMap(group => group.files) : answer?.entries ?? []).filter(file => !file.missing);
  const last = [...listed];
  // (From the top: each place was counted with those above it still there.)
  for (const { file, at } of [...held].sort((a, b) => a.at - b.at)) if (!listed.some(other => other.path === file.path)) listed.splice(at, 0, file);
  const viewer = useViewer(error || !answer ? null : listed.map(media), file => menuItems(file.entry as SearchEntry), path => stars.button(path, () => hold(path)),
    file => (file.entry as SearchEntry).read_only ? undefined : () => files.edit(file.path));
  const open = (file: SearchEntry) => {
    if (file.dir) goTo({ view: 'files', path: file.path });
    else files.open(file.path, file.name, () => openHere(file));
  };
  /** Drive's own way. */
  const openHere = (file: SearchEntry) => {
    if (previewKind(file)) { setHeld(busy ? last.map((file, at) => ({ file, at })) : []); viewer.open(media(file)); }
    // What Drive can't show is shown where it lies. (A file shared by itself lies in no folder: it downloads, as in Shared with me.)
    else if (isTopShared(me, file)) openFile(file.path);
    else show(file);
  };
  // A row that goes away with its star takes the keyboard's place along: then the row that is there now has it.
  const list = useRef<HTMLDivElement>(null);
  const used = useRef<{ path: string; at: number }>(undefined);
  const use = ({ path }: SearchEntry) => { used.current = { path, at: answer!.entries.findIndex(entry => entry.path === path) }; };
  const covered = !!viewer.viewer || !!menu;
  useEffect(() => {
    if (kind !== 'starred' || covered || !used.current || !answer) return;
    const { path, at } = used.current;
    if (answer.entries.some(entry => entry.path === path)) return;
    used.current = undefined;
    if (document.activeElement !== document.body) return;
    const rows = list.current!.querySelectorAll('li, tbody tr');
    (rows[Math.min(at, rows.length - 1)]?.querySelector('button') ?? list.current)!.focus();
  }, [kind, covered, answer]);
  return <>
    <div ref={list} tabIndex={-1} className="result-list" aria-busy={busy}>
      <ResultList me={me} phone={phone} kind={kind} query={query} answer={answer} error={error} current={menu?.file} starred={stars.starred}
        onMenu={(anchor, file) => { files.look(); use(file); setMenu({ anchor, file }); }} onOpen={file => { use(file); open(file); }} onShow={show}
        onRemove={file => { use(file); void stars.toggle(file.path); }} />
    </div>
    {error && onRetry && <button type="button" className="btn" onClick={onRetry}>{t('retry')}</button>}
    {viewer.viewer}
    {menu && <Menu anchor={menu.anchor} label={t('actions', { name: menu.file.name })} items={menuItems(menu.file)} onClose={() => setMenu(null)} />}
    {actions.dialog}
  </>;
}

/** What a folder's search field finds in every place the person can see. */
export function SearchResults({ query, tick, stars, reload, ...props }: Pick<ViewProps, 'me' | 'phone' | 'go' | 'toast' | 'onChanged' | 'files'> & {
  query: string; tick: number; stars: Stars; onShow: (route: Route & { view: 'files' }) => boolean; reload: () => Promise<void>;
}) {
  const [again, setAgain] = useState(0);
  const url = searchPath(query);
  const found = useResults(url ?? '', tick + again);
  // (While a name is typed, the last answer stands, with the name it was for.)
  const asked = found && new URLSearchParams(found.url.slice(found.url.indexOf('?'))).get('q');
  const retry = () => setAgain(value => value + 1);
  return <Results {...props} kind="search" query={asked ?? query.trim()} busy={!!url && !!found && found.url !== url} answer={found?.answer} error={url === null ? t('wordLimit') : found?.error} stars={stars}
    onRetry={url === null ? undefined : retry} reload={async () => { retry(); await reload(); }} />;
}

/** On a phone Recent and Starred are one place, with a switch at its top. */
export function CollectionTabs({ kind, onKind }: { kind: Collection; onKind: (kind: Collection) => void }) {
  return <Tabs id="collection" label={t('recent')} tabs={[['recent', t('recent')], ['starred', t('starred')]]} tab={kind} onTab={onKind} />;
}

/** Recent (the files changed lately in Home and the Library) and Starred (what the person comes back to). */
export function CollectionView({ kind, ...props }: ViewProps & { kind: Collection }) {
  const { phone, go, toast, tick } = props;
  const [homeOnly, setHomeOnly] = useState(false);
  const [again, setAgain] = useState(0);
  const stars = useStars(tick + again, toast);
  const recent = useResults(kind === 'recent' ? recentPath(homeOnly) : '', tick + again);
  const data = kind === 'recent' ? recent : stars;
  const reload = async () => setAgain(value => value + 1);
  const scope = kind === 'recent' && <div className="seg">
    <button type="button" className={!homeOnly ? 'on' : ''} aria-pressed={!homeOnly} onClick={() => setHomeOnly(false)}>{t('everywhere')}</button>
    <button type="button" className={homeOnly ? 'on' : ''} aria-pressed={homeOnly} onClick={() => setHomeOnly(true)}>{t('home')}</button>
  </div>;
  const list = <Results key={kind} {...props} kind={kind} busy={kind === 'recent' && !!recent && recent.url !== recentPath(homeOnly)} answer={data?.answer} error={data?.error} stars={stars} onRetry={() => void reload()} reload={reload} />;
  if (!phone) return <main className="dmain"><Title right={scope}>{t(kind)}</Title>{list}</main>;
  return <main className="dmain">
    <h1 className="sr">{t(kind)}</h1>
    <CollectionTabs kind={kind} onKind={next => go({ view: next })} />
    <div role="tabpanel" id="collection-panel" aria-labelledby={`collection-tab-${kind}`}>{scope}{list}</div>
  </main>;
}

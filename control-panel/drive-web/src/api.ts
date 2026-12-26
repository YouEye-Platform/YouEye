/** Drive's own API (api/internal/drive, under /api on this page's address). */
import type { MessageContract } from './exchange';

/** What came back: where it is now, and whether a file that was there went to the trash. */
export interface Restored { path: string; replaced?: boolean }

export interface Member { id: string; name: string; me?: boolean }
/** What someone may do with a folder or a file: look, or change it too. */
export type Level = 'view' | 'edit';
export interface Place {
  root: string;
  /** home; with-me: what others share with the person; library: a Library folder; shared: a space that has none; space:
   * for an admin, everything in a space whose folders are the Library's. */
  kind: 'home' | 'with-me' | 'library' | 'shared' | 'space';
  /** A Library folder's kind ("movies") and its picture (a Lucide name). */
  id?: string;
  icon?: string;
  name: string;
  used_bytes?: number | null;
  limit_bytes?: number | null;
  free_bytes?: number | null;
  members?: Member[];
  apps?: string[];
  mounted: boolean;
  /** Its storage is not connected (a drive unplugged). */
  unavailable?: boolean;
  level?: Level;
  /** How many things others share with the person (with-me). */
  items?: number;
  /** The folders a Library folder is made of, when it has several: its top holds only them. */
  parts?: Array<{ id: string; name: string; unavailable?: boolean }>;
  /** Drive has older versions of what is in it. */
  versions?: boolean;
}
export interface MeApp {
  id: string; name: string; icon?: string;
  /** Its picture for dark mode, or `tile`: the light one on a light tile. */
  icon_dark?: string;
  url?: string; roots: string[];
  /** The app's own files, under the apps folder (Me.apps_root), when the person may see them. */
  files?: { folder: string; kind: 'webdav' | 'tree'; view: 'files' | 'photos' | 'documents'; write: boolean;
    /** Whether new files can be put somewhere in it. */
    upload: boolean };
}
/** The dashboard's header as Drive's server passes it on (null: the dashboard did not answer). */
export interface Header {
  site_name?: string;
  user: { name: string; username: string; avatar_url?: string };
  unread: number;
  theme: { mode: 'light' | 'dark' | 'system'; light?: Record<string, string>; dark?: Record<string, string> };
}
/** A file or folder found in one of the person's places: a search result, one changed lately, or a starred one. */
export interface SearchEntry extends Entry {
  path: string;
  /** Its place's name, and the folder it is in. */
  place: string;
  folder: string;
  /** The later of when it was changed and when Drive first saw it. */
  changed?: string;
  /** Starred: the other page paths the person sees it at. */
  also?: string[];
  /** Starred, and not there any more. */
  missing?: boolean;
  /** The person may only look. */
  read_only?: boolean;
  /** A place's own folder, or something shared by itself: it stays where it is, under its name. */
  top?: boolean;
}
export interface SearchResult { entries: SearchEntry[]; partial: boolean; more: boolean }
export interface Me {
  person: { id: string; username: string; name: string; admin: boolean };
  language: string;
  csrf: string;
  site_name?: string;
  dashboard: string;
  places: Place[];
  apps: MeApp[];
  /** The apps folder's name in paths ("apps"), when the person sees any app's own files. */
  apps_root?: string;
  connect: { time_machine?: boolean; domain: string; smb: string; windows: string; webdav: string; login: string };
  trash_days: number;
  max_piece: number;
  header?: Header | null;
  /** The person's own order of the sidebar (sidebar.ts); empty lists: the usual one. */
  sidebar?: SidebarOrder;
}
/** The sidebar's entries, and the folders under the Library, by their keys. */
export interface SidebarOrder { entries: string[]; library: string[] }
export interface Entry {
  name: string; dir: boolean; size: number; modified: string; items?: number;
  /** A small picture can be had: made by Drive, or the app's own. */
  thumb?: 'image' | 'audio' | 'app';
  /** In the apps folder: the app (its folder at the top) and how it stands; what the app says of a file. */
  app?: string; view?: string; state?: string; type?: string; title?: string; taken?: string; tags?: string[];
  open?: string; write?: boolean;
  /** What the app knows it by: sent back with its path, so Drive never takes another item that has the name by then. */
  id?: string;
}
/** The apps' items among the things a change is about: their ids, by their paths. */
export type ItemIds = Record<string, string>;
export const idsOf = (path: string, entry: Pick<Entry, 'id'>): ItemIds | undefined => entry.id ? { [path]: entry.id } : undefined;
/** An app's folder as a listing in it says: what the app takes, whether files may be put in this folder, and whether
 * the app has more in it than Drive lists. */
export interface AppPlace {
  id: string; view: 'files' | 'photos' | 'documents'; kind: 'webdav' | 'tree'; write: boolean; upload: boolean; more?: boolean;
  /** Some items here could not be read from the app; `entries` has the others. */
  unread?: boolean;
}
export interface Listing {
  path: string; entries: Entry[]; app?: AppPlace;
  /** false: the person may only look in this folder. */
  write?: boolean;
}
/** An older version of a file, or a time a folder can be seen as it was. `at` names it to Drive. */
export interface Version { at: string; time: string; dir: boolean; size: number; modified: string }
export interface TrashItem {
  id: string; name: string; path: string; dir: boolean; size: number; deleted: string; expires: string;
  /** The person may delete it for good. */
  mine: boolean;
  /** The name of the Library folder it was in, when that isn't among the person's places now (unused and empty). */
  place?: string;
  /** Who deleted it, when that was someone else. */
  by?: string;
  /** The version of a file from before an app saved over it. */
  replaced?: boolean;
}
/** What a share lets someone do. */
export type ShareLevel = 'none' | Level;
export interface SharePerson { id: string; name: string; level?: Level }
/** Something the person shares from their Home. */
export interface MyShare {
  id: string; path: string; name: string; kind: 'folder' | 'file'; everyone: ShareLevel; people: SharePerson[];
  /** twice: a copy carries its mark too, so Drive can't say which of them is shared; nobody sees either. */
  state: 'served' | 'not_found' | 'twice' | 'unavailable';
  /** Not found, and something else has its name now. */
  replaced?: boolean;
  changed: string;
}
/** An app that opens files, with the types it opens (by file name ending). */
export interface Opener {
  app: string; name: string; icon?: string; icon_dark?: string;
  /** Whether it saves changes, and the app's own word for it ("Diagram"). */
  types: Record<string, { write: boolean; name?: string }>;
  /** It has said what it opens; false while it starts. */
  ready: boolean;
}
/** The apps that open files, and the person's app for each type ("ask": asked every time). */
export interface Openers { apps: Opener[]; defaults: Record<string, string> }
/** A file open in an app: how the app is shown, and the token it uses the file with. */
export interface Opened {
  /** text: Drive's own text editor has it. */
  id: string; kind: 'wopi' | 'link' | 'message' | 'text'; name: string; type: string; app: string; app_name: string;
  /** The app's public address, where its frame's messages come from. */
  origin: string;
  url: string; token?: string; token_ttl?: number; file?: string; message?: MessageContract; write: boolean;
  /** Which run of Drive opened it: another one answers after Drive was away. */
  run?: string;
}
/** Something another person shares with this one. */
export interface SharedItem {
  id: string; path: string; name: string; kind: 'folder' | 'file'; owner: SharePerson; level: Level;
  state: 'served' | 'unavailable'; changed: string; size: number; modified?: string; items?: number; thumb?: 'image' | 'audio';
}
/** `people`: everyone else in Drive. */
export interface Shares { mine: MyShare[]; with_me: SharedItem[]; people: SharePerson[] }
export interface Result { path: string; to?: string; error?: string }
export interface Device { id: string; name: string; login: string; createdAt: string; lastUsedAt?: string }

export class DriveError extends Error {
  constructor(public code: string, public status: number, public body: Record<string, unknown> = {}) {
    super(code);
  }
}

/** Whose the shares are, by their ids: an error in one is told with its owner's name, also once it has ended. */
const owners = new Map<string, string>();

export function keepOwners(shares: Shares) {
  for (const item of shares.with_me) owners.set(item.id, item.owner.name);
}

/** The name of the person who shares what a path leads to ("" for the person's own files and the Library's). */
export function ownerOf(path: string) {
  const [, root, id] = path.split('/');
  return root === 'with-me' ? owners.get(id) ?? '' : '';
}

/** What a change did to folders: those whose folders may be others now, and those that have another path. */
export interface FolderChange { in: string[]; moved?: Array<{ from: string; to: string }> }
let tellFolders: (change: FolderChange) => void = () => {};
/** The sidebar's branches hear of every change made here (tree.ts), wherever in the page it was made. */
export function onFolderChange(listener: typeof tellFolders) { tellFolders = listener; }
/** The requests for folders and lists, counted as they are made: of two answers, the later request's is newer. */
let asked = 0;
export const nextAsked = () => ++asked;
let tellListing: (path: string, folders: string[], asked: number) => void = () => {};
/** And of the folders every list that is read has. */
export function onListing(listener: typeof tellListing) { tellListing = listener; }

const above = (path: string) => path.slice(0, path.lastIndexOf('/'));

/** Tells of a change once it is made; a batch may be made in part. */
async function changing<T>(request: Promise<T>, change: (answer: T) => FolderChange): Promise<T> {
  const answer = await request;
  tellFolders(change(answer));
  return answer;
}

const movedOf = (results: Result[]) => results.flatMap(({ path, to, error }) => !error && to ? [{ from: path, to }] : []);

let csrf = '';
let person = '';

/** The session's token for changes, and whose session it is. */
export function setCsrf(value: string, whose = person) {
  csrf = value;
  person = whose;
}
export const csrfToken = () => csrf;

/** The sign-in ended and the page stayed (stayWhen). */
let out = false;
export const signedOut = () => out;
/** Someone else is signed in now than when the page was loaded: what it shows is not theirs. */
let stranger = false;
export const someoneElse = () => stranger;

let stays: () => boolean = () => false;
/** Something in the page would be lost by going to the sign-in when a call finds that nobody is signed in any more: it is
 * asked then, and while it says yes the page stays. One at a time; the answer ends it. */
export function stayWhen(stay: () => boolean): () => void {
  stays = stay;
  return () => { if (stays === stay) stays = () => false; };
}

/** Takes the session there is now, for a page that outlived its own. To someone else nothing here is open. */
async function newSession() {
  const now = await call<Me>('GET', '/api/me?header=kept', undefined, 30_000);
  stranger = now.person.id !== person;
  if (stranger) throw new DriveError('not_found', 404);
  csrf = now.csrf;
  out = false;
}

/** Back to sign-in, then to where the person was; not while something would be lost by it. */
export function signInAgain(): never {
  if (stays()) {
    out = true;
    throw new DriveError('sign_in', 401);
  }
  window.location.assign(`/auth/sign-in?next=${encodeURIComponent(window.location.pathname + window.location.search)}`);
  throw new DriveError('sign_in', 401);
}

/** The file or folder a call is about. */
function pathIn(url: string, body: unknown) {
  const given = (body as { path?: unknown } | undefined)?.path;
  return typeof given === 'string' ? given : new URLSearchParams(url.split('?')[1]).get('path') ?? '';
}

/** timeoutMs gives up a call that has no answer by then (a half-open connection) as a network error. */
export async function call<T>(method: string, path: string, body?: unknown, timeoutMs?: number, readHeaders?: (headers: Headers) => void): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
      credentials: 'same-origin',
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(method !== 'GET' ? { 'X-Drive-CSRF': csrf } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new DriveError('network', 0);
  }
  if (response.status === 401) signInAgain();
  const data = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) throw new DriveError(typeof data.error === 'string' ? data.error : 'other', response.status, { path: pathIn(path, body), ...data });
  readHeaders?.(response.headers);
  return data as T;
}

export const api = {
  /** keptHeader: a re-read of the space used, which takes Drive's copy of the header rather than waiting for the dashboard. */
  me: (keptHeader = false) => call<Me>('GET', keptHeader ? '/api/me?header=kept' : '/api/me'),
  header: () => call<{ header: Header | null }>('GET', '/api/header'),
  /** The look changed in the account menu (saved there): the next header comes from the dashboard, not Drive's copy. */
  forgetHeader: () => call<void>('POST', '/api/header/forget'),
  stars: () => call<SearchResult>('GET', '/api/stars', undefined, 20000),
  star: (path: string, starred: boolean) => call('POST', '/api/stars', { path, starred }, 20000),
  list: async (path: string) => {
    const mine = nextAsked();
    const listing = await call<Listing>('GET', `/api/files?path=${encodeURIComponent(path)}`);
    tellListing(path, listing.entries.filter(entry => entry.dir).map(entry => entry.name), mine);
    return listing;
  },
  /** The names of the folders in a folder, for the sidebar. */
  folders: (path: string) => call<{ path: string; folders: Array<{ name: string }> }>('GET', `/api/files?folders=1&path=${encodeURIComponent(path)}`, undefined, 60_000),
  sidebar: (order: SidebarOrder) => call<void>('PUT', '/api/sidebar', order, 30_000),
  mkdir: (path: string) => changing(call<{ path: string }>('POST', '/api/folders', { path }), () => ({ in: [above(path)] })),
  /** A new empty file of a kind Drive has one of; the answer says its path (its name with the kind's ending). */
  newDocument: (folder: string, name: string, type: string) => call<{ path: string }>('POST', '/api/documents', { folder, name, type }),
  rename: (path: string, name: string, id?: string) => changing(call<{ path: string }>('POST', '/api/rename', { path, name, id }),
    answer => ({ in: [above(path)], moved: [{ from: path, to: answer.path ?? `${above(path)}/${name}` }] })),
  move: (paths: string[], to: string, ids?: ItemIds) => changing(call<{ results: Result[] }>('POST', '/api/move', { paths, to, ids }),
    answer => ({ in: [...paths.map(above), to], moved: movedOf(answer.results) })),
  copy: (paths: string[], to: string, ids?: ItemIds) => changing(call<{ results: Result[] }>('POST', '/api/copy', { paths, to, ids }), () => ({ in: [to] })),
  remove: (paths: string[], ids?: ItemIds) => changing(call<{ results: Result[] }>('POST', '/api/delete', { paths, ids }), () => ({ in: paths.map(above) })),
  trash: () => call<{ items: TrashItem[]; keep_days: number }>('GET', '/api/trash'),
  restore: (ids: string[]) => changing(call<{ results: Result[] }>('POST', '/api/trash/restore', { ids }), () => ({ in: ['*'] })),
  purge: (ids: string[]) => call<{ results: Result[] }>('POST', '/api/trash/remove', { ids }),
  emptyTrash: () => call<{ results: Result[] }>('POST', '/api/trash/remove', { all: true }),
  versions: (path: string) => call<{ path: string; versions: Version[] }>('GET', `/api/versions?path=${encodeURIComponent(path)}`),
  versionFiles: (path: string, at: string) => call<{ entries: Entry[] }>('GET', `/api/versions/files?path=${encodeURIComponent(path)}&at=${encodeURIComponent(at)}`),
  /** A file there now goes to the trash; a folder comes back beside the one there now. The answer says where it is. */
  restoreVersion: (path: string, at: string) => changing(call<Restored>('POST', '/api/versions/restore', { path, at }), () => ({ in: [above(path)] })),
  shares: () => call<Shares>('GET', '/api/shares'),
  share: (path: string, everyone: ShareLevel, people: Record<string, ShareLevel>) => call<MyShare>('POST', '/api/shares', { path, everyone, people }),
  stopSharing: (id: string) => call<void>('DELETE', `/api/shares/${encodeURIComponent(id)}`),
  devices: () => call<{ devices: Device[] }>('GET', '/api/devices'),
  newDevice: (name: string) => call<{ device: Device; password: string }>('POST', '/api/devices', { name }),
  openers: () => call<Openers>('GET', '/api/open'),
  openIn: (path: string, app: string, mobile: boolean) => call<Opened>('POST', '/api/open', { path, app, mobile }, 60_000),
  /** The file for Drive's own text editor. */
  openText: (path: string) => call<Opened>('POST', '/api/open', { path, text: true }, 60_000),
  /** The person's app for a type: an app's id, "ask", or "" (none picked). */
  openDefault: (type: string, app: string) => call<void>('PUT', '/api/open/default', { type, app }),
  /** Answers which run of Drive said so, and whether the app has asked for the file yet. The person may have signed in
   * again meanwhile, in another tab: the file is still theirs. */
  openAlive: async (id: string) => {
    let answer = { run: '', asked: false };
    const say = () => call<void>('POST', `/api/open/${encodeURIComponent(id)}/alive`, undefined, 30_000,
      headers => { answer = { run: headers.get('X-Drive-Run') ?? '', asked: headers.get('X-Drive-Asked') === '1' }; });
    if (out) await newSession();
    await say().catch(async err => {
      if (!(err instanceof DriveError) || err.code !== 'csrf') throw err;
      await newSession();
      await say();
    });
    return answer;
  },
  signOut: () => call<{ redirect: string }>('POST', '/auth/sign-out'),
};

/** The page closes a file it has open in an app; sent even while the page itself goes. */
export function endOpen(id: string) {
  void fetch(`/api/open/${encodeURIComponent(id)}/end`, {
    method: 'POST', keepalive: true, credentials: 'same-origin', headers: { 'X-Drive-CSRF': csrf },
  }).catch(() => {});
}

async function openedAnswer(request: Promise<Response>): Promise<Response> {
  const response = await request.catch(() => { throw new DriveError('network', 0); });
  if (response.ok) return response;
  const data = await response.json().catch(() => ({})) as Record<string, unknown>;
  throw new DriveError(typeof data.error === 'string' ? data.error : 'other', response.status, data);
}

/** A signal that gives up after this long. */
const within = (ms: number) => AbortSignal.timeout(Math.ceil(ms));
/** The slowest connection an open file is still sent over. */
const SLOWEST_BYTES_PER_MS = 25;

/** An open file, read by the page for an app that takes it by messages. */
export async function readOpened(file: string): Promise<{ content: Uint8Array<ArrayBuffer>; version: string; mime: string }> {
  const response = await openedAnswer(fetch(file, { cache: 'no-store', credentials: 'omit', signal: within(5 * 60_000) }));
  const content = await response.arrayBuffer().catch(() => { throw new DriveError('network', 0); });
  return { content: new Uint8Array(content), version: response.headers.get('ETag') ?? '', mime: response.headers.get('Content-Type') ?? '' };
}

/** Saves an open file over the version it was read or saved as ('': over any); the answer is its new version. */
export async function writeOpened(file: string, content: Uint8Array<ArrayBuffer>, version: string, last = false): Promise<string> {
  const response = await openedAnswer(fetch(file, {
    method: 'PUT', body: content, credentials: 'omit', headers: { 'Content-Type': 'application/octet-stream', ...(version ? { 'If-Match': version } : {}) },
    // (A page that goes may still send this much.)
    keepalive: last && content.length < 60_000, signal: within(30_000 + content.length / SLOWEST_BYTES_PER_MS),
  }));
  return response.headers.get('ETag') ?? '';
}

/** The address that downloads a file or a folder (as a zip); `inline` requests a browser preview. */
/** `id` is an app's item's (Entry.id). */
export function downloadURL(path: string, inline = false, id?: string) {
  return `/api/download?path=${encodeURIComponent(path)}${inline ? '&inline=1' : ''}${id ? `&id=${encodeURIComponent(id)}` : ''}`;
}

/** The address that downloads a file or a folder as it was. */
export function versionURL(path: string, at: string) {
  return `/api/versions/download?path=${encodeURIComponent(path)}&at=${encodeURIComponent(at)}`;
}

/** The first error of a batch, as an error to show. `to` is the folder the batch went to: it is the one that is full. */
export function firstError(results: Result[], to = ''): DriveError | null {
  const failed = results.find(result => result.error);
  return failed ? new DriveError(failed.error!, 409, { path: failed.error === 'owner_full' && to ? to : failed.path }) : null;
}

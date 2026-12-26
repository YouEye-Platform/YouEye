/**
 * Open with: which of the box's apps open a file, which one opens it when the person just opens it, and the address
 * of the file open in an app (/edit/<path>?app=<id>). Drive's server says what each app opens (GET /api/open); nothing
 * here knows an app. Kept free of React for the specs.
 */
import type { Opener, Openers } from './api';
import { extension, isDocument } from './format';
import { driveShows } from './media';

export const ASK = 'ask';

/** The apps that open this kind of file, as the server sorts them (by name). */
export function openersOf(openers: Openers | null, name: string): Opener[] {
  const type = extension(name);
  return type ? (openers?.apps ?? []).filter(app => Object.hasOwn(app.types, type)) : [];
}

/** What opening a file does: Drive's own way (what it can show it shows, anything else downloads), an app, or a question. */
export type Choice = { by: 'drive' } | { by: 'app'; app: string } | { by: 'ask'; apps: Opener[] };

/**
 * The person's app for the type comes first; with none, what Drive shows itself stays Drive's, the only app that opens the type
 * opens it, and between several Drive asks.
 */
export function choiceFor(openers: Openers | null, name: string): Choice {
  const type = extension(name);
  const apps = openersOf(openers, name);
  const wanted = type && openers && Object.hasOwn(openers.defaults, type) ? openers.defaults[type] : '';
  if (wanted === ASK && apps.length) return { by: 'ask', apps };
  if (wanted && wanted !== ASK) {
    // An app that is starting has not said what it opens yet; it is still the one the person wants.
    const app = openers?.apps.find(entry => entry.app === wanted);
    if (app && (!app.ready || Object.hasOwn(app.types, type))) return { by: 'app', app: wanted };
  }
  if (!apps.length || driveShows(name)) return { by: 'drive' };
  return apps.length === 1 ? { by: 'app', app: apps[0].app } : { by: 'ask', apps };
}

/** An app that may open the file but has not said yet what it opens (it is starting). */
export function startingApp(openers: Openers | null, name: string): Opener | undefined {
  return isDocument(name) && !openersOf(openers, name).length ? openers?.apps.find(app => !app.ready) : undefined;
}

export interface TypeRow {
  type: string;
  apps: Opener[];
  /** What opens it now: an app's id, "ask", or "" (Drive itself). */
  value: string;
  /** Drive shows this type itself. */
  own: boolean;
  /** Listed at once: a document, a type the person chose for, or one of an app made for a few types. */
  main: boolean;
}

const FEW_TYPES = 8;

/** Every type an app opens, for Default apps. */
export function typeRows(openers: Openers | null): TypeRow[] {
  const types = new Set<string>();
  const main = new Set<string>(Object.keys(openers?.defaults ?? {}));
  for (const app of openers?.apps ?? []) {
    const all = Object.keys(app.types);
    for (const type of all) {
      types.add(type);
      if (all.length <= FEW_TYPES || type === 'pdf' || isDocument(`x.${type}`)) main.add(type);
    }
  }
  return [...types].sort().map(type => {
    const name = `x.${type}`;
    const choice = choiceFor(openers, name);
    return {
      type, apps: openersOf(openers, name), own: driveShows(name), main: main.has(type),
      value: choice.by === 'app' ? choice.app : choice.by === 'ask' ? ASK : '',
    };
  });
}

/** The address of a file open in an app. */
export function editURL(path: string, app: string) {
  return `/edit${path.split('/').map(part => encodeURIComponent(part)).join('/')}?app=${encodeURIComponent(app)}`;
}

/** The address of a text file open in Drive's own editor. */
export function textURL(path: string) {
  return `${editURL(path, '').split('?')[0]}?text`;
}

/** The file and the app of such an address, or null. */
export function editOf(pathname: string, search: string): { path: string; app: string; text?: boolean } | null {
  if (!pathname.startsWith('/edit/')) return null;
  const parts = pathname.slice('/edit/'.length).split('/').filter(Boolean).map(part => {
    try { return decodeURIComponent(part); } catch { return part; }
  });
  if (parts.length < 2 || parts.some(part => part === '.' || part === '..' || part.includes('/'))) return null;
  const query = new URLSearchParams(search);
  return { path: `/${parts.join('/')}`, app: query.get('app') ?? '', ...(query.has('text') ? { text: true } : {}) };
}

/** What an office app's message asks of the page around it, or says about the file: it is open, or the app gave up on it. */
export function readOfficeMessage(event: { origin: string; data: unknown }, origin: string, fromFrame: boolean): 'close' | 'ready' | 'loaded' | 'gave_up' | null {
  if (!origin || event.origin !== origin || !fromFrame) return null;
  let data = event.data;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch { return null; }
  }
  const message = data as { MessageId?: unknown; Values?: { Status?: unknown; success?: unknown } | null } | null;
  if (!message || typeof message !== 'object') return null;
  if (message.MessageId === 'UI_Close' || message.MessageId === 'close') return 'close';
  if (message.MessageId === 'Action_Load_Resp') {
    return message.Values?.success === true ? 'loaded' : message.Values?.success === false ? 'gave_up' : null;
  }
  return message.MessageId === 'App_LoadingStatus' && message.Values?.Status === 'Frame_Ready' ? 'ready' : null;
}

/**
 * What YouEye reads in an app for its notifications, always with a person's own key (docs/app-notifications.md):
 *
 * - `notify.items`: an app that tells about a new item but not for whom (Jellyfin). The dashboard holds the message;
 *   here the app is asked, as each person, for the item, and only who gets it is told. Messages of one group (a season)
 *   become one, once no more come. A person without a key is not told: YouEye can't know whether they may see it.
 * - `notify.inbox`: an app that keeps each person's notifications but can't send them. What is new in the person's
 *   own list goes to that person. What was there at the first look is not news.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { NoticeDelivery, WaitingNotice } from '../../../../shared/app-notify';
import { MAX_DELIVERIES } from '../../../../shared/app-notify';
import { PersonKeyError } from '@/lib/vault/keys';
import type { AppNotifyStore } from './app-notify';
import type { NotifyBridge } from './notify-bridge';
import type { NotifyInboxSpec } from './types';

/** `refused`: the app said the key is not valid (401). `status` 0: it did not answer. */
export interface PersonAnswer { status: number; body: string }

export interface NotifyFetchDeps {
  store: AppNotifyStore;
  bridge: NotifyBridge;
  /** The people the app admits now who have a working key for it. */
  keyed(appId: string): Promise<string[]>;
  /** GET a path of the app with the person's key; a refused key is reported and answered as 401. Throws a PersonKeyError when the person has no key that works. */
  get(appId: string, person: string, path: string, headers?: Record<string, string>): Promise<PersonAnswer>;
  now(): Date;
}

/** As `get`; a person whose key the app refused for good meanwhile is answered as the app would: 401. One person's key never stops the others. */
async function askAs(deps: NotifyFetchDeps, ...question: Parameters<NotifyFetchDeps['get']>): Promise<PersonAnswer> {
  try {
    return await deps.get(...question);
  } catch (error) {
    if (error instanceof PersonKeyError) return { status: 401, body: '' };
    throw error;
  }
}

const GROUP_QUIET_MS = 2 * 60_000;
const GROUP_LONGEST_MS = 20 * 60_000;
/** So long the app is asked again for a person it could not answer for, before the others are told without them. */
const UNKNOWN_LONGEST_MS = 30 * 60_000;
const ITEMS_AT_ONCE = 50;
const LISTED_TITLES = 8;
const SEEN_KEPT = 1000;
const NEW_AT_ONCE = 20;

/** Messages ready to be sorted: single ones at once, a group once it has been quiet for a moment (or has waited long). */
export function readyGroups(waiting: readonly WaitingNotice[], now: Date): WaitingNotice[][] {
  const groups = new Map<string, WaitingNotice[]>();
  for (const notice of waiting) {
    const key = notice.group ? `g:${notice.group}` : `n:${notice.id}`;
    groups.set(key, [...groups.get(key) ?? [], notice]);
  }
  return [...groups.values()].filter((notices) => {
    if (!notices[0].group) return true;
    const times = notices.map((notice) => new Date(notice.createdAt).getTime());
    return now.getTime() - Math.max(...times) >= GROUP_QUIET_MS || now.getTime() - Math.min(...times) >= GROUP_LONGEST_MS;
  });
}

/** One message for what one person may see of a group: its own when there is one, else the group's name and the titles. */
export function groupMessage(notices: readonly WaitingNotice[]): Omit<NoticeDelivery, 'people'> {
  const [first] = notices;
  const distinct = [...new Map(notices.map((notice) => [notice.item, notice])).values()];
  // The same words about the same item are told once, other words are another message.
  const words = createHash('sha256').update(JSON.stringify([first.title, first.message]), 'utf8').digest('hex').slice(0, 16);
  if (distinct.length === 1) return { key: `item:${words}:${first.item}`, title: first.title, message: first.message, link: first.link };
  const titles = distinct.slice(0, LISTED_TITLES).map((notice) => notice.title);
  return {
    key: `group:${distinct.map((notice) => notice.id).sort()[0]}`.slice(0, 300), title: first.group ?? first.title,
    message: `${titles.join('\n')}${distinct.length > LISTED_TITLES ? `\n+${distinct.length - LISTED_TITLES}` : ''}`, link: first.link,
  };
}

/** Sort an app's waiting messages by who may see what they are about. */
export async function sortItems(appId: string, path: string, deps: NotifyFetchDeps): Promise<void> {
  const ready = readyGroups(await deps.bridge.waiting(appId), deps.now());
  if (!ready.length) return;
  const people = await deps.keyed(appId);
  const seen = new Map<string, Promise<boolean | null>>();
  // True: the app shows them the item; false: it does not; null: it could not say now.
  const sees = (person: string, item: string): Promise<boolean | null> => {
    // `.` and `..` survive the encoding and would ask for another page, one that everyone sees.
    if (/^\.{1,2}$/.test(item)) return Promise.resolve(false);
    const id = `${person}\n${item}`;
    let answer = seen.get(id);
    if (!answer) {
      answer = askAs(deps, appId, person, path.replace('{id}', () => encodeURIComponent(item)))
        .then(({ status }) => (status >= 200 && status < 300 ? true : status === 400 || status === 401 || status === 403 || status === 404 ? false : null));
      seen.set(id, answer);
    }
    return answer;
  };
  let asked = 0;
  let batch: { deliver: NoticeDelivery[]; done: string[] } = { deliver: [], done: [] };
  const send = async () => {
    if (batch.done.length) await deps.bridge.deliver(appId, batch);
    batch = { deliver: [], done: [] };
  };
  for (const notices of ready) {
    if (asked >= ITEMS_AT_ONCE) break;
    asked += notices.length;
    const deliver = new Map<string, NoticeDelivery>();
    let unknown = false;
    for (const person of people) {
      const visible: WaitingNotice[] = [];
      for (const notice of notices) {
        const answer = await sees(person, notice.item);
        if (answer === null) unknown = true;
        else if (answer) visible.push(notice);
      }
      if (!visible.length) continue;
      const message = groupMessage(visible);
      const same = JSON.stringify(message);
      const known = deliver.get(same);
      if (known) known.people.push(person);
      else deliver.set(same, { ...message, people: [person] });
    }
    // The app did not answer for someone: the message waits for the next pass, so nobody is left out. One person's
    // trouble holds the others up only for a while; an app that answers for nobody is asked for a day (the dashboard's limit).
    const waited = deps.now().getTime() - Math.min(...notices.map((notice) => new Date(notice.createdAt).getTime()));
    if (unknown && (!deliver.size || waited < UNKNOWN_LONGEST_MS)) continue;
    if (batch.deliver.length + deliver.size > MAX_DELIVERIES) await send();
    batch.deliver.push(...deliver.values());
    batch.done.push(...notices.map((notice) => notice.id));
  }
  await send();
}

function field(entry: unknown, path: string): unknown {
  let value = entry;
  for (const part of path.split('.')) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, part)) return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return value;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : '');

/** `{field}` places filled from the entry. */
export function fillPlaces(template: string | undefined, entry: unknown): string {
  return (template ?? '').replace(/\{([^{}]*)\}/g, (_, path: string) => text(field(entry, path)));
}

export interface InboxEntry { mark: string; title: string; message: string | null; link: string | null }

/** The entries of the answer that are for the person to see, as messages; null: the answer has no such list. */
export function inboxEntries(spec: NotifyInboxSpec, answer: unknown): InboxEntry[] | null {
  const list = spec.list ? field(answer, spec.list) : answer;
  if (!Array.isArray(list)) return null;
  const entries: InboxEntry[] = [];
  for (const entry of list.slice(0, SEEN_KEPT)) {
    const id = text(field(entry, spec.id));
    if (!id) continue;
    if (Object.entries(spec.when ?? {}).some(([name, wanted]) => field(entry, name) !== wanted)) continue;
    const kind = spec.kind ? text(field(entry, spec.kind)) : '';
    const template = spec.titles && Object.hasOwn(spec.titles, kind) ? spec.titles[kind] : spec.title;
    if (!template) continue;
    const title = fillPlaces(template, entry).trim();
    if (!title) continue;
    const mark = spec.changed ? `${id}:${text(field(entry, spec.changed))}` : id;
    entries.push({ mark: mark.slice(0, 250), title, message: fillPlaces(spec.message, entry).trim() || null, link: fillPlaces(spec.link, entry).trim() || null });
  }
  return entries;
}

/** Look into each person's own list: what is new goes to them and to nobody else. */
export async function fetchInboxes(appId: string, spec: NotifyInboxSpec, deps: NotifyFetchDeps): Promise<void> {
  const people = await deps.keyed(appId);
  let problem: unknown;
  for (const person of people) {
    try {
      const answer = await askAs(deps, appId, person, spec.path, spec.headers);
      if (answer.status < 200 || answer.status >= 300) continue;
      let entries: InboxEntry[] | null;
      try {
        // 204 without a body: the app has nothing for anyone (Nextcloud).
        entries = answer.status === 204 ? [] : inboxEntries(spec, JSON.parse(answer.body));
      } catch {
        entries = null;
      }
      if (!entries) throw new Error('the app\'s answer has no list of notifications');
      const before = await deps.store.inbox(appId, person);
      const id = before?.id ?? randomUUID();
      const known = new Set(before?.seen);
      const news = entries.filter((entry) => !known.has(entry.mark));
      if (before && !news.length) continue;
      if (before) {
        // Apps list the newest first; stored in turn, the newest is the last.
        await deps.bridge.deliver(appId, { done: [], deliver: news.slice(0, NEW_AT_ONCE).reverse()
          .map(({ mark, ...message }) => ({ key: `inbox:${id}:${mark}`, people: [person], ...message })) });
      }
      // Turned off meanwhile: what came until they are on again is not news then.
      if (!(await deps.store.state(appId))?.enabled) return;
      // After the delivery: cut off in between, the same keys are sent again and stored once.
      await deps.store.saveInbox(appId, person, { id, seen: [...new Set([...entries.map((entry) => entry.mark), ...known])].slice(0, SEEN_KEPT) });
    } catch (error) {
      problem ??= error;
    }
  }
  if (problem) throw problem;
}

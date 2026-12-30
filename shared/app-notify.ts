/**
 * Apps' notifications into YouEye: what the Control Panel tells the dashboard (`/api/ui-bridge/app-notify`,
 * docs/app-notifications.md). A token only ever crosses as its SHA-256. Both sides read a document strictly: an
 * unknown field is refused, so a token sent by mistake is never stored.
 */
import { createHash } from 'node:crypto';

export const NOTIFY_AUDIENCES = ['everyone', 'admins'] as const;
export type NotifyAudience = typeof NOTIFY_AUDIENCES[number];

/** One person as the app's messages can name them. */
export interface AppNotifyPerson {
  /** YouEye ID subject. */
  id: string;
  /** The SHA-256 of the person's own token for this app; null: none. */
  tokenSha256: string | null;
  /** The app's own id for the person; null: not known. */
  account: string | null;
}

export interface AppNotifyProjection {
  appId: string;
  /** Grows with every publication; the dashboard refuses one that is not newer than what it has. */
  revision: number;
  enabled: boolean;
  /** Who gets a message that names no person. */
  audience: NotifyAudience;
  /** The app says how to ask it who may see an item (`notify.items`): only then a message about one waits for that. */
  items: boolean;
  /** Null while they are off: the dashboard keeps the last one, to tell "turned off" from "wrong token". */
  tokenSha256: string | null;
  people: AppNotifyPerson[];
}

/** A person of the box, from YouEye ID: how a message names them, and who the admins are. */
export interface NotifyDirectoryPerson {
  id: string;
  username: string;
  email: string;
  admin: boolean;
}

const APP_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SUBJECT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HASH = /^[0-9a-f]{64}$/;
const MAX_PEOPLE = 10_000;

export const isNotifyAppId = (value: unknown): value is string => typeof value === 'string' && APP_ID.test(value);
export const isNotifySubject = (value: unknown): value is string => typeof value === 'string' && SUBJECT.test(value);

const line = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);

/** `value` when it is an object with exactly these fields. */
export function exactFields(value: unknown, fields: readonly string[]): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  return keys.length === fields.length && fields.every((field) => Object.hasOwn(value, field)) ? value as Record<string, unknown> : null;
}

const distinct = (values: string[]) => new Set(values).size === values.length;

export function parseAppNotifyProjection(value: unknown): AppNotifyProjection | null {
  const data = exactFields(value, ['appId', 'revision', 'enabled', 'audience', 'items', 'tokenSha256', 'people']);
  if (!data || !isNotifyAppId(data.appId) || !Number.isSafeInteger(data.revision) || (data.revision as number) < 1
    || typeof data.enabled !== 'boolean' || !NOTIFY_AUDIENCES.includes(data.audience as NotifyAudience) || typeof data.items !== 'boolean'
    || !(data.enabled ? typeof data.tokenSha256 === 'string' && HASH.test(data.tokenSha256) : data.tokenSha256 === null)
    || !Array.isArray(data.people) || data.people.length > MAX_PEOPLE) return null;
  const people: AppNotifyPerson[] = [];
  for (const item of data.people) {
    const person = exactFields(item, ['id', 'tokenSha256', 'account']);
    if (!person || !isNotifySubject(person.id) || !(person.tokenSha256 === null || (typeof person.tokenSha256 === 'string' && HASH.test(person.tokenSha256)))
      || !(person.account === null || line(person.account, 200))) return null;
    people.push({ id: person.id, tokenSha256: person.tokenSha256, account: person.account });
  }
  const hashes = [data.tokenSha256 as string | null, ...people.map((person) => person.tokenSha256)].filter((hash): hash is string => hash !== null);
  if (!distinct(people.map((person) => person.id)) || !distinct(hashes)) return null;
  return {
    appId: data.appId, revision: data.revision as number, enabled: data.enabled, audience: data.audience as NotifyAudience, items: data.items,
    tokenSha256: data.tokenSha256 as string | null, people,
  };
}

export function parseNotifyDirectory(value: unknown): NotifyDirectoryPerson[] | null {
  const data = exactFields(value, ['people']);
  if (!data || !Array.isArray(data.people) || data.people.length > MAX_PEOPLE) return null;
  const people: NotifyDirectoryPerson[] = [];
  for (const item of data.people) {
    const person = exactFields(item, ['id', 'username', 'email', 'admin']);
    if (!person || !isNotifySubject(person.id) || !line(person.username, 320) || !(person.email === '' || line(person.email, 320))
      || typeof person.admin !== 'boolean') return null;
    people.push({ id: person.id, username: person.username, email: person.email, admin: person.admin });
  }
  return distinct(people.map((person) => person.id)) ? people : null;
}

const sha256 = (value: unknown) => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
const byId = <T extends { id: string }>(people: readonly T[]) => [...people].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

/** What a projection says, without its revision: equal digests need no new publication. */
export function appNotifyDigest(projection: Omit<AppNotifyProjection, 'revision'>): string {
  return sha256([projection.appId, projection.enabled, projection.audience, projection.items, projection.enabled ? projection.tokenSha256 : null,
    byId(projection.people).map((person) => [person.id, person.tokenSha256, person.account])]);
}

export function notifyDirectoryDigest(people: readonly NotifyDirectoryPerson[]): string {
  return sha256(byId(people).map((person) => [person.id, person.username, person.email, person.admin]));
}

/** What the dashboard answers `GET /api/ui-bridge/app-notify`: the keeper publishes only what differs. */
export interface NotifyBridgeState {
  apps: Array<{ appId: string; revision: number; digest: string; /** Messages about an item of the app that wait for who may see it. */ waiting: number }>;
  /** The digest of the people it has; null: none yet. */
  people: string | null;
}

/** A message the dashboard holds until YouEye has asked the app who may see its item. */
export interface WaitingNotice {
  id: string;
  /** The app's id of the item. */
  item: string;
  /** Messages of one group (a season) become one. */
  group: string | null;
  title: string;
  message: string | null;
  link: string | null;
  createdAt: string;
}

/** A message YouEye itself fetched or sorted for these people. */
export interface NoticeDelivery {
  /** The same key for the same person is stored once. */
  key: string;
  people: string[];
  title: string;
  message: string | null;
  link: string | null;
}

export interface NoticeDeliveries {
  deliver: NoticeDelivery[];
  /** Waiting notices that are done with. */
  done: string[];
}

export const MAX_DELIVERIES = 200;

export function parseNoticeDeliveries(value: unknown): NoticeDeliveries | null {
  const data = exactFields(value, ['deliver', 'done']);
  if (!data || !Array.isArray(data.deliver) || data.deliver.length > MAX_DELIVERIES || !Array.isArray(data.done) || data.done.length > 1000
    || !data.done.every(isNotifySubject)) return null;
  const deliver: NoticeDelivery[] = [];
  for (const item of data.deliver) {
    const one = exactFields(item, ['key', 'people', 'title', 'message', 'link']);
    if (!one || !line(one.key, 300) || !Array.isArray(one.people) || one.people.length > MAX_PEOPLE || !one.people.every(isNotifySubject)
      || typeof one.title !== 'string' || !(one.message === null || typeof one.message === 'string')
      || !(one.link === null || typeof one.link === 'string')) return null;
    deliver.push({ key: one.key, people: [...new Set(one.people as string[])], title: one.title, message: one.message, link: one.link });
  }
  return { deliver, done: data.done as string[] };
}

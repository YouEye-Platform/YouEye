/**
 * An app's notifications into YouEye (docs/app-notifications.md): what is kept for them and the addresses made from it.
 *
 * Everything lives in `/var/lib/youeye/app-<id>/notify/` (folder 0700, files 0600), beside the app's secrets but in a
 * folder of its own, so no template reaches it as `${secret.*}`; backups, restores and kept data carry it.
 * - `state`: whether they are on, who gets a message that names no person, the app's token and the revision told to
 *   the dashboard.
 * - `i_<YouEye ID subject>`: which entries of the person's own list in the app (`notify.inbox`) YouEye has seen, and a
 *   random id made at the first look, which every message from that list carries (`NotifyInbox`).
 * - `p_<YouEye ID subject>`: one person's own token for this app, and how far YouEye got setting the app up for them.
 *
 * The dashboard only ever gets the tokens' SHA-256 (managed-notify.ts). Values are never written to install.json,
 * events or logs.
 */

import { createHash, randomBytes } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { appSecretStoreAt, BASE_DIR } from '@/lib/infrastructure/secrets';
import type { NotifyAudience } from './app-format/schema';
import type { VariableContext } from './types';

export const APP_NOTIFY_DIR = 'notify';
const STATE = 'state';
const SUBJECT = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** The dashboard answers apps at their network's gateway, port 3001. */
const GATEWAY_PORT = 3001;

/** `yena_` (an app's) or `yenp_` (a person's) and 256 random bits: the prefix lets the diagnostics report find one in any text. */
const TOKEN = /^yen[ap]_[A-Za-z0-9_-]{43}$/;

export interface NotifyState {
  enabled: boolean;
  /** The admin's choice; absent: the manifest's. */
  audience?: NotifyAudience;
  /** The app's token; kept after they are turned off only while `pending` is `remove`. */
  token?: string;
  /** Grows with every change the dashboard has to know. */
  revision: number;
  /** The app's `setup/notify.yaml` still has to run (`setup`) or its `remove:` has (`remove`): the app was stopped or a step failed. */
  pending?: 'setup' | 'remove';
  /** `setup/notify.yaml` ran since they are on. An update can bring that file to an app an admin had turned on by hand. */
  ran?: true;
  /** The app's settings still have to be written with the addresses as they are now (none while off): cut off before that. */
  render?: true;
}

/** One person's own token, and whether `setup/notify-user.yaml` ran for them. */
export interface NotifyPerson {
  token: string;
  setup?: {
    state: 'done' | 'failed';
    /** What it was done with (address, token, key): anything else makes it run again. */
    mark: string;
    at: string;
    /** Failures in a row, for the pause before the next try. */
    failures?: number;
    /** Why the last try failed, in words without values. */
    error?: string;
  };
}

export type NotifyVariables = VariableContext['notify'];

export function newNotifyToken(kind: 'app' | 'person'): string {
  return `${kind === 'app' ? 'yena' : 'yenp'}_${randomBytes(32).toString('base64url')}`;
}

export function notifyTokenHash(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export const NO_NOTIFY: NotifyVariables = {
  url: '', ntfy_url: '', gotify_url: '', webhook_url: '', apprise_url: '', apprise_api_url: '', token: '',
};

/** `${notify.*}` for a token: the app's, or a person's own in the `notify-user` file. All empty without either. */
export function notifyVariables(gateway: string | null | undefined, token: string | null | undefined): NotifyVariables {
  if (!gateway || !token) return { ...NO_NOTIFY };
  const host = `${gateway.includes(':') ? `[${gateway}]` : gateway}:${GATEWAY_PORT}`;
  const url = `http://${host}/api/apps/v1/notify`;
  return {
    url,
    ntfy_url: `${url}/ntfy`,
    gotify_url: `${url}/gotify`,
    webhook_url: `${url}/webhook/${token}`,
    apprise_url: `json://${host}/api/apps/v1/notify/webhook/${token}`,
    apprise_api_url: `${url}/apprise/${token}`,
    token,
  };
}

const parsed = (text: string | null): Record<string, unknown> | null => {
  if (!text) return null;
  const value: unknown = JSON.parse(text);
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
};
const token = (value: unknown) => typeof value === 'string' && TOKEN.test(value) ? value : undefined;

/**
 * What YouEye has seen of one person's own list. The `id` is this list's life: forgotten and looked at anew, it gets
 * another one, so an app that counts its entries from 1 again (a restore, a new install) has none taken for an old one.
 */
export interface NotifyInbox { id: string; seen: string[] }

export function appNotifyStoreAt(baseDir: string) {
  const files = appSecretStoreAt(baseDir, APP_NOTIFY_DIR);
  const fileOf = (kind: 'p' | 'i') => (person: string) => {
    if (!SUBJECT.test(person)) throw new Error('Not a YouEye ID subject');
    return `${kind}_${person.replaceAll('-', '_')}`;
  };
  const personFile = fileOf('p');
  const inboxFile = fileOf('i');
  /** The subjects of the people who have a file of this kind for the app. */
  async function subjects(appId: string, kind: 'p' | 'i'): Promise<string[]> {
    const names = await readdir(files.directory(appId)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [] as string[];
      throw error;
    });
    return names.filter((name) => name.startsWith(`${kind}_`)).map((name) => name.slice(2).replaceAll('_', '-')).filter((id) => SUBJECT.test(id)).sort();
  }
  return {
    /** Null: never turned on (an app installed before, or one that has no `notify:`). */
    async state(appId: string): Promise<NotifyState | null> {
      const value = parsed(await files.read(appId, STATE));
      if (!value) return null;
      const kept = token(value.token);
      return {
        enabled: value.enabled === true && kept !== undefined,
        revision: typeof value.revision === 'number' && Number.isSafeInteger(value.revision) && value.revision > 0 ? value.revision : 1,
        ...(value.audience === 'everyone' || value.audience === 'admins' ? { audience: value.audience } : {}),
        ...(kept ? { token: kept } : {}),
        ...(value.pending === 'setup' || value.pending === 'remove' ? { pending: value.pending } : {}),
        ...(value.ran === true ? { ran: true as const } : {}),
        ...(value.render === true ? { render: true as const } : {}),
      };
    },
    async saveState(appId: string, state: NotifyState): Promise<void> {
      await files.write(appId, STATE, JSON.stringify(state));
    },
    async person(appId: string, person: string): Promise<NotifyPerson | null> {
      const value = parsed(await files.read(appId, personFile(person)));
      const own = token(value?.token);
      return own ? { ...value, token: own } as NotifyPerson : null;
    },
    async savePerson(appId: string, person: string, value: NotifyPerson): Promise<void> {
      await files.write(appId, personFile(person), JSON.stringify(value));
    },
    async removePerson(appId: string, person: string): Promise<void> {
      await files.remove(appId, personFile(person));
    },
    /** The people who have a token of their own for the app. */
    people: (appId: string) => subjects(appId, 'p'),
    /** The entries of the person's list in the app that YouEye has seen; null: it never looked, so nothing in it is news. */
    async inbox(appId: string, person: string): Promise<NotifyInbox | null> {
      const value = parsed(await files.read(appId, inboxFile(person)));
      if (typeof value?.id !== 'string' || !value.id || !Array.isArray(value.seen)) return null;
      return { id: value.id, seen: value.seen.filter((entry): entry is string => typeof entry === 'string') };
    },
    async saveInbox(appId: string, person: string, { id, seen }: NotifyInbox): Promise<void> {
      await files.write(appId, inboxFile(person), JSON.stringify({ id, seen }));
    },
    /** After a pause (turned off, a restore) what is in the lists then is not news. */
    async forgetInboxes(appId: string): Promise<void> {
      for (const person of await subjects(appId, 'i')) await files.remove(appId, inboxFile(person));
    },
    inboxPeople: (appId: string) => subjects(appId, 'i'),
    async removeInbox(appId: string, person: string): Promise<void> {
      await files.remove(appId, inboxFile(person));
    },
    removeAll: (appId: string) => files.removeAll(appId),
  };
}

export type AppNotifyStore = ReturnType<typeof appNotifyStoreAt>;
export const appNotifyStore: AppNotifyStore = appNotifyStoreAt(BASE_DIR);

/** `${notify.*}` of an app as it is now: its addresses while its notifications are on, else empty. */
export async function readNotifyVariables(appId: string, gateway: string | null | undefined, store = appNotifyStore): Promise<NotifyVariables> {
  const state = await store.state(appId);
  return notifyVariables(gateway, state?.enabled ? state.token : null);
}

/**
 * Apps whose notifications each person sets for themselves (docs/app-notifications.md, "Set up for each person"):
 * while an app's notifications are on, everyone who may open it and has signed in to it gets their key
 * (`setup/api-user.yaml`, as on a first need) and `setup/notify-user.yaml` runs with it, once: again only when the
 * address, their token or their key changed. A failure waits longer each time. Turned off, its `remove:` runs for them.
 * The keeper calls this; nothing here waits for a person.
 */
import { createHash } from 'node:crypto';
import { errorText, who } from '@/lib/log';
import type { PersonKeyAuth } from '@/lib/vault/keys';
import type { AppNotifyStore, NotifyPerson, NotifyVariables } from './app-notify';
import type { NotifyApp } from './managed-notify';
import { setupFor } from './setup-runner';

export interface NotifyKeyPerson { id: string; username: string; email: string; name: string }
export interface PersonKey { key: string; kept: Record<string, string> }

export interface NotifyPeopleDeps {
  store: AppNotifyStore;
  auth(app: NotifyApp): PersonKeyAuth | null;
  /** The people the app admits now who have signed in to it or have a key for it, turned on and not removed. */
  candidates(appId: string): Promise<NotifyKeyPerson[]>;
  /** The person's key; `make`: made when they have none. Null: there is none (the person adds one, or it can't be made yet). */
  key(appId: string, person: string, make: boolean): Promise<PersonKey | null>;
  refused(appId: string, person: string, key: string): Promise<void>;
  /** The person's token for the app, made (and told to the dashboard) when they have none. */
  token(app: NotifyApp, person: string): Promise<NotifyPerson>;
  addresses(appId: string, token: string): Promise<NotifyVariables>;
  /** Run `setup/notify-user.yaml` for the person, holding the app. */
  runSetup(app: NotifyApp, person: NotifyKeyPerson, key: PersonKey, notify: NotifyVariables, remove: boolean): Promise<void>;
  now(): Date;
}

const RETRY_FIRST_MS = 2 * 60_000;
const RETRY_LAST_MS = 6 * 60 * 60_000;
/** An app that cannot take the address out again is left with it after this many tries: the address no longer works. */
const REMOVE_TRIES = 5;

export function notifyRetryAfterMs(failures: number): number {
  return Math.min(RETRY_LAST_MS, RETRY_FIRST_MS * 2 ** Math.min(12, Math.max(0, failures - 1)));
}

/** The app reads or sets something with each person's own key. */
export function notifiesByPersonKey({ manifest }: NotifyApp): boolean {
  const { notify } = manifest;
  return Boolean(notify && (notify.account || notify.items || notify.inbox || setupFor(manifest, 'notify-user')));
}

const markOf = (notify: NotifyVariables, key: PersonKey) =>
  createHash('sha256').update(JSON.stringify([notify.url, notify.token, key.key]), 'utf8').digest('hex');

const waits = (setup: NotifyPerson['setup'], now: Date) =>
  setup?.state === 'failed' && now.getTime() - new Date(setup.at).getTime() < notifyRetryAfterMs(setup.failures ?? 1);

/** Another operation holds the app: nothing ran. */
export const isAppBusy = (error: unknown) => error instanceof Error && /^App(?:Lifecycle|NetworkLock)/.test(error.name);

const refusedStatus = (error: unknown) => {
  const status = (error as { httpFailure?: { statusCode?: number } } | null)?.httpFailure?.statusCode;
  return status === 401;
};

/** Everyone who has no key yet gets one, and the app's per-person file runs where it has not. */
export async function setUpPeople(app: NotifyApp, deps: NotifyPeopleDeps): Promise<void> {
  const { appId } = app.meta;
  if (!notifiesByPersonKey(app) || !deps.auth(app)) return;
  const file = setupFor(app.manifest, 'notify-user');
  for (const person of await deps.candidates(appId)) {
    const key = await deps.key(appId, person.id, true);
    if (!key || !file) continue;
    const before = await deps.store.person(appId, person.id);
    const notify = before ? await deps.addresses(appId, before.token) : null;
    if (before?.setup?.state === 'done' && before.setup.mark === markOf(notify!, key)) continue;
    if (before && before.setup?.mark === markOf(notify!, key) && waits(before.setup, deps.now())) continue;
    const own = before ?? await deps.token(app, person.id);
    const addresses = notify ?? await deps.addresses(appId, own.token);
    const mark = markOf(addresses, key);
    try {
      await deps.runSetup(app, person, key, addresses, false);
      await deps.store.savePerson(appId, person.id, { token: own.token, setup: { state: 'done', mark, at: deps.now().toISOString() } });
      console.log(`[app-notify] ${appId}: set up for ${who(person.username)}`);
    } catch (error) {
      // The app was busy: nothing ran, the next pass tries.
      if (isAppBusy(error)) return;
      const failures = (own.setup?.mark === mark ? own.setup.failures ?? 0 : 0) + 1;
      await deps.store.savePerson(appId, person.id, { token: own.token,
        setup: { state: 'failed', mark, at: deps.now().toISOString(), failures, error: errorText(error) } });
      console.warn(`[app-notify] ${appId}: could not be set up for ${who(person.username)}: ${errorText(error)}`);
      if (refusedStatus(error)) await deps.refused(appId, person.id, key.key);
    }
  }
}

/** Turned off: what `setup/notify-user.yaml` set up for each person goes from the app, best effort. */
export async function clearPeople(app: NotifyApp, deps: NotifyPeopleDeps): Promise<void> {
  const { appId } = app.meta;
  const people = await deps.store.people(appId);
  if (!people.length) return;
  const removes = Boolean(setupFor(app.manifest, 'notify-user')?.remove?.length);
  let known: Map<string, NotifyKeyPerson> | undefined;
  for (const id of people) {
    const own = await deps.store.person(appId, id);
    if (!own?.setup || (own.setup.state === 'failed' && !removes)) continue;
    if (waits(own.setup, deps.now()) && own.setup.mark === 'remove') continue;
    known ??= new Map((await deps.candidates(appId)).map((person) => [person.id, person]));
    const person = known.get(id);
    const key = removes && person ? await deps.key(appId, id, false) : null;
    // Turned off, not admitted or without a key now: it is taken out once they are back.
    if (removes && !(person && key)) continue;
    if (removes && person && key) {
      try {
        await deps.runSetup(app, person, key, await deps.addresses(appId, own.token), true);
      } catch (error) {
        if (isAppBusy(error)) return;
        const failures = (own.setup.mark === 'remove' ? own.setup.failures ?? 0 : 0) + 1;
        console.warn(`[app-notify] ${appId}: could not be cleared for ${who(person.username)}: ${errorText(error)}`);
        if (failures < REMOVE_TRIES) {
          await deps.store.savePerson(appId, id, { token: own.token,
            setup: { state: 'failed', mark: 'remove', at: deps.now().toISOString(), failures, error: errorText(error) } });
          continue;
        }
      }
    }
    await deps.store.savePerson(appId, id, { token: own.token });
  }
}

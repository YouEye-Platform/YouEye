/**
 * An app's own files in Drive (the apps folder): what a person may do in an app's folder, and what Drive says when an
 * app's folder can't be read yet (no key, a key to add, a refused key, an app not answering).
 */
import type { AppPlace, Entry, Me, MeApp } from './api';
import { t } from './i18n';

/** What may be done in an app's folder, from what the app takes. */
export interface AppAbilities {
  upload: boolean;
  mkdir: boolean;
  rename: boolean;
  move: boolean;
  remove: (entry: Entry) => boolean;
}

export function appAbilities(app: AppPlace | undefined): AppAbilities {
  const write = !!app?.write;
  const webdav = app?.kind === 'webdav';
  return {
    upload: write && !!app?.upload,
    mkdir: write && webdav && !!app?.upload,
    rename: write && webdav,
    move: write && webdav,
    // A file goes to the app's own trash: only where the app takes deletes.
    remove: entry => write && !!entry.write,
  };
}

export type AppState = '' | 'no_key' | 'add_key' | 'refused' | 'busy' | 'unreachable' | 'gone';

const STATES = new Set(['no_key', 'add_key', 'refused', 'busy', 'unreachable', 'gone']);

/** An app's state from a listing's error code (app_add_key) or an entry's state (add_key); '' when it opens. */
export function stateOf(code: string | undefined): AppState {
  const bare = (code ?? '').replace(/^app_/, '');
  // The apps folder's top says not_installed where opening the folder says app_gone.
  if (bare === 'not_installed') return 'gone';
  return STATES.has(bare) ? bare as AppState : '';
}

export interface StateNote {
  text: string;
  actions: Array<{ label: string; href: string }>;
}

/** Keys and access in the person's Settings, where app keys are added and made again. */
export function keysPage(me: Me) {
  return `${me.dashboard.replace(/\/$/, '')}/settings/keys`;
}

/** What Drive says of an app's folder in a state, and where the person can go about it; null when it opens. */
export function stateNote(state: AppState, app: Pick<MeApp, 'name' | 'url'>, me: Me): StateNote | null {
  const values = { app: app.name };
  switch (state) {
    case 'no_key':
      return { text: t('appNoKey', values), actions: [] };
    case 'add_key':
      return {
        text: t('appAddKey', values),
        actions: [...(app.url ? [{ label: t('openIn', values), href: app.url }] : []), { label: t('addKey'), href: keysPage(me) }],
      };
    case 'refused':
      return { text: t('appRefused', values), actions: [{ label: t('makeNewKey'), href: keysPage(me) }] };
    case 'busy':
    case 'unreachable':
      return { text: t('appNotAnswering', values), actions: [] };
    case 'gone':
      return { text: t('appGone', values), actions: [] };
  }
  return null;
}

/** What an app's folder holds, in words ("Photos and albums, read only"). */
export function appKindText(files: NonNullable<MeApp['files']>) {
  const kind = t(files.view === 'photos' ? 'appViewPhotos' : files.view === 'documents' ? 'appViewDocuments' : 'appViewFiles');
  return files.write ? kind : t('appReadOnly', { kind });
}

/** The apps folder's path in Drive ("/apps"), or '' when the person sees no app's files. */
export function appsRoot(me: Me) {
  return me.apps_root ? `/${me.apps_root}` : '';
}

/** The app whose folder a path is in (/apps/<folder>/…), if any. */
export function appOfPath(me: Me, path: string): MeApp | undefined {
  const parts = path.split('/').filter(Boolean);
  if (!me.apps_root || parts[0] !== me.apps_root || parts.length < 2) return undefined;
  return me.apps.find(app => app.files?.folder === parts[1]);
}

/** Whether what starts with a dot is shown, and may be made, where `path` is: in an app whose files go by their names. */
export function showsDotNames(me: Me, path: string): boolean {
  return appOfPath(me, path)?.files?.kind === 'webdav';
}

/** The apps a person can send a file from Home to: those that take new files (an app may take deletes alone). */
export function sendTargets(me: Me): MeApp[] {
  return me.apps_root ? me.apps.filter(app => app.files?.write && app.files.upload) : [];
}

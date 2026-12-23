import type { Me, Place } from './api';
import { t } from './i18n';

/** What people see for a place: its own name, or Drive's words in their language. */
export function placeName(kind: string | undefined, name: string) {
  if (kind === 'home') return t('home');
  if (kind === 'space') return t('everythingIn', { space: name });
  return name;
}

/** The Library's folders the person sees, as the sidebar lists them. */
export function libraryFolders(me: Me): Place[] {
  return me.places.filter(place => place.kind === 'library' || place.kind === 'shared');
}

/** The Library page's rows: its folders, then, for an admin, everything in each space. */
export function libraryPlaces(me: Me): Place[] {
  return [...libraryFolders(me), ...me.places.filter(place => place.kind === 'space')];
}

/** Whether a place is opened from the Library (its page, its folders, a whole space). */
export function inLibrary(me: Me, root: string) {
  return libraryPlaces(me).some(place => place.root === root);
}

/** How long Drive keeps an older version (the keeper's daily ones). */
export const OLDER_DAYS = 30;

/** Whether Drive has older versions of what a path leads to. A Library folder made of several has them in each of those. */
export function keepsVersions(me: Me, path: string) {
  const [root, inside] = path.split('/').filter(Boolean);
  const place = me.places.find(entry => entry.root === root);
  return !!place?.versions && !place.unavailable && !(place.parts?.length && !inside);
}

/** A place files can be moved, copied or uploaded to. */
export function takesFiles(place: Place) {
  return place.mounted && place.kind !== 'with-me' && place.level !== 'view';
}

/**
 * What the person may do in a folder of a place (not an app's own files): change what is in it, and why not. `write` is
 * Drive's answer with the folder's list; until it is there the place itself says it. A Library folder made of several
 * folders only holds them at its top: they stay as they are, and files go in one of them.
 */
export function folderRules(place: Place | undefined, path: string, write?: boolean): { change: boolean; refusal: '' | 'view_only' | 'pick_folder' | 'storage_missing' } {
  if (place?.unavailable) return { change: false, refusal: 'storage_missing' };
  // What others share: each thing has its own level, so only Drive's answer says it.
  if (place?.kind === 'with-me') return { change: write === true, refusal: write === false ? 'view_only' : '' };
  if (place?.level === 'view') return { change: false, refusal: 'view_only' };
  const [, inside] = path.split('/').filter(Boolean);
  if (place?.parts?.length && !inside) return { change: false, refusal: 'pick_folder' };
  if (place?.parts?.some(part => part.name === inside && part.unavailable)) return { change: false, refusal: 'storage_missing' };
  if (write === false) return { change: false, refusal: 'view_only' };
  return { change: true, refusal: '' };
}

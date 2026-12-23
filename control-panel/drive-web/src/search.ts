import type { Place, SearchEntry, SearchResult } from './api';
import { t } from './i18n';
import { placeName } from './places';

export type Collection = 'recent' | 'starred';
export type RecentGroup = 'today' | 'yesterday' | 'week' | 'earlier';

export function recentPath(home: boolean) {
  return home ? '/api/recent?in=/home' : '/api/recent';
}

/** The server's limits on a search. */
export const MAX_QUERY = 200;
export const MAX_WORDS = 10;

/** The address a search is asked at: '' for nothing to look for, null for more words than a search takes. */
export function searchPath(query: string) {
  const text = query.trim();
  if (text.split(/\s+/).length > MAX_WORDS) return null;
  return text && `/api/search?q=${encodeURIComponent(text)}`;
}

/** A name as a search compares it: without capitals and accents, ß as ss (as Drive's own search does). */
function folded(text: string) {
  return text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/ß/g, 'ss').replace(/ς/g, 'σ');
}

/** The names in one folder that a search finds: each word anywhere in the name, in any order. */
export function matching<T extends { name: string }>(entries: T[], query: string): T[] {
  const words = folded(query).split(/\s+/).filter(Boolean);
  return words.length ? entries.filter(entry => { const name = folded(entry.name); return words.every(word => name.includes(word)); }) : entries;
}

/** Where a result is, as people see it: its place, then the folders in it. */
export function locationOf(file: SearchEntry, places: Place[]) {
  const [, root, ...folders] = file.folder.split('/');
  const place = places.find(entry => entry.root === root);
  // What others share: its own name follows the share's id, which people never see.
  if (place?.kind === 'with-me') return [t('withMe'), ...folders.slice(1)].join(' / ');
  return [place ? placeName(place.kind, place.name) : file.place, ...folders].join(' / ');
}

export function resultNotes(answer: SearchResult, kind: Collection | 'search') {
  const notes: string[] = [];
  if (answer.partial) notes.push(t('recentPartial'));
  if (answer.more) notes.push(t(kind === 'recent' ? 'moreRecent' : 'moreSearch'));
  return notes;
}

export function changed(file: SearchEntry) {
  return file.changed ?? file.modified;
}

/** Recent's groups, by local calendar days, including the day a clock change makes an hour shorter or longer. */
export function recentGroups(files: SearchEntry[], now = new Date()) {
  const ago = (days: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - days).getTime();
  const today = ago(0), yesterday = ago(1), week = ago(6);
  const groupOf = (file: SearchEntry): RecentGroup => {
    const at = Date.parse(changed(file));
    return at >= today ? 'today' : at >= yesterday ? 'yesterday' : at >= week ? 'week' : 'earlier';
  };
  const order: RecentGroup[] = ['today', 'yesterday', 'week', 'earlier'];
  const newest = [...files].sort((a, b) => Date.parse(changed(b)) - Date.parse(changed(a)));
  return order.map(group => ({ group, files: newest.filter(file => groupOf(file) === group) })).filter(entry => entry.files.length);
}

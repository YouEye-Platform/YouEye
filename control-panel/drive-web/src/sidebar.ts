/**
 * The sidebar's order: each person's own (GET /api/me has it, PUT /api/sidebar keeps it), over the usual one. Kept free
 * of React for the specs.
 */
import type { Me, Place, SidebarOrder } from './api';
import { libraryFolders } from './places';

export const ENTRIES = ['home', 'with-me', 'recent', 'starred', 'apps', 'library', 'trash'] as const;
export type EntryKey = typeof ENTRIES[number];

/** What a Library folder is called in the order: its kind, which stays when its name follows the language. */
export function libraryKey(place: Place): string {
  return place.kind === 'library' && place.id ? place.id : `shared:${place.root}`;
}

/** `order` with those of `others` it lacks, each after the one it follows there. */
function withOthers(order: string[], others: readonly string[]): string[] {
  const all = [...order];
  others.forEach((key, at) => {
    if (all.includes(key)) return;
    const before = others.slice(0, at).findLast(other => all.includes(other));
    all.splice(before === undefined ? 0 : all.indexOf(before) + 1, 0, key);
  });
  return all;
}

/** What there is, in the person's order: something new stands where it usually does, something gone is left out. */
export function ordered(usual: readonly string[], kept: readonly string[] = []): string[] {
  return withOthers([...new Set(kept)].filter(key => usual.includes(key)), usual);
}

/** The most Drive keeps of an order (sidebarMax). */
const ORDER_MAX = 500;

/** The order to keep once the person moved something: what isn't there now (a drive unplugged) keeps its place too. */
export function keptOrder(shown: string[], kept: readonly string[] = []): string[] {
  const all = withOthers(shown, kept);
  return all.length > ORDER_MAX ? shown.slice(0, ORDER_MAX) : all;
}

/** `key` moved to the place of another one: before it, or after it. */
export function movedTo(order: string[], key: string, target: string, after: boolean): string[] {
  if (key === target) return order;
  const rest = order.filter(other => other !== key);
  rest.splice(rest.indexOf(target) + (after ? 1 : 0), 0, key);
  return rest;
}

export const NO_ORDER: SidebarOrder = { entries: [], library: [] };

export function sidebarLists(me: Me, order: SidebarOrder): { entries: EntryKey[]; library: Place[] } {
  const folders = new Map(libraryFolders(me).map(place => [libraryKey(place), place]));
  const usual = ENTRIES.filter(key => key !== 'home' || me.places.some(place => place.kind === 'home'));
  return { entries: ordered(usual, order.entries) as EntryKey[], library: ordered([...folders.keys()], order.library).map(key => folders.get(key)!) };
}

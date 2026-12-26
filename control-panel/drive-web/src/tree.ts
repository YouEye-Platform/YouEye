/**
 * The sidebar's branches: the folders in each folder that was opened there, read when it is opened, and which ones are
 * open (kept on the device). Changes made anywhere in the page, and every folder list it reads, keep them true.
 * Kept free of React for the specs.
 */
import { api, nextAsked, onFolderChange, onListing, type FolderChange } from './api';
import { errorText } from './errors';

export interface Branch { folders?: string[]; error?: string }

/** The most folders a branch shows; "Show all" opens the folder's page. */
export const BRANCH_MAX = 200;
/** The Library is open until the person closes it. */
export const LIBRARY = 'library';
const OPEN_MAX = 500;

export interface TreeState { branches: ReadonlyMap<string, Branch>; open: ReadonlySet<string> }

let state: TreeState = { branches: new Map(), open: new Set() };
let key = '';
const latest = new Map<string, number>();
const listeners = new Set<() => void>();

function set(next: Partial<TreeState>) {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

export const treeState = () => state;
export function onTree(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function keep(open: ReadonlySet<string>) {
  set({ open });
  try { localStorage.setItem(key, JSON.stringify([...open].slice(-OPEN_MAX))); } catch { /* Device storage disabled. */ }
}

/** The branches of the person who is signed in (Home has the same address for everyone who uses the device). */
export function startTree(person: string) {
  if (key === `drive-tree-${person}`) return;
  key = `drive-tree-${person}`;
  let open = [LIBRARY];
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (Array.isArray(kept)) open = kept.filter(path => typeof path === 'string');
  } catch { /* Device storage disabled, or not ours. */ }
  set({ open: new Set(open), branches: new Map() });
}

/** Opens a branch (it goes last: the longest untouched are the first forgotten) or closes it. */
export function setOpen(path: string, on: boolean) {
  const open = new Set(state.open);
  open.delete(path);
  if (on) open.add(path);
  keep(open);
}

function put(path: string, branch: Branch) {
  set({ branches: new Map(state.branches).set(path, branch) });
}

/** Reads a folder's folders. What it had stays on screen meanwhile; of several reads only the last one counts. */
export async function readBranch(path: string): Promise<void> {
  const mine = nextAsked();
  latest.set(path, mine);
  try {
    const { folders } = await api.folders(path);
    if (latest.get(path) === mine) put(path, { folders: folders.map(folder => folder.name) });
  } catch (error) {
    if (latest.get(path) === mine) put(path, { error: errorText(error) });
  }
}

/** The person asks for a branch that could not be read once more. */
export function retryBranch(path: string) {
  put(path, {});
  return readBranch(path);
}

const under = (path: string, top: string) => path === top || path.startsWith(`${top}/`);

/** A change made in the page: what was moved keeps its branch open under its new path, and the folders are read again. */
export function takeChange({ in: folders, moved = [] }: FolderChange) {
  if (moved.length) {
    const renamed = (path: string) => {
      const move = moved.find(({ from }) => under(path, from));
      return move ? move.to + path.slice(move.from.length) : path;
    };
    const branches = new Map([...state.branches].map(([path, branch]) => [renamed(path), branch]));
    set({ branches });
    if ([...state.open].some(path => renamed(path) !== path)) keep(new Set([...state.open].map(renamed)));
  }
  for (const path of [...state.branches.keys()]) if (folders.includes('*') || folders.includes(path)) void readBranch(path);
}

/** A folder's list was read for its page: its branch has the same folders. */
export function takeListing(path: string, folders: string[], asked: number) {
  const branch = state.branches.get(path);
  // (A branch asked for after this list knows better.)
  if (!branch || asked < (latest.get(path) ?? 0)) return;
  latest.set(path, asked);
  if (branch.folders?.join('/') === folders.join('/')) return;
  put(path, { folders });
}

onFolderChange(takeChange);
onListing(takeListing);

/** The folders above a path, from the top ("/home", "/home/a" for "/home/a/b"). */
export function wayTo(path: string): string[] {
  const parts = path.split('/').filter(Boolean);
  return parts.slice(0, -1).map((_, at) => `/${parts.slice(0, at + 1).join('/')}`);
}

/** The folders a branch shows: the first ones, and always the one on the way to where the person is. */
export function branchFolders(folders: string[], onWay?: string): string[] {
  return folders.filter((name, at) => at < BRANCH_MAX || name === onWay);
}

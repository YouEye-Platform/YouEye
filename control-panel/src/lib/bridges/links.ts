/**
 * Link store: connections that need no network path (`connects: - link: true`).
 *
 * A link is made on its own when a consumer that declares a link entry and an app it reaches are both installed: no
 * approval, no NIC, no ACL, no proxy grant. Its connect file runs inside the consumer only. Records live in
 * `links.json` beside `bridges.json` (same directory, same atomic writes), never in `bridges.json`: an older release
 * (after a rollback) reads only the bridge store and never sees a link. `link-manager.ts` makes, runs and removes them.
 */

import { chmod, lstat, readFile } from 'fs/promises';
import { writeJsonAtomically } from './atomic-json-store';
import { ensureBridgeStoreDir, validLastWiring, type LastWiring } from './store';
import { withAppNetworkOperationLock } from '../incus/app-network-ipam';
import type { LinkEntry, PeerValues } from '../market/connect-peer';

const LINKS_FILE = '/var/lib/youeye/bridges/links.json';

export interface LinkRecord {
  /** `link-<from>-to-<to>`: one link per pair. */
  id: string;
  /** The consumer: the app whose connect file runs. */
  from: string;
  /** The provider: the app it shows or uses. */
  to: string;
  /** The consumer's `connects` entry the link was made for. */
  entry: LinkEntry;
  /** Off: the owner turned it off; it stays off across updates and restarts. */
  on: boolean;
  /** The provider's non-secret `${peer.*}` of the last run: `remove:` runs with them once the provider is gone. */
  values?: PeerValues;
  /**
   * What waits for the consumer to run: its file (`wire`), or its `remove:` steps (`remove`, after Turn off or once the
   * provider is gone).
   */
  pending?: 'wire' | 'remove';
  /** With `pending: remove`: the provider is gone (or no longer reached); the record goes once `remove:` ran. */
  gone?: true;
  /** How the last run went, as a connection's. */
  lastWiring?: LastWiring;
}

export function linkId(from: string, to: string): string {
  return `link-${from}-to-${to}`;
}

const APP_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const ENTRY = /^(type:[a-z0-9-]{1,40}|app:[a-z0-9][a-z0-9-]{0,62})$/;

function validValues(value: unknown): value is PeerValues {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const values = value as Partial<PeerValues>;
  const text = (field: unknown, max: number) => typeof field === 'string' && field.length <= max;
  if (!text(values.id, 63) || !text(values.name, 256)) return false;
  if (values.public_url !== undefined && !text(values.public_url, 512)) return false;
  if (values.page !== undefined) {
    const page = values.page as Partial<NonNullable<PeerValues['page']>>;
    if (!page || typeof page !== 'object' || !text(page.title, 256) || !text(page.icon, 80)
      || (page.audience !== 'admins' && page.audience !== 'everyone')) return false;
  }
  return true;
}

/** A stored record this release can use, or null (dropped on read, never a reason to refuse the store). */
export function validLink(value: unknown): LinkRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const link = value as Partial<LinkRecord>;
  if (typeof link.from !== 'string' || !APP_ID.test(link.from) || typeof link.to !== 'string' || !APP_ID.test(link.to)
    || link.from === link.to || link.id !== linkId(link.from, link.to)
    || typeof link.entry !== 'string' || !ENTRY.test(link.entry) || typeof link.on !== 'boolean'
    || (link.pending !== undefined && link.pending !== 'wire' && link.pending !== 'remove')
    || (link.gone !== undefined && link.gone !== true)
    || (link.values !== undefined && !validValues(link.values))) return null;
  const record: LinkRecord = {
    id: link.id, from: link.from, to: link.to, entry: link.entry as LinkEntry, on: link.on,
    ...(link.values ? { values: link.values } : {}),
    ...(link.pending ? { pending: link.pending } : {}),
    ...(link.gone && link.pending === 'remove' ? { gone: true as const } : {}),
    ...(link.lastWiring !== undefined && validLastWiring(link.lastWiring) ? { lastWiring: link.lastWiring } : {}),
  };
  return record;
}

/** Every link; none when the file is not there (a box from before links, or one that never made one). */
export async function loadLinks(file = LINKS_FILE): Promise<LinkRecord[]> {
  if (file === LINKS_FILE) await ensureBridgeStoreDir();
  let data: string;
  try {
    const stat = await lstat(file);
    if (!stat.isFile()) throw new Error('Link store is not a regular file');
    await chmod(file, 0o600);
    data = await readFile(file, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error('Link store is corrupt or insecure');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new Error('Link store is corrupt or insecure');
  }
  if (!Array.isArray(parsed)) throw new Error('Link store is corrupt or insecure');
  const links: LinkRecord[] = [];
  for (const [index, value] of parsed.entries()) {
    const link = validLink(value);
    if (!link) { console.warn(`[links] Link record ${index} is invalid; dropped`); continue; }
    if (links.some((other) => other.id === link.id)) { console.warn(`[links] Link ${link.id} is stored twice; the first kept`); continue; }
    links.push(link);
  }
  return links;
}

/**
 * Change the links under the store's lock: `work` gets them as stored and changes the array in place; they are written
 * back only when it changed them. Returns what `work` returns.
 */
export async function mutateLinks<T>(work: (links: LinkRecord[]) => T | Promise<T>, file = LINKS_FILE): Promise<T> {
  return withAppNetworkOperationLock('link-store', 'link-update', async () => {
    const links = await loadLinks(file);
    const before = JSON.stringify(links);
    const result = await work(links);
    const valid = links.map(validLink);
    if (valid.some((link) => !link)) throw new Error('A link record is invalid');
    if (JSON.stringify(valid) !== before) await writeJsonAtomically(file, valid);
    return result;
  }, { waitMs: 30_000 });
}

/** The links of an app, both as consumer and as provider. */
export async function linksOfApp(appId: string): Promise<LinkRecord[]> {
  return (await loadLinks()).filter((link) => link.from === appId || link.to === appId);
}

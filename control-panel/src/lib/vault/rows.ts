/**
 * The App keys section of Settings → Keys and access (DR-34 A): one row per installed app that takes a person's own
 * key, for the person who is signed in. Keys never leave the box's vault: a row says how the key came, when, who used
 * it and what the person can do.
 */
import type { AppManifest, InstallMetadata } from '@/lib/market/types';
import { setupFor } from '@/lib/market/setup-runner';
import { personKeyAuthOf } from './keys';
import type { VaultEntry } from './store';

export interface AppKeyRow {
  appId: string;
  name: string;
  /** YouEye makes this app's keys (`provision: setup`); else the person adds one. */
  makes: boolean;
  /**
   * The app's `setup/api-user.yaml` has `remove:` steps: removing a key YouEye made, or making a new one, takes the old
   * one out of the app. Without them YouEye only forgets it, and it keeps working in the app until the person deletes it
   * there (an app that hands out the person's one token, like Paperless-ngx).
   */
  removes: boolean;
  /** Where the person finds or makes their key in the app. */
  hint?: string;
  /**
   * `made` by YouEye, `added` by the person, `needs_key` (none, or the app refused it), `not_yet` (YouEye makes it the
   * first time something needs it).
   */
  state: 'made' | 'added' | 'needs_key' | 'not_yet';
  /** The app refused the key this row had. */
  refused?: boolean;
  createdAt?: string;
  /** Who used the key, most recent first. */
  used: { by: string; at: string }[];
}

/** The person's rows: apps that need something from them first, then by name. */
export function appKeyRows(apps: { meta: InstallMetadata; manifest: AppManifest }[], entries: VaultEntry[]): AppKeyRow[] {
  const byApp = new Map(entries.map((entry) => [entry.app, entry]));
  const rows: AppKeyRow[] = [];
  for (const { meta, manifest } of apps) {
    const auth = personKeyAuthOf(manifest.api);
    if (!auth) continue;
    const entry = byApp.get(meta.appId);
    const makes = auth.provision === 'setup';
    const removes = makes && Boolean(setupFor({ setups: manifest.setups ?? [] }, 'api-user')?.remove?.length);
    const state: AppKeyRow['state'] = entry && !entry.refused_at ? (entry.made === 'setup' ? 'made' : 'added')
      : entry || !makes ? 'needs_key' : 'not_yet';
    rows.push({
      appId: meta.appId, name: manifest.metadata.name, makes, removes, ...(auth.hint ? { hint: auth.hint } : {}), state,
      ...(entry?.refused_at ? { refused: true } : {}),
      ...(entry && !entry.refused_at ? { createdAt: entry.created_at } : {}),
      used: Object.entries(entry?.used ?? {}).map(([by, at]) => ({ by, at })).sort((a, b) => b.at.localeCompare(a.at)),
    });
  }
  return rows.sort((a, b) => Number(b.state === 'needs_key') - Number(a.state === 'needs_key') || a.name.localeCompare(b.name));
}

/** The installed apps (not mid-install) with their frozen manifests; an app whose copy cannot be read is left out. */
export async function installedAppsWithManifests(): Promise<{ meta: InstallMetadata; manifest: AppManifest }[]> {
  const [{ listInstalledApps }, { readFrozenUpdateManifest }] = await Promise.all([
    import('@/lib/market/metadata'), import('@/lib/market/frozen-manifest'),
  ]);
  const apps: { meta: InstallMetadata; manifest: AppManifest }[] = [];
  for (const meta of await listInstalledApps()) {
    if (meta.lifecycleState === 'installing') continue;
    try {
      apps.push({ meta, manifest: await readFrozenUpdateManifest(meta.appId) });
    } catch {
      // Shown on the app's own page; here it has no row.
    }
  }
  return apps;
}

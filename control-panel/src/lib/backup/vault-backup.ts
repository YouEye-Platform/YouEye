/**
 * The vault (each person's app keys, `lib/vault/store.ts`) in the core backup: its entries under `vault/<app>/<person>`
 * of the staging folder, and `vault: true` in backup-meta.json. A full restore replaces the box's vault with the
 * backup's; a backup made before the vault was carried (no `vault`) leaves the box's as it is. An older Control Panel
 * ignores both (unknown meta fields and folders are not read).
 */
import { vaultStoreAt, VAULT_BASE_DIR, type VaultEntry } from '@/lib/vault/store';

/** Most entries a backup carries (a person per app: far more than a household has). */
const MAX_VAULT_ENTRIES = 100_000;

/** Copy every readable entry into `stagingDir/vault/`; an entry that cannot be read is left out and logged. */
export async function stageVault(stagingDir: string, baseDir = VAULT_BASE_DIR): Promise<number> {
  const box = vaultStoreAt(baseDir);
  const staged = vaultStoreAt(stagingDir);
  let count = 0;
  for (const app of await box.apps()) {
    for (const person of await box.people(app)) {
      try {
        const entry = await box.read(app, person);
        if (!entry) continue;
        await staged.write(entry);
        count++;
      } catch (error) {
        console.warn(`[backup] ${app}: a person's app key could not be backed up: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  return count;
}

/**
 * The entries a core backup holds, checked before a restore changes anything: `recorded` is the backup's `vault`.
 * Null for a backup that does not say (the restore leaves the box's vault alone); throws on an entry that is not one.
 */
export async function readVaultFromBackup(coreStagingDir: string, recorded: unknown): Promise<VaultEntry[] | null> {
  if (recorded === undefined) return null;
  if (typeof recorded !== 'boolean') throw new Error('Core backup has an invalid record of its app keys');
  if (!recorded) return [];
  const staged = vaultStoreAt(coreStagingDir);
  const entries: VaultEntry[] = [];
  for (const app of await staged.apps()) {
    for (const person of await staged.people(app)) {
      const entry = await staged.read(app, person).catch(() => null);
      if (!entry) throw new Error(`Core backup has an app key of ${app} that is not valid`);
      entries.push(entry);
      if (entries.length > MAX_VAULT_ENTRIES) throw new Error('Core backup has too many app keys');
    }
  }
  return entries;
}

/**
 * The vault after a full restore: the apps it restores (`restored`) get the backup's entries, the installed apps it
 * keeps as they are (`kept`) keep the box's, and every other app's entries go (that app is not on the box any more).
 */
export async function restoreVault(entries: VaultEntry[], apps: { restored: ReadonlySet<string>; kept: ReadonlySet<string> },
  baseDir = VAULT_BASE_DIR): Promise<void> {
  const box = vaultStoreAt(baseDir);
  for (const app of await box.apps()) if (!apps.kept.has(app)) await box.removeApp(app);
  for (const entry of entries) if (apps.restored.has(entry.app) && !apps.kept.has(entry.app)) await box.write(entry);
}

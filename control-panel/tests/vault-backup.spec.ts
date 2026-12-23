// Each person's app keys in the core backup (lib/backup/vault-backup.ts): staged with the core, checked before a full
// restore changes anything, then the box's vault is the backup's; a backup from before leaves the vault alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { readVaultFromBackup, restoreVault, stageVault } from '../src/lib/backup/vault-backup';
import { vaultStoreAt, VAULT_ENTRY_SCHEMA, type VaultEntry } from '../src/lib/vault/store';

const ANA = '6f1c2a4e-1b2c-4d5e-8f90-0a1b2c3d4e5f';
const BEN = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const entry = (app: string, person: string, key = `key-${app}`): VaultEntry =>
  ({ schema: VAULT_ENTRY_SCHEMA, app, person, auth: 'own', key, made: 'setup', created_at: '2026-12-20T10:00:00.000Z' });
const root = path.resolve(__dirname, '..');

async function folders(work: (box: string, staging: string) => Promise<void>) {
  const box = await mkdtemp(path.join(tmpdir(), 'vault-box-'));
  const staging = await mkdtemp(path.join(tmpdir(), 'vault-staging-'));
  try {
    await work(box, staging);
  } finally {
    await rm(box, { recursive: true, force: true });
    await rm(staging, { recursive: true, force: true });
  }
}

test('the vault is staged with the core and restored as the backup has it', async () => {
  await folders(async (box, staging) => {
    const vault = vaultStoreAt(box);
    await vault.write(entry('immich', ANA));
    await vault.write(entry('paperless', BEN));
    assert.equal(await stageVault(staging, box), 2);
    const entries = await readVaultFromBackup(staging, true);
    assert.deepEqual(entries?.map((item) => `${item.app}/${item.person}`).sort(), [`immich/${ANA}`, `paperless/${BEN}`]);
    // Meanwhile the box changed: a key replaced, other apps' keys added. The restored apps get the backup's keys, an
    // app the restore keeps installed keeps the box's, an app that is gone after it loses its keys.
    await vault.write(entry('immich', ANA, 'newer-key'));
    await vault.write(entry('notes', ANA, 'notes-key'));
    await vault.write(entry('wiki', BEN));
    await restoreVault(entries!, { restored: new Set(['immich', 'paperless']), kept: new Set(['notes']) }, box);
    assert.equal((await vault.read('immich', ANA))?.key, 'key-immich');
    assert.equal((await vault.read('notes', ANA))?.key, 'notes-key');
    assert.deepEqual(await vault.apps(), ['immich', 'notes', 'paperless']);
    // An app in the backup that this restore does not bring back gets none of its keys.
    await restoreVault(entries!, { restored: new Set(['immich']), kept: new Set() }, box);
    assert.deepEqual(await vault.apps(), ['immich']);
  });
});

test('a backup that does not say leaves the vault alone; one with no keys empties it; a bad entry refuses the restore', async () => {
  await folders(async (_box, staging) => {
    assert.equal(await readVaultFromBackup(staging, undefined), null);
    assert.deepEqual(await readVaultFromBackup(staging, false), []);
    assert.deepEqual(await readVaultFromBackup(staging, true), []);
    await assert.rejects(readVaultFromBackup(staging, 'yes'), /invalid record of its app keys/);
    await vaultStoreAt(staging).write(entry('immich', ANA));
    const file = path.join(staging, 'vault', 'immich', ANA);
    await writeFile(file, (await readFile(file, 'utf8')).replace(ANA, BEN));
    await assert.rejects(readVaultFromBackup(staging, true), /app key of immich that is not valid/);
  });
});

test('the core backup records vault: true and a full restore reads it with the other inputs, before the apps', async () => {
  const core = await readFile(path.join(root, 'src/lib/backup/core-backup.ts'), 'utf8');
  assert.match(core, /await stageVault\(stagingDir, YOUEYE_DATA_DIR\)/);
  assert.match(core, /fileApps,\n(\s*\/\/[^\n]*\n)*\s*vault: true,/);
  const restore = await readFile(path.join(root, 'src/lib/backup/full-restore.ts'), 'utf8');
  const check = restore.indexOf('readVaultFromBackup(coreStagingDir, coreMeta.vault)');
  assert.ok(check > 0 && check < restore.indexOf("runStep('remove-current-apps'"));
  const step = restore.indexOf("runStep('restore-app-keys', 'replace'");
  assert.ok(step > restore.indexOf("runStep('restore-market-sources'") && step < restore.indexOf('`restore-app:${appId}`'));
  assert.match(restore, /restoreVault\(vaultEntries, \{ restored: selectedApps, kept: retainedIds \}\)/);
});

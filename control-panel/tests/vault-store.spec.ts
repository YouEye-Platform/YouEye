// The vault (docs/app-manifest.md, "App keys"): one private file per app and person, written atomically, read without
// following links, removed with the person and with the app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdtemp, mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { usableKey, vaultStoreAt, VAULT_ENTRY_SCHEMA, type VaultEntry } from '../src/lib/vault/store';
import { deleteAllAppSecretsAt } from '../src/lib/infrastructure/secrets';

const ANA = '6f1c2a4e-1b2c-4d5e-8f90-0a1b2c3d4e5f';
const BEN = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

function entry(app: string, person: string, changes: Partial<VaultEntry> = {}): VaultEntry {
  return { schema: VAULT_ENTRY_SCHEMA, app, person, auth: 'own', key: `key-${app}-${person.slice(0, 4)}`, made: 'setup',
    created_at: '2026-12-20T10:00:00.000Z', ...changes };
}

async function withVault(work: (vault: ReturnType<typeof vaultStoreAt>, base: string) => Promise<void>) {
  const base = await mkdtemp(path.join(tmpdir(), 'vault-'));
  try {
    await work(vaultStoreAt(base), base);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test('an entry is written 0600 in 0700 folders and read back; a missing one is null', async () => {
  await withVault(async (vault, base) => {
    assert.equal(await vault.read('immich', ANA), null);
    const written = entry('immich', ANA, { kept: { key_id: 'k1' } });
    await vault.write(written);
    assert.deepEqual(await vault.read('immich', ANA), written);
    assert.equal((await lstat(path.join(base, 'vault'))).mode & 0o777, 0o700);
    assert.equal((await lstat(path.join(base, 'vault', 'immich'))).mode & 0o777, 0o700);
    assert.equal((await lstat(path.join(base, 'vault', 'immich', ANA))).mode & 0o777, 0o600);
    // Replaced whole, no temporary file left behind.
    await vault.write(entry('immich', ANA, { key: 'new-key', made: 'manual' }));
    assert.equal((await vault.read('immich', ANA))?.key, 'new-key');
    assert.deepEqual(await readdir(path.join(base, 'vault', 'immich')), [ANA]);
  });
});

test('ids that could leave the vault, links and entries that are not entries are refused', async () => {
  await withVault(async (vault, base) => {
    await assert.rejects(vault.read('../etc', ANA), /Invalid app ID/);
    await assert.rejects(vault.read('immich', '../../x'), /Invalid person ID/);
    await assert.rejects(vault.write(entry('immich', ANA, { key: '' })), /not a valid entry/);
    await assert.rejects(vault.write(entry('immich', ANA, { kept: { 'Bad-Name': 'x' } })), /not a valid entry/);
    await mkdir(path.join(base, 'vault', 'immich'), { recursive: true });
    await writeFile(path.join(base, 'elsewhere'), JSON.stringify(entry('immich', ANA)));
    await symlink(path.join(base, 'elsewhere'), path.join(base, 'vault', 'immich', ANA));
    await assert.rejects(vault.read('immich', ANA), /could not be read safely/);
    await writeFile(path.join(base, 'vault', 'immich', BEN), JSON.stringify({ ...entry('immich', BEN), person: ANA }));
    await assert.rejects(vault.read('immich', BEN), /not a valid entry/);
  });
});

test('a refused key stays in its entry but is never handed out', () => {
  assert.equal(usableKey(entry('immich', ANA)), 'key-immich-6f1c');
  assert.equal(usableKey(entry('immich', ANA, { refused_at: '2026-12-20T11:00:00.000Z' })), null);
  assert.equal(usableKey(null), null);
});

test('removing a person removes their entries for every app, and only theirs', async () => {
  await withVault(async (vault) => {
    for (const app of ['immich', 'paperless']) for (const person of [ANA, BEN]) await vault.write(entry(app, person));
    assert.deepEqual((await vault.personEntries(ANA)).map((item) => item.app), ['immich', 'paperless']);
    await vault.removePerson(ANA);
    assert.deepEqual(await vault.personEntries(ANA), []);
    assert.deepEqual(await vault.people('immich'), [BEN]);
    assert.deepEqual(await vault.people('paperless'), [BEN]);
    await vault.removePerson(ANA); // again: nothing to do
  });
});

test('removing an app removes every person\'s entry for it, and only for it', async () => {
  await withVault(async (vault, base) => {
    for (const app of ['immich', 'paperless']) for (const person of [ANA, BEN]) await vault.write(entry(app, person));
    await vault.removeApp('immich');
    assert.deepEqual(await vault.apps(), ['paperless']);
    assert.deepEqual(await vault.people('paperless'), [ANA, BEN].sort());
    await assert.rejects(lstat(path.join(base, 'vault', 'immich')), /ENOENT/);
    await vault.removeApp('immich'); // again: nothing to do
    await vault.remove('paperless', ANA);
    assert.deepEqual(await vault.people('paperless'), [BEN]);
  });
});

test('a delete-data removal (deleteAllAppSecretsAt) takes every person\'s key for the app; a keep-data one keeps them', async () => {
  const { deleteAllAppSecretsAt } = await import('../src/lib/infrastructure/secrets');
  await withVault(async (vault, base) => {
    for (const app of ['immich', 'paperless']) await vault.write(entry(app, ANA));
    await deleteAllAppSecretsAt(base, 'immich');
    assert.equal(await vault.read('immich', ANA), null);
    assert.ok(await vault.read('paperless', ANA));
  });
  // The uninstaller calls it only for a delete-data removal (market-installed-safety.spec.ts checks the calls).
});

test('an app restore clears the app but keeps every person\'s key for it; a delete-data removal takes them', async () => {
  await withVault(async (vault, base) => {
    for (const person of [ANA, BEN]) await vault.write(entry('immich', person, person === BEN ? { made: 'manual' } : {}));
    await vault.write(entry('paperless-ngx', ANA));
    // What the uninstall of an app restore runs (uninstallApp's keepVault).
    await deleteAllAppSecretsAt(base, 'immich', { keepVault: true });
    assert.deepEqual((await vault.people('immich')).sort(), [ANA, BEN].sort());
    assert.equal((await vault.read('immich', BEN))?.made, 'manual', 'a pasted key too: the app shows it only once');
    // A removal that deletes the app's data.
    await deleteAllAppSecretsAt(base, 'immich');
    assert.deepEqual(await vault.people('immich'), []);
    assert.deepEqual(await vault.people('paperless-ngx'), [ANA], 'another app\'s keys stay');
  });
});

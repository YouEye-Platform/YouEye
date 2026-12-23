/**
 * An admin's agent writing an app (validate_app_manifest, try_app_manifest): the market generator's own findings for a
 * source (lib/market/market-findings.ts), and a draft saved as a test app of the box's own (lib/market/file-apps.ts):
 * the strict parser decides, the draft replaces the app's earlier draft or file and keeps its image as an earlier one.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { DRAFT_LIMITS, fileMarketAppToMarketApp, saveDraftApp } from '../src/lib/market/file-apps';
import { marketFindings } from '../src/lib/market/market-findings';
import { appDocument } from './fixtures/app-format';

const yaml = (changes: Record<string, unknown> = {}) => stringify(appDocument(changes), { aliasDuplicateObjects: false });
const lanApp = (changes: Record<string, unknown> = {}) => yaml({ lan: { reason: 'Finds devices', discovery: ['mdns'] }, ...changes });

test('the generator\'s findings: none for a good app, the same lines the market build refuses with', () => {
  assert.deepEqual(marketFindings({ manifest: yaml(), setups: {} }), []);
  assert.deepEqual(marketFindings({ manifest: yaml({ id: 'Demo_App' }) }).length > 0, true);
  const lan = marketFindings({ manifest: lanApp({ requires: { youeye: '>=0.6.21' } }) });
  assert.equal(lan.length, 1);
  assert.match(lan[0], /^lan: an app on the home network needs its own sign-in/);
  assert.match(marketFindings({ manifest: lanApp({ public_access: true }) }).join('\n'), /lan needs YouEye 0\.6\.21, but requires\.youeye is missing/);
  assert.deepEqual(marketFindings({ manifest: lanApp({ public_access: true, requires: { youeye: '>=0.6.21' } }) }), []);
  const broken = marketFindings({ manifest: 'schema: youeye.app.v1\nid: demo\n' });
  assert.ok(broken.length > 0 && broken.every((line) => typeof line === 'string' && line.length > 0), broken.join('\n'));
  assert.ok(marketFindings({ manifest: 'not: [yaml' }).length > 0);
});

test('a draft is saved as the box\'s own test app; a newer draft replaces it, a person\'s app file is never replaced', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-draft-'));
  const storePath = join(root, 'store.json');
  try {
    const entry = await saveDraftApp({ manifest: yaml(), by: 'Claude Code' }, storePath);
    assert.equal(entry.sourceId, 'file:demo');
    assert.equal(entry.appId, 'demo');
    assert.equal(entry.draft, true);
    assert.equal(entry.image, undefined, 'a draft pulls its image from its registry');
    assert.equal(entry.fileName, 'Draft from Claude Code');
    assert.equal(fileMarketAppToMarketApp(entry).sourceName, 'Draft');
    assert.equal(entry.manifest.containers[0].imageFile, undefined);

    // A draft whose image the box had (an earlier version), then a newer draft: that image is kept as an earlier one.
    const stored = JSON.parse(await readFile(storePath, 'utf8'));
    stored.entries['file:demo'].image = { digest: `sha256:${'c'.repeat(64)}`, sha256: 'd'.repeat(64), size: 10, fingerprint: 'e'.repeat(64) };
    await writeFile(storePath, JSON.stringify(stored));
    const newer = await saveDraftApp({ manifest: yaml({ version: '1.1.0' }), by: '' }, storePath);
    assert.equal(newer.manifest.version, '1.1.0');
    assert.deepEqual(newer.earlierImages, [`sha256:${'c'.repeat(64)}`]);
    assert.equal(newer.addedAt, entry.addedAt);
    assert.equal(newer.fileName, 'Draft from an AI agent');

    // A person's own app file of the same id is never replaced by a draft.
    const person = JSON.parse(await readFile(storePath, 'utf8'));
    delete person.entries['file:demo'].draft;
    person.entries['file:demo'].fileName = 'demo.youeye';
    await writeFile(storePath, JSON.stringify(person));
    await assert.rejects(saveDraftApp({ manifest: yaml({ version: '1.2.0' }), by: 'x' }, storePath), /added from a file by a person/);
    const kept = JSON.parse(await readFile(storePath, 'utf8')).entries['file:demo'];
    assert.equal(kept.fileName, 'demo.youeye');
    assert.equal(kept.draft, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a draft the strict parser refuses, or one too large, is not saved', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-draft-'));
  const storePath = join(root, 'store.json');
  try {
    await assert.rejects(saveDraftApp({ manifest: '', by: 'x' }, storePath), /no manifest/);
    await assert.rejects(saveDraftApp({ manifest: 'schema: youeye.app.v1\nid: demo\n', by: 'x' }, storePath));
    await assert.rejects(saveDraftApp({ manifest: yaml({ image: 'ghcr.io/example/demo:latest' }), by: 'x' }, storePath));
    await assert.rejects(saveDraftApp({ manifest: yaml() + `# ${'x'.repeat(DRAFT_LIMITS.text)}\n`, by: 'x' }, storePath), /larger than/);
    const many = Object.fromEntries(Array.from({ length: DRAFT_LIMITS.setups + 1 }, (_, n) => [`s${n}.sh`, 'true']));
    await assert.rejects(saveDraftApp({ manifest: yaml(), setups: many, by: 'x' }, storePath), /at most/);
    await assert.rejects(saveDraftApp({ manifest: yaml(), setups: { 'a.sh': 1 as unknown as string }, by: 'x' }, storePath), /setups/);
    await assert.rejects(readFile(storePath), { code: 'ENOENT' }, 'nothing was written');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/**
 * An app with AI can always be restored from its backup, and keeps today's AI choices (backup/app-restore-ai.ts):
 * the plan made before anything is removed, the note a cut restore leaves, and the engine's take-over of the connection.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import * as aiSwitch from '../src/lib/market/ai-switch';
import * as leftovers from '../src/lib/backup/leftovers';
import * as restoredAI from '../src/lib/market/restored-managed-ai';
import { connected, INSTALL_ID, OTHER, OWNER } from './fixtures/managed-ai-world';

const require = createRequire(import.meta.url);
const source = (file: string) => readFileSync(path.join(process.env.CONTROL_PANEL_ROOT || path.join(import.meta.dirname, '..'), 'src/lib', file), 'utf8');
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

class PointerLifecycleError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}
const ID = INSTALL_ID;
const NEWER = 'market:studio:30000000-0000-4000-8000-000000000003';

/** YouEye AI's record of the connection. */
const live = (more: Record<string, unknown> = {}) => ({ externalInstallationId: ID, app: { id: 'studio' }, state: 'active',
  pointer: { installationId: 'pi', instanceId: 'inst' }, routingOwner: { id: 'po', displayName: 'Owner', state: 'active', externalSubject: OWNER.id },
  selectedGroup: { id: 'home', name: 'home' }, credential: { id: 'c', preview: 'ptr_old…', revoked: false, deliveryState: 'acknowledged' },
  drift: { codes: [] as string[] }, ...more });
const app = (connection: object | undefined, more: object = {}) => ({ appId: 'studio', enabled: true, desiredState: 'running',
  lifecycleOperation: { state: 'completed' }, aiConnection: connection, ...more });

function load(pointer: Record<string, any> | 'down') {
  const exports: Record<string, any> = {};
  const mocks: Record<string, unknown> = {
    '@/lib/market/ai-switch': aiSwitch, '@/lib/market/restored-managed-ai': restoredAI, './leftovers': leftovers,
    '@/lib/pointer/managed-apps': { PointerLifecycleError, readPointerManagedApp: async (id: string) => {
      if (pointer === 'down') throw new Error('fetch failed');
      if (!pointer[id]) throw new PointerLifecycleError(404, 'installation_not_found');
      return pointer[id];
    } },
  };
  vm.runInNewContext(ts.transpileModule(source('backup/app-restore-ai.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText, { exports, Error, JSON, require: (name: string) => mocks[name] ?? require(name) });
  return exports;
}
const plan = async (pointer: Record<string, any> | 'down', input: object) => plain(await load(pointer).planRestoredAI({ appId: 'studio', ...input }));

test('AI switched off or on since the backup: the connection stays, with the switch of today', async () => {
  for (const [backup, today, state] of [['active', 'disabled', 'disabled'], ['disabled', 'active', 'active'], ['active', 'active', 'active'],
    ['disabled', 'disabled', 'disabled']] as const) {
    const mark = (value: string) => value === 'disabled' ? { turnedOff: true } : {};
    const made = await plan({ [ID]: live({ state: today }) }, { backup: app({ ...connected(backup), ...mark(backup) }),
      current: app({ ...connected(today), ...mark(today) }) });
    assert.deepEqual([made.keep, made.archive, made.connect], [[ID], [], undefined]);
    assert.deepEqual([made.restored.state, made.restored.turnedOff], [state, state === 'disabled' ? true : undefined], `${backup} → ${today}`);
  }
});

test('another group and another owner since the backup: the connection stays with those of today', async () => {
  const now = live({ selectedGroup: { id: 'kids', name: 'Kids' }, routingOwner: { id: 'po2', state: 'active', externalSubject: OTHER.id } });
  const made = await plan({ [ID]: now }, { backup: app(connected()), current: app({ ...connected(), modelGroupId: 'kids', ownerUserId: OTHER.id }) });
  assert.deepEqual([made.restored.modelGroupId, made.restored.groupName, made.restored.ownerUserId, made.restored.pointerOwnerId],
    ['kids', 'Kids', OTHER.id, 'po2']);
  assert.equal(made.restored.keyPreview, connected().keyPreview);
});

test('an owner who is away for now keeps the connection, which then needs attention, as before the restore', async () => {
  const away = live({ routingOwner: { ...live().routingOwner, state: 'disabled' }, drift: { codes: ['routing_owner_unavailable'] } });
  const made = await plan({ [ID]: away }, { backup: app({ ...connected(), state: 'needs_attention' }), current: app({ ...connected(), state: 'needs_attention' }) });
  assert.deepEqual([made.keep, made.restored.state, made.restored.turnedOff], [[ID], 'needs_attention', undefined]);
});

test('an app removed since (its key is revoked) is connected again, with the choice of the backup', async () => {
  const gone = live({ state: 'archived', credential: { ...live().credential, revoked: true } });
  for (const pointer of [{ [ID]: gone }, {}]) {
    for (const [state, on] of [['active', true], ['disabled', false]] as const) {
      const made = await plan(pointer, { backup: app(connected(state)), current: null });
      assert.deepEqual(made, { keep: [], archive: [], connect: { on, ownerUserId: OWNER.id, modelGroupId: 'home' }, today: null });
    }
  }
});

test('an app removed and installed anew is connected again as it is today; the connection it has now goes with the removal', async () => {
  const gone = live({ state: 'archived', credential: { ...live().credential, revoked: true } });
  const today = { ...connected('disabled'), turnedOff: true, externalInstallationId: NEWER, modelGroupId: 'kids', ownerUserId: OTHER.id };
  const made = await plan({ [ID]: gone, [NEWER]: live({ externalInstallationId: NEWER }) }, { backup: app(connected()), current: app(today) });
  const now = { on: false, ownerUserId: OTHER.id, modelGroupId: 'kids' };
  assert.deepEqual(made, { keep: [], archive: [], connect: now, today: now });
  // Installed anew without AI: nothing of today's to keep.
  const without = await plan({ [ID]: gone }, { backup: app(connected()), current: app(undefined) });
  assert.deepEqual(without.connect, { on: true, ownerUserId: OWNER.id, modelGroupId: 'home' });
});

test('a key, group or instance that is not the backup\'s any more: a new connection, and the old one is archived', async () => {
  for (const more of [{ credential: { ...live().credential, preview: 'ptr_other…' } }, { credential: { ...live().credential, deliveryState: 'pending_acknowledgement' } },
    { credential: null }, { selectedGroup: null }, { state: 'error' }, { pointer: { installationId: 'pi', instanceId: 'other' } },
    { drift: { codes: ['instance_state_mismatch'] } }, { app: { id: 'other' } }]) {
    const made = await plan({ [ID]: live(more) }, { backup: app(connected()), current: null });
    assert.deepEqual([made.restored, made.keep, made.archive, made.connect.on], [undefined, [], [ID], true], JSON.stringify(more));
    // The installed app's own is archived by its removal.
    assert.deepEqual((await plan({ [ID]: live(more) }, { backup: app(connected()), current: app(connected()) })).archive, []);
  }
});

test('an app stopped by an older YouEye, which turned its key off, is no person\'s choice', async () => {
  const stopped = app(connected('disabled'), { enabled: false, desiredState: 'stopped' });
  assert.equal((await plan({ [ID]: live({ state: 'disabled' }) }, { backup: app(connected()), current: stopped })).restored.state, 'active');
  // Backed up like that and the app isn't here (a setup from a backup): on as well.
  assert.equal((await plan({ [ID]: live({ state: 'disabled' }) }, { backup: stopped, current: null })).restored.state, 'active');
  // Off in the older record of an app that runs is a person's.
  assert.equal((await plan({ [ID]: live({ state: 'disabled' }) }, { backup: app(connected()), current: app(connected('disabled')) })).restored.turnedOff, true);
  // The backup had AI on, YouEye AI has it off, and nothing here says why: it stays off.
  assert.equal((await plan({ [ID]: live({ state: 'disabled' }) }, { backup: app(connected()), current: null })).restored.turnedOff, true);
});

test('YouEye AI not answering refuses the restore in words that name it; an app without AI in its backup asks nothing', async () => {
  await assert.rejects(plan('down', { backup: app(connected()), current: app(connected()) }), (error: Error) => {
    assert.equal(error.message, 'studio uses YouEye AI, which does not answer now. Restore it again once YouEye AI runs. The app was left as it was');
    return true;
  });
  assert.deepEqual(await plan('down', { backup: app(undefined), current: app(connected()) }),
    { keep: [], archive: [], today: { on: true, ownerUserId: OWNER.id, modelGroupId: 'home' } });
  await assert.rejects(plan({}, { backup: app({ ...connected(), credentialSecret: 'other' }), current: null }), /identity is incomplete/);
});

test('the way back has what the app had before, also when YouEye AI does not answer', async () => {
  // The failed restore's app is what is installed now: its choices count for nothing.
  const made = await plan({ [ID]: live() }, { backup: app({ ...connected('disabled'), turnedOff: true }), current: app(connected()), wayBack: true });
  assert.deepEqual([made.restored.state, made.restored.turnedOff], ['disabled', true]);
  const down = await plan('down', { backup: app(connected()), current: app({ ...connected(), externalInstallationId: NEWER }), wayBack: true });
  assert.deepEqual(down, { keep: [ID, NEWER], connect: { on: true, ownerUserId: OWNER.id, modelGroupId: 'home' }, archive: [ID, NEWER], today: null });
});

test('a restore that was cut and is repeated still knows the choice of before', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'copies-'));
  try {
    const api = load({});
    const copy = (time: string, n: number) => path.join(root, `app-studio-2026-12-${time}-20000000-0000-4000-8000-00000000000${n}`);
    for (const dir of [copy('01T10-00-00', 1), copy('02T10-00-00', 2), copy('03T10-00-00', 3), path.join(root, 'app-other-2026-12-04T10-00-00-20000000-0000-4000-8000-000000000004')]) await mkdir(dir);
    assert.equal(await api.readNotedAIChoice('studio', root), null);
    const off = { on: false, ownerUserId: OWNER.id, modelGroupId: 'kids' };
    await api.noteAIChoice(copy('02T10-00-00', 2), off);
    // An older copy's note is no choice of today: the newest made none, or it is damaged, or it says that the app had no AI.
    assert.equal(await api.readNotedAIChoice('studio', root), null);
    await writeFile(path.join(copy('03T10-00-00', 3), 'ai.json'), '{"on":');
    assert.equal(await api.readNotedAIChoice('studio', root), null);
    await api.noteAIChoice(copy('03T10-00-00', 3), null);
    assert.equal(await api.readNotedAIChoice('studio', root), null);
    await api.noteAIChoice(copy('03T10-00-00', 3), off);
    const noted = plain(await api.readNotedAIChoice('studio', root));
    assert.deepEqual(noted, off);
    assert.equal((await stat(path.join(copy('02T10-00-00', 2), 'ai.json'))).mode & 0o777, 0o600);
    assert.equal(await api.readNotedAIChoice('studio', path.join(root, 'none')), null);
    // Cut after the app was gone, or while it was put back: what is there says nothing of the choice.
    for (const [current, unfinished] of [[null, false], [app(undefined), false], [app(connected()), true]] as const) {
      const again = await plan({}, { backup: app(connected()), current, unfinished, noted });
      assert.deepEqual(again.connect, noted);
      assert.deepEqual(again.today, noted, 'and the next copy notes it again');
      assert.equal((await plan({ [ID]: live() }, { backup: app(connected()), current, unfinished, noted })).restored.turnedOff, true);
    }
    // The app is back and works: its record says what it has today.
    assert.equal((await plan({}, { backup: app(connected()), current: app(connected()), noted })).connect.on, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the engine goes on with the connection as YouEye AI has it, and sets only its switch', async () => {
  const engine = source('market/engine.ts');
  const from = engine.indexOf('async function provisionManagedAI(');
  const code = engine.slice(from, engine.indexOf('function shouldEnableSSO(', from));
  assert.ok(from > 0 && code.length > 500);
  const run = async (current: any, restored: object, key: string | null = 'ptr_key') => {
    const calls: string[] = [];
    const deps = { usesManagedAI: () => true, readPointerManagedApp: async () => current, readAppSecret: async () => key, ...restoredAI,
      setPointerManagedAppEnabled: async (_id: string, on: boolean) => { calls.push(on ? 'on' : 'off'); } };
    const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const provision = new Function(...Object.keys(deps), `${js}\nreturn provisionManagedAI;`)(...Object.values(deps));
    const config = { aiSettings: { enabled: true } as { runtimeCredential?: string } };
    const context = {};
    const connection = await provision({ metadata: { id: 'studio' } }, config, context, restored);
    assert.deepEqual(context, {}, 'a failed reinstall leaves the connection alone');
    return { connection, calls, key: config.aiSettings.runtimeCredential };
  };
  const off = { ...connected('disabled'), turnedOff: true };
  assert.deepEqual(await run(live({ state: 'disabled' }), off), { connection: off, calls: [], key: 'ptr_key' });
  assert.deepEqual((await run(live(), off)).calls, ['off']);
  assert.deepEqual((await run(live({ state: 'disabled' }), connected())).calls, ['on']);
  const away = live({ state: 'disabled', routingOwner: { ...live().routingOwner, state: 'disabled' }, drift: { codes: ['routing_owner_unavailable'] } });
  assert.deepEqual((await run(away, connected())).calls, [], 'YouEye AI would refuse to turn it on');
  await assert.rejects(run(live(), connected(), null), /changed in YouEye AI during the restore/);
  await assert.rejects(run(live({ state: 'archived' }), connected()), /changed in YouEye AI during the restore/);
});

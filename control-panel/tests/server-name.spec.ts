// Run: node --import tsx --test tests/server-name.spec.ts
// One rename path for the server's name (lib/ui/server-name.ts): youeye.yaml (YouEye ID, the apps, the CLI) and the
// dashboard always take a new name together, through the Title Studio save, reconfigure and the one start-time sync.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import * as nextServer from 'next/server';
import * as serverName from '../src/lib/ui/server-name';
import * as siteName from '../src/lib/ui/site-name';
import {
  followingIdentityName,
  renameServer,
  saveServerBranding,
  ServerNameError,
  syncServerNameOnce,
  type ServerNameSyncIO,
} from '../src/lib/ui/server-name';
import { UIBridgeError, type UIBranding, type UIBrandingBridge } from '../src/lib/ui/site-name';

const root = process.env.CONTROL_PANEL_ROOT || join(import.meta.dirname, '..');
const quick = { waitMs: 20, retryMs: 1, lateSaveWaitMs: 30 };
type Style = { mytitle?: { name?: string; font?: string }; mytitleRevision?: string; [key: string]: unknown };

/**
 * A box: youeye.yaml's name, and the dashboard's branding bridge as `updateBranding` behaves (a design needs a
 * revision and must carry the name; it is saved under a new revision). `log` lists every write, in order.
 */
function fakeBox(options: {
  yaml: string;
  dashboard?: string | null;
  design?: boolean;
  failYaml?: boolean;
  failBridge?: number;
  /** The bridge call gives up (no answer) though the dashboard commits the save. */
  lateCommit?: boolean;
  keepName?: boolean;
  /** youeye.yaml writes take this long (ms), as Spine's PATCH does. */
  yamlDelayMs?: number;
  setupCompleted?: boolean;
  synced?: boolean;
  /** youeye.yaml's `identity.name` (YouEye ID's name); setup stores `<server name> ID`. null: none stored. */
  identity?: string | null;
}) {
  const log: string[] = [];
  const state = {
    yaml: options.yaml,
    ui: {
      site_name: options.dashboard ?? options.yaml,
      site_name_style: (options.design === false ? { fontFamily: 'Inter' } : {
        fontFamily: 'Inter', mytitle: { name: options.dashboard ?? options.yaml, font: 'inter' }, mytitleRevision: 'a'.repeat(64),
      }) as Style,
    },
    synced: options.synced ?? false,
    identity: options.identity === null ? undefined : options.identity ?? `${options.yaml} ID`,
  };
  let next = 1;
  const bridge: UIBrandingBridge = {
    async get() { return structuredClone(state.ui) as UIBranding; },
    async put(body) {
      log.push(`dashboard ${JSON.stringify(body.site_name ?? (body.site_name_style as Style | undefined)?.mytitle?.name ?? null)}`);
      if (options.failBridge !== undefined) throw new UIBridgeError(`the dashboard answered ${options.failBridge}`, options.failBridge);
      if (options.lateCommit) {
        const name = (body.site_name_style as Style | undefined)?.mytitle?.name ?? body.site_name as string;
        setTimeout(() => { state.ui.site_name = name; }, 5);
        throw new UIBridgeError('the dashboard did not answer', 0);
      }
      const style = body.site_name_style as Style | undefined;
      if (style?.mytitle !== undefined) {
        if (body.expected_revision === undefined) throw new UIBridgeError('the dashboard answered 400', 400);
        if (body.site_name !== undefined && body.site_name !== style.mytitle.name) throw new UIBridgeError('the dashboard answered 400', 400);
        if ((state.ui.site_name_style?.mytitleRevision ?? null) !== body.expected_revision) throw new UIBridgeError('the dashboard answered 409', 409);
        if (!options.keepName) state.ui.site_name = style.mytitle.name!;
        state.ui.site_name_style = { ...style, mytitleRevision: String(next++).padStart(64, 'b') };
      } else {
        if (body.site_name !== undefined && !options.keepName) state.ui.site_name = body.site_name as string;
        if (style !== undefined) state.ui.site_name_style = style;
      }
      return structuredClone(state.ui) as UIBranding;
    },
  };
  const io: ServerNameSyncIO = {
    async yamlName() { return state.yaml; },
    async setYamlName(name, previous) {
      log.push(`yaml ${JSON.stringify(name)}`);
      if (options.yamlDelayMs) await new Promise((resolve) => setTimeout(resolve, options.yamlDelayMs));
      if (options.failYaml) throw new Error('Spine refused the change');
      state.yaml = name;
      state.identity = followingIdentityName(state.identity, previous, name) ?? state.identity;
    },
    async uiInstalled() { return options.dashboard !== null; },
    bridge,
    async followers(name) { log.push(`followers ${JSON.stringify(name)}`); },
    async setupCompleted() { return options.setupCompleted ?? true; },
    async identityName() { return state.identity; },
    async synced() { return state.synced; },
    async markSynced() { log.push('marker'); state.synced = true; },
  };
  return { state, log, io };
}

const NAMES = [`Bob's Box`, 'x'.repeat(64), '😀'.repeat(64), '"Quoted"', 'Back\\slash'];

test('a rename reaches youeye.yaml, the dashboard (its design too) and the apps, once', async () => {
  for (const name of NAMES) {
    for (const design of [true, false]) {
      const box = fakeBox({ yaml: 'DevVM', design });
      const result = await renameServer(name, {}, { ...quick, io: box.io });
      await result.followers;
      assert.equal(result.renamed, true);
      assert.deepEqual(box.log, [`yaml ${JSON.stringify(name)}`, `dashboard ${JSON.stringify(name)}`, `followers ${JSON.stringify(name)}`], name);
      assert.equal(box.state.yaml, name);
      assert.equal(box.state.ui.site_name, name);
      if (design) assert.equal(box.state.ui.site_name_style.mytitle?.name, name, 'the title is drawn from the new name');
    }
  }
});

test("YouEye ID's name follows a rename while it is the one setup derived, and comes back with a rollback", async () => {
  assert.equal(followingIdentityName('DevVM ID', 'DevVM', `Bob's Box`), `Bob's Box ID`);
  assert.equal(followingIdentityName(' DevVM ID ', ' DevVM', 'Kitchen'), 'Kitchen ID');
  assert.equal(followingIdentityName('YouEye ID', '', 'Kitchen'), 'Kitchen ID', 'setup without a name stores "YouEye ID"');
  assert.equal(followingIdentityName('Family Login', 'DevVM', 'Kitchen'), undefined, "the owner's own name stays");
  assert.equal(followingIdentityName(undefined, 'DevVM', 'Kitchen'), undefined, 'none stored: YouEye ID derives it itself');
  assert.equal(followingIdentityName('x'.repeat(64) + ' ID', 'x'.repeat(64), 'y'.repeat(64)), 'y'.repeat(64) + ' ID');

  const box = fakeBox({ yaml: 'DevVM' });
  await (await renameServer(`Bob's Box`, {}, { ...quick, io: box.io })).followers;
  assert.equal(box.state.identity, `Bob's Box ID`);
  const own = fakeBox({ yaml: 'DevVM', identity: 'Family Login' });
  await renameServer('Kitchen', {}, { ...quick, io: own.io });
  assert.equal(own.state.identity, 'Family Login');
  // The dashboard refuses: youeye.yaml gets both of its names back.
  const refused = fakeBox({ yaml: 'DevVM', failBridge: 409 });
  await assert.rejects(renameServer('Kitchen', {}, { ...quick, io: refused.io }), UIBridgeError);
  assert.deepEqual([refused.state.yaml, refused.state.identity], ['DevVM', 'DevVM ID']);
  // The start-time sync renames through the same write.
  const synced = fakeBox({ yaml: 'DevVM', dashboard: 'Kitchen' });
  assert.equal(await syncServerNameOnce(synced.io, quick), 'to-settings');
  assert.equal(synced.state.identity, 'Kitchen ID');
  // youeye.yaml's identity block goes back whole, with the name the rule gives.
  const source = readFileSync(join(root, 'src/lib/ui/server-name.ts'), 'utf8');
  assert.match(source, /followingIdentityName\(identity\?\.name, previous, name\)/);
  assert.match(source, /identity: \{ \.\.\.identity, name: identityName \}/);
});

test('a name both places hold already writes nothing and restarts no app', async () => {
  const box = fakeBox({ yaml: `Bob's Box` });
  const result = await renameServer(`Bob's Box`, {}, { ...quick, io: box.io });
  assert.deepEqual(box.log, []);
  assert.equal(result.renamed, false);
  assert.equal(result.followers, null);
  // youeye.yaml holds it, the dashboard not: only the dashboard is written, and the apps hold it already.
  const behind = fakeBox({ yaml: 'Kitchen', dashboard: 'DevVM' });
  const caught = await renameServer('Kitchen', {}, { ...quick, io: behind.io });
  assert.deepEqual(behind.log, ['dashboard "Kitchen"']);
  assert.equal(caught.followers, null);
});

test('a name the dashboard cannot take is refused before anything is written', async () => {
  for (const name of ['', 'x'.repeat(65), '😀'.repeat(65)]) {
    const box = fakeBox({ yaml: 'DevVM' });
    await assert.rejects(renameServer(name, {}, { ...quick, io: box.io }), (error) => error instanceof ServerNameError && error.status === 400);
    await assert.rejects(saveServerBranding({ site_name: name }, { ...quick, io: box.io }), ServerNameError);
    assert.deepEqual(box.log, []);
  }
});

test('a failing dashboard or youeye.yaml write is an error, never done, and youeye.yaml keeps its name', async () => {
  for (const failBridge of [409, 400, 0, 503]) {
    const box = fakeBox({ yaml: 'DevVM', failBridge });
    await assert.rejects(renameServer('Kitchen', {}, { ...quick, io: box.io }), UIBridgeError);
    assert.deepEqual(box.log, ['yaml "Kitchen"', 'dashboard "Kitchen"', 'yaml "DevVM"'], `${failBridge}`);
    assert.equal(box.state.yaml, 'DevVM');
  }
  const kept = fakeBox({ yaml: 'DevVM', keepName: true });
  await assert.rejects(renameServer('Kitchen', {}, { ...quick, io: kept.io }), /kept another name/);
  assert.equal(kept.state.yaml, 'DevVM');
  assert.ok(!kept.log.some((line) => line.startsWith('followers')));
  const spine = fakeBox({ yaml: 'DevVM', failYaml: true });
  await assert.rejects(renameServer('Kitchen', {}, { ...quick, io: spine.io }), /Spine refused/);
  assert.deepEqual(spine.log, ['yaml "Kitchen"'], 'the dashboard is not written');
  assert.equal(spine.state.ui.site_name, 'DevVM');
});

test('a save that got no answer but was committed late keeps the new name everywhere', async () => {
  const box = fakeBox({ yaml: 'DevVM', lateCommit: true });
  const result = await renameServer('Kitchen', {}, { ...quick, io: box.io });
  await result.followers;
  assert.equal(result.branding?.site_name, 'Kitchen');
  assert.equal(box.state.yaml, 'Kitchen', 'not set back');
  assert.deepEqual(box.log, ['yaml "Kitchen"', 'dashboard "Kitchen"', 'followers "Kitchen"']);
  // No answer and no commit: set back once the wait is over.
  const lost = fakeBox({ yaml: 'DevVM', failBridge: 0 });
  await assert.rejects(renameServer('Kitchen', {}, { ...quick, io: lost.io }), UIBridgeError);
  assert.equal(lost.state.yaml, 'DevVM');
});

test('a rename and the start-time sync run one at a time, the sync reading both names inside', async () => {
  // Right after the update: youeye.yaml DevVM, the dashboard Kitchen (an older Title Studio rename). The owner saves
  // Attic in Title Studio while the sync starts: the sync must not write Kitchen over it.
  const box = fakeBox({ yaml: 'DevVM', dashboard: 'Kitchen', yamlDelayMs: 10 });
  const save = saveServerBranding({
    site_name: 'Attic', site_name_style: { ...box.state.ui.site_name_style, mytitle: { name: 'Attic', font: 'inter' } },
    expected_revision: box.state.ui.site_name_style.mytitleRevision,
  }, { ...quick, io: box.io });
  const sync = syncServerNameOnce(box.io, quick);
  await save;
  assert.equal(await sync, 'in-step');
  assert.equal(box.state.yaml, 'Attic');
  assert.equal(box.state.ui.site_name, 'Attic');
});

test("reconfigure's caller-run followers: renamed, and the apps left to the caller", async () => {
  const box = fakeBox({ yaml: 'DevVM' });
  const result = await renameServer('Kitchen', { style: { fontFamily: 'Inter', mytitle: { name: 'old', font: 'inter' } } }, { ...quick, io: box.io, followers: 'caller' });
  assert.equal(result.renamed, true);
  assert.equal(result.followers, null);
  assert.deepEqual(box.log, ['yaml "Kitchen"', 'dashboard "Kitchen"']);
  assert.equal(box.state.ui.site_name_style.mytitle?.name, 'Kitchen', 'a given design takes the name');
  // No dashboard installed: youeye.yaml alone.
  const bare = fakeBox({ yaml: 'DevVM', dashboard: null });
  const alone = await renameServer('Kitchen', {}, { ...quick, io: bare.io, followers: 'caller' });
  assert.equal(alone.branding, null);
  assert.deepEqual(bare.log, ['yaml "Kitchen"']);
});

test('a Title Studio save: a new name renames the server once; a style-only save stays on the dashboard', async () => {
  const studio = (box: ReturnType<typeof fakeBox>, name: string) => ({
    site_name: name,
    site_name_style: { ...box.state.ui.site_name_style, mytitle: { name, font: 'inter' } },
    expected_revision: box.state.ui.site_name_style.mytitleRevision,
    accent_color: '#8B5CF6',
  });
  const box = fakeBox({ yaml: 'DevVM' });
  const saved = await saveServerBranding(studio(box, `Bob's Box`), { ...quick, io: box.io });
  await saved.followers;
  assert.equal(saved.branding.site_name, `Bob's Box`);
  assert.deepEqual(box.log, ['yaml "Bob\'s Box"', 'dashboard "Bob\'s Box"', 'followers "Bob\'s Box"']);

  const style = fakeBox({ yaml: 'DevVM' });
  const kept = await saveServerBranding(studio(style, 'DevVM'), { ...quick, io: style.io });
  assert.equal(kept.renamed, false);
  assert.deepEqual(style.log, ['dashboard "DevVM"'], 'forwarded, no rename');
  const accent = fakeBox({ yaml: 'DevVM' });
  await saveServerBranding({ accent_color: '#112233' }, { ...quick, io: accent.io });
  assert.deepEqual(accent.log, ['dashboard null']);

  // The design changed meanwhile (another tab saved): 409, youeye.yaml keeps its name.
  const stale = fakeBox({ yaml: 'DevVM' });
  await assert.rejects(saveServerBranding({ ...studio(stale, 'Kitchen'), expected_revision: 'c'.repeat(64) }, { ...quick, io: stale.io }),
    (error) => error instanceof UIBridgeError && error.status === 409);
  assert.equal(stale.state.yaml, 'DevVM');
});

test('the start-time sync: a quoted youeye.yaml name that never reached the dashboard gets there, once', async () => {
  // Set up as DevVM (YouEye ID "DevVM ID"), then an older reconfigure to a name with ' or \ lost it on its way to the
  // dashboard: YouEye ID still has the dashboard's name.
  for (const name of [`Bob's Box`, 'Back\\slash']) {
    const box = fakeBox({ yaml: name, dashboard: 'DevVM', identity: 'DevVM ID' });
    assert.equal(await syncServerNameOnce(box.io, quick), 'to-dashboard');
    assert.deepEqual(box.log, [`dashboard ${JSON.stringify(name)}`, 'marker'], 'the apps hold youeye.yaml\'s name already');
    assert.equal(box.state.ui.site_name, name);
    assert.equal(await syncServerNameOnce(box.io, quick), 'done-before');
    assert.equal(box.log.length, 2, 'no loop on the next start');
  }
});

test("the start-time sync: a Title Studio rename reaches youeye.yaml and the apps, once", async () => {
  // youeye.yaml's name has no ' or \ (or the dashboard could not take it): the dashboard's name is the owner's last.
  for (const [settings, dashboard] of [['DevVM', 'Kitchen'], ['DevVM', `Bob's Box`], ['x'.repeat(65), 'Kitchen']]) {
    const box = fakeBox({ yaml: settings, dashboard });
    assert.equal(await syncServerNameOnce(box.io, quick), 'to-settings', `${settings} / ${dashboard}`);
    assert.deepEqual(box.log, [`yaml ${JSON.stringify(dashboard)}`, `followers ${JSON.stringify(dashboard)}`, 'marker']);
    assert.equal(box.state.yaml, dashboard);
    assert.equal(await syncServerNameOnce(box.io, quick), 'done-before');
    assert.equal(box.log.length, 3, 'no loop on the next start');
  }
});

test("the start-time sync: a quoted setup name renamed in an older Title Studio keeps the owner's rename", async () => {
  // Set up as "Bob's Box" (YouEye ID "Bob's Box ID"), renamed to The Millers in an older Title Studio (the dashboard
  // alone): the dashboard's name and design stay, youeye.yaml, YouEye ID and the apps take them.
  const box = fakeBox({ yaml: `Bob's Box`, dashboard: 'The Millers' });
  const design = structuredClone(box.state.ui.site_name_style);
  assert.equal(await syncServerNameOnce(box.io, quick), 'to-settings');
  assert.deepEqual(box.log, [`yaml "The Millers"`, `followers "The Millers"`, 'marker'], 'the dashboard is not written');
  assert.deepEqual([box.state.yaml, box.state.identity, box.state.ui.site_name], ['The Millers', 'The Millers ID', 'The Millers']);
  assert.deepEqual(box.state.ui.site_name_style, design);
  // A YouEye ID name the owner chose, or none stored (a box set up before setup stored it): the dashboard wins too.
  for (const identity of ['Family Login', null, `The Millers`]) {
    const other = fakeBox({ yaml: `Anna's Cloud`, dashboard: 'The Millers', identity });
    assert.equal(await syncServerNameOnce(other.io, quick), 'to-settings', String(identity));
    assert.equal(other.state.ui.site_name, 'The Millers');
  }
});

test('the start-time sync: a dashboard without a saved Title Studio design takes the settings name', async () => {
  // Its database is new or restored ("YouEye", the default), or it never saved a design: no rename was made there.
  for (const dashboard of ['YouEye', 'Kitchen']) {
    const box = fakeBox({ yaml: 'DevVM', dashboard, design: false });
    assert.equal(await syncServerNameOnce(box.io, quick), 'to-dashboard', dashboard);
    assert.deepEqual(box.log, ['dashboard "DevVM"', 'marker']);
    assert.equal(box.state.yaml, 'DevVM');
  }
});

test('the start-time sync: in step, waiting, and a failure that is tried again', async () => {
  const inStep = fakeBox({ yaml: `Bob's Box` });
  assert.equal(await syncServerNameOnce(inStep.io, quick), 'in-step');
  assert.deepEqual(inStep.log, ['marker']);
  for (const box of [fakeBox({ yaml: 'DevVM', dashboard: 'Kitchen', setupCompleted: false }), fakeBox({ yaml: 'DevVM', dashboard: null })]) {
    assert.equal(await syncServerNameOnce(box.io, quick), 'waiting');
    assert.deepEqual(box.log, [], 'no marker: the next try does it');
  }
  const failing = fakeBox({ yaml: 'DevVM', dashboard: 'Kitchen', failYaml: true });
  await assert.rejects(syncServerNameOnce(failing.io, quick), /Spine refused/);
  assert.ok(!failing.log.includes('marker'));
});

/** The Control Panel's Title Studio route with its dependencies replaced. */
function brandingRoute(box: ReturnType<typeof fakeBox>, session = { isAdmin: true }) {
  const path = 'src/app/api/ui/branding/route.ts';
  const output = ts.transpileModule(readFileSync(join(root, path), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: path,
  }).outputText;
  const renames: string[] = [];
  const followers: Promise<void>[] = [];
  const dependencies: Record<string, unknown> = {
    'next/server': nextServer,
    fs: { readFileSync: () => 'token' },
    '@/lib/market/constants': { CONTAINER_DOMAIN: 'youeye' },
    '@/lib/auth/session': { getSession: async () => session },
    '@/lib/ui/site-name': siteName,
    '@/lib/ui/server-name': {
      ...serverName,
      saveServerBranding: async (body: Record<string, unknown>) => {
        const result = await saveServerBranding(body, { ...quick, io: box.io });
        if (result.renamed) renames.push(result.branding.site_name as string);
        if (result.followers) followers.push(result.followers);
        return result;
      },
    },
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a module's exports, loaded without its types
  const exports: Record<string, any> = {};
  new Function('require', 'exports', 'console', output)((name: string) => {
    if (!(name in dependencies)) throw new Error(`Unexpected test dependency: ${name}`);
    return dependencies[name];
  }, exports, { error() {}, log() {} });
  const put = (body: unknown) => exports.PUT({ json: async () => body }) as Promise<Response>;
  return { put, renames, followers };
}

test('PUT /api/ui/branding: name change → one rename; style only → none; a refusal is the answer', async () => {
  const box = fakeBox({ yaml: 'DevVM' });
  const route = brandingRoute(box);
  const body = (name: string, revision = box.state.ui.site_name_style.mytitleRevision) => ({
    site_name: name, site_name_style: { ...box.state.ui.site_name_style, mytitle: { name, font: 'inter' } }, expected_revision: revision,
  });
  const renamed = await route.put(body('Kitchen'));
  assert.equal(renamed.status, 200);
  assert.equal((await renamed.json()).site_name, 'Kitchen');
  await Promise.all(route.followers);
  assert.deepEqual(route.renames, ['Kitchen']);
  assert.equal(box.log.filter((line) => line.startsWith('yaml')).length, 1);
  assert.equal(box.log.filter((line) => line.startsWith('followers')).length, 1);

  const styleOnly = await route.put({ ...body('Kitchen'), accent_color: '#112233' });
  assert.equal(styleOnly.status, 200);
  assert.deepEqual(route.renames, ['Kitchen'], 'not renamed again');

  const stale = await route.put(body('Attic', 'c'.repeat(64)));
  assert.equal(stale.status, 409, 'Title Studio says the design changed; reload');
  assert.equal(box.state.yaml, 'Kitchen');
  const tooLong = await route.put({ site_name: 'x'.repeat(65) });
  assert.equal(tooLong.status, 400);
  assert.deepEqual(await tooLong.json(), { error: 'The server name must be 1 to 64 characters' });

  const down = fakeBox({ yaml: 'DevVM', failBridge: 0 });
  const unreachable = await brandingRoute(down).put({ site_name: 'Kitchen' });
  assert.equal(unreachable.status, 502);
  assert.equal(down.state.yaml, 'DevVM');
  const standard = await brandingRoute(fakeBox({ yaml: 'DevVM' }), { isAdmin: false }).put({ site_name: 'Kitchen' });
  assert.equal(standard.status, 403);
});

test('reconfigure renames through the same path; youeye.yaml is not written with the name before it', () => {
  const reconfigure = readFileSync(join(root, 'src/lib/reconfigure/index.ts'), 'utf8');
  assert.ok(reconfigure.includes("renameServer(siteName, { style: req.site_name_style }, { followers: 'caller' })"));
  const patch = reconfigure.slice(reconfigure.indexOf('const patchData'), reconfigure.indexOf('const applySiteConfiguration'));
  assert.doesNotMatch(patch, /site_name/);
  const instrumentation = readFileSync(join(root, 'src/instrumentation.ts'), 'utf8');
  assert.ok(instrumentation.includes('startServerNameSync()'));
});

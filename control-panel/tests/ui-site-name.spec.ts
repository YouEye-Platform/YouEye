import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { designSchema } from '../../packages/branding/lib/design';
import * as siteName from '../src/lib/ui/site-name';
import * as identityName from '../src/lib/identity/name';
import * as domainName from '../src/lib/domain-name';
import {
  brandingUpdate,
  siteNameProblem,
  SITE_NAME_MAX_LENGTH,
  UIBridgeError,
  writeUISiteName,
  type UIBranding,
  type UIBrandingBridge,
} from '../src/lib/ui/site-name';

const root = process.env.CONTROL_PANEL_ROOT || join(import.meta.dirname, '..');
const REVISION = 'a'.repeat(64);
const NAMES = [`Bob's Box`, '"Quoted"', 'Back\\slash', '$(id)', `'; DROP TABLE system_settings; --`, 'x'.repeat(64)];

/**
 * The UI's branding bridge as `updateBranding` (ui/src/lib/db/queries/branding.ts) behaves: values are stored as
 * given (drizzle parameters); a Title Studio design needs a revision, must carry the server name, and is saved
 * under a new revision.
 */
type Style = { mytitle?: { name?: string; font?: string }; mytitleRevision?: string; [key: string]: unknown };

function fakeUI(initial: UIBranding = {}) {
  const state: { site_name?: unknown; site_name_style?: Style | null; icon_config?: unknown } = { ...initial } as never;
  const puts: Record<string, unknown>[] = [];
  let next = 1;
  const bridge: UIBrandingBridge = {
    async get() { return structuredClone(state); },
    async put(body) {
      puts.push(structuredClone(body));
      const style = body.site_name_style as Style | undefined;
      if (style?.mytitle !== undefined) {
        if (body.expected_revision === undefined) throw new UIBridgeError('the dashboard answered 400: Invalid branding data', 400);
        if (body.site_name !== undefined && body.site_name !== style.mytitle?.name) throw new UIBridgeError('the dashboard answered 400: Invalid branding data', 400);
        const current = state.site_name_style?.mytitleRevision ?? null;
        if (current !== body.expected_revision) throw new UIBridgeError('the dashboard answered 409', 409);
        state.site_name = style.mytitle?.name;
        state.site_name_style = { ...style, mytitleRevision: String(next++).padStart(64, 'b') };
      } else {
        if (body.site_name !== undefined) state.site_name = body.site_name;
        if (style !== undefined) state.site_name_style = style;
      }
      if (body.icon_config !== undefined) state.icon_config = body.icon_config;
      return structuredClone(state);
    },
  };
  return { state, puts, bridge };
}

const quick = { waitMs: 50, retryMs: 1 };

test('every name reaches the dashboard exactly as typed, with or without a Title Studio design', async () => {
  for (const name of NAMES) {
    const plain = fakeUI({ site_name: 'DevVM', site_name_style: { fontFamily: 'Inter' } });
    await writeUISiteName({ siteName: name }, { bridge: plain.bridge, ...quick });
    assert.equal(plain.state.site_name, name);
    assert.deepEqual(plain.state.site_name_style, { fontFamily: 'Inter' }, 'a CSS-only style is left as it is');

    const designed = fakeUI({ site_name: 'DevVM', site_name_style: { mytitle: { name: 'DevVM', font: 'x' }, mytitleRevision: REVISION } });
    await writeUISiteName({ siteName: name }, { bridge: designed.bridge, ...quick });
    assert.equal(designed.state.site_name, name);
    assert.equal(designed.state.site_name_style?.mytitle?.name, name, 'the design takes the name, so the title shows it');
    assert.equal(designed.state.site_name_style?.mytitle?.font, 'x');
    assert.equal(designed.puts[0].expected_revision, REVISION);
  }
});

test('a given style and icon are written with the name; a design in it takes the name', async () => {
  const ui = fakeUI({ site_name: 'YouEye' });
  await writeUISiteName({ siteName: `Bob's Box`, style: { fontFamily: 'Montserrat' }, iconConfig: { mode: 'letter' } }, { bridge: ui.bridge, ...quick });
  assert.deepEqual(ui.puts, [{ site_name: `Bob's Box`, site_name_style: { fontFamily: 'Montserrat' }, icon_config: { mode: 'letter' } }]);

  assert.deepEqual(brandingUpdate({ site_name_style: { mytitle: { name: 'Old' }, mytitleRevision: REVISION } },
    { siteName: 'New', style: { mytitle: { name: 'Other' } } }),
  { site_name: 'New', site_name_style: { mytitle: { name: 'New' } }, expected_revision: REVISION });
  assert.deepEqual(brandingUpdate({}, { style: { mytitle: { name: 'Only' } } }),
    { site_name_style: { mytitle: { name: 'Only' } }, expected_revision: null }, 'a first design replaces no revision');
  assert.deepEqual(brandingUpdate({ site_name_style: { mytitle: { name: 'Old' }, mytitleRevision: 'not-a-revision' } }, { siteName: 'New' }),
    { site_name: 'New', site_name_style: { mytitle: { name: 'New' }, mytitleRevision: 'not-a-revision' }, expected_revision: null });
});

test('a refused or different write is an error, never done', async () => {
  const refused: UIBrandingBridge = {
    async get() { return { site_name: 'DevVM' }; },
    async put() { throw new UIBridgeError('the dashboard answered 400: Invalid branding data', 400); },
  };
  await assert.rejects(writeUISiteName({ siteName: `Bob's Box` }, { bridge: refused, ...quick }), /answered 400/);

  const other: UIBrandingBridge = {
    async get() { return { site_name: 'DevVM' }; },
    async put() { return { site_name: 'DevVM' }; },
  };
  await assert.rejects(writeUISiteName({ siteName: `Bob's Box` }, { bridge: other, ...quick }), /kept another name/);

  let gets = 0;
  const unauthorized: UIBrandingBridge = {
    async get() { gets++; throw new UIBridgeError('the dashboard answered 401', 401); },
    async put() { throw new Error('must not write'); },
  };
  await assert.rejects(writeUISiteName({ siteName: 'A' }, { bridge: unauthorized, ...quick }), /401/);
  assert.equal(gets, 1, 'a refusal is not waited out');

  const down: UIBrandingBridge = {
    async get() { throw new UIBridgeError('the dashboard did not answer', 0); },
    async put() { throw new Error('must not write'); },
  };
  await assert.rejects(writeUISiteName({ siteName: 'A' }, { bridge: down, ...quick }), /did not answer/);
});

test('a dashboard that is restarting is waited for', async () => {
  const ui = fakeUI({ site_name: 'DevVM' });
  let gets = 0;
  const restarting: UIBrandingBridge = {
    async get() {
      gets++;
      if (gets === 1) throw new UIBridgeError('the dashboard did not answer', 0);
      if (gets === 2) throw new UIBridgeError('the dashboard answered 502', 502);
      return ui.bridge.get();
    },
    put: ui.bridge.put,
  };
  await writeUISiteName({ siteName: `Bob's Box` }, { bridge: restarting, waitMs: 5_000, retryMs: 1 });
  assert.equal(gets, 3);
  assert.equal(ui.state.site_name, `Bob's Box`);
});

test('reconfigure and setup write the name through the bridge and report a failure as one', () => {
  const reconfigure = readFileSync(join(root, 'src/lib/reconfigure/index.ts'), 'utf8');
  const setup = readFileSync(join(root, 'src/app/api/setup/run/route.ts'), 'utf8');
  for (const source of [reconfigure, setup]) {
    assert.ok(!source.includes('INSERT INTO system_settings'));
    assert.ok(source.includes('writeUISiteName('));
  }
  assert.match(reconfigure, /step: 'ui_db', status: 'error'/);
  assert.ok(reconfigure.includes("req.site_name || (req.site_name_style?.mytitle ? newSiteName : undefined)"));
  assert.ok(!reconfigure.includes('UI branding update failed (non-critical)'));
  assert.match(reconfigure, /if \(uiNameFailure\) \{\n\s+throw new Error/);
  assert.doesNotMatch(setup, /Failed to write site_name to UI database/);
  // The one start-time sync of the two names is the rename path's (lib/ui/server-name.ts, server-name.spec.ts).
  const instrumentation = readFileSync(join(root, 'src/instrumentation.ts'), 'utf8');
  assert.ok(!instrumentation.includes('lib/ui/site-name'));
});

/** The reconfigure route with its dependencies replaced; `applied` lists the requests reconfigure() was given. */
function reconfigureRoute() {
  const path = 'src/app/api/setup/reconfigure/route.ts';
  const output = ts.transpileModule(readFileSync(join(root, path), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: path,
  }).outputText;
  const applied: Record<string, unknown>[] = [];
  const dependencies: Record<string, unknown> = {
    '@/lib/market/update-admission': { withUserOperationLockWait: (run: () => unknown) => run() },
    '@/lib/auth': { getSession: async () => ({ isAdmin: true }), verifyCSRFToken: async () => true },
    '@/lib/auth/setup-names': { isReservedSetupDomain: () => false, RESERVED_SETUP_DOMAIN_ERROR: 'reserved' },
    '@/lib/reconfigure': { reconfigure: async (request: Record<string, unknown>) => { applied.push(request); return { newUrl: 'https://example.test' }; } },
    '@/lib/ui/site-name': siteName,
    '@/lib/identity/name': identityName,
    '@/lib/domain-name': domainName,
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a module's exports, loaded without its types
  const exports: Record<string, any> = {};
  new Function('require', 'exports', 'console', output)((name: string) => {
    if (!(name in dependencies)) throw new Error(`Unexpected test dependency: ${name}`);
    return dependencies[name];
  }, exports, { error() {}, log() {} });
  const post = (body: unknown) => exports.POST({ headers: new Headers({ 'X-CSRF-Token': 'csrf' }), json: async () => body }) as Promise<Response>;
  return { post, applied };
}

test('reconfigure refuses a server name the dashboard cannot take, before anything is applied', async () => {
  assert.equal(SITE_NAME_MAX_LENGTH, 64);
  // The rule is the Title Studio design's: what it takes, the route takes.
  for (const name of ['', 'x', 'x'.repeat(64), 'x'.repeat(65), 'ä'.repeat(64), 'a\u0308'.repeat(33), '😀'.repeat(64), '😀'.repeat(65)]) {
    const design = designSchema.shape.name.safeParse(name).success;
    assert.equal(siteNameProblem(name) === null, design, `${[...name].length} code points`);
  }
  const route = reconfigureRoute();
  for (const body of [{ site_name: 'x'.repeat(65) }, { site_name: 'x'.repeat(65), domain: 'example.test' }, { site_name: '' , domain: 'example.test' }]) {
    const response = await route.post(body);
    assert.equal(response.status, 400, JSON.stringify(body).slice(0, 40));
    assert.deepEqual(await response.json(), { error: 'The server name must be 1 to 64 characters' });
  }
  assert.deepEqual(route.applied, [], 'nothing applied');
  for (const name of [...NAMES, '😀'.repeat(64)]) {
    const response = await route.post({ site_name: name });
    assert.equal(response.status, 200, name);
    await response.text();
  }
  assert.deepEqual(route.applied.map((request) => request.site_name), [...NAMES, '😀'.repeat(64)]);
  const domainOnly = await route.post({ domain: 'example.test' });
  assert.equal(domainOnly.status, 200, 'no site_name: nothing to check');
  await domainOnly.text();
});

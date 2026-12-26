// The Market generator (scripts/market-build.ts): a catalog repository becomes a folder of static
// files in the published format (src/lib/market/market-format.ts) that the box's readers accept.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { stringify } from 'yaml';

import {
  MAX_NOTICE_BYTES, MarketBuildError, buildMarket, noticeOutputName, verifyFiles, verifyMarket, writeMarket, type BuiltMarket,
} from '../scripts/market-build';
import { loadApp } from '../src/lib/market/app-format/compile';
import { FIELDS_SINCE, type FieldSince } from '../src/lib/market/app-format/since';
import {
  MARKET_LIMITS, darkIconOf, fileHashOf, hasDarkIcons, readMarketAppBundle, readMarketIndex, readMarketPointer, sha256Hex,
} from '../src/lib/market/market-format';
import { PIN, appDocument } from './fixtures/app-format';

const controlRoot = process.env.CONTROL_PANEL_ROOT ?? path.resolve(__dirname, '..');
const OPTIONS = { commit: '0123abcd', sequence: 1795000000 };
const yaml = (value: unknown) => stringify(value, { aliasDuplicateObjects: false });
const SVG = (color: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1" fill="${color}"/></svg>\n`;
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');

function scratch(t: TestContext, prefix = 'market-build-'): string {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function put(root: string, file: string, content: string | Buffer): void {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), content);
}

/** Every picture under apps/ gets a provenance record (call after the pictures change). */
function writeProvenance(root: string, except: string[] = []): void {
  const assets: unknown[] = [];
  for (const id of readdirSync(path.join(root, 'apps')).sort()) {
    const walk = (dir: string) => {
      for (const name of readdirSync(path.join(root, dir)).sort()) {
        const rel = `${dir}/${name}`;
        if (statSync(path.join(root, rel)).isDirectory()) walk(rel);
        else if (/\.(svg|png|jpe?g|webp|gif)$/.test(name) && !except.includes(rel)) {
          assets.push({ path: rel, sha256: `sha256:${sha256Hex(readFileSync(path.join(root, rel)))}`,
            source: 'https://example.org/picture', evidence: 'local-capture', notes: 'Fixture.' });
        }
      }
    };
    walk(`apps/${id}`);
  }
  put(root, 'asset-provenance.json', `${JSON.stringify({ apiVersion: 'youeye.market/asset-provenance/v1', assets }, null, 2)}\n`);
}

const NOTES_PACKAGE = { url: 'https://github.com/YouEye-Platform/Notes/releases/download/v0.6.4/standalone.tar', sha256: 'd'.repeat(64), size: 52428800 };

/** A native app folder's manifest, as `native-pin` writes it: the released manifest plus `source.package`. */
function nativeDocument(changes: Record<string, unknown> = {}) {
  return appDocument({ id: 'notes', name: 'Notes', version: '0.6.4', image: undefined, port: 3000, requires: { youeye: '>=0.6.20' },
    source: { node: '24', package: NOTES_PACKAGE }, listing: listing('Notes'), ...changes });
}

function listing(name: string, extra: Record<string, unknown> = {}) {
  return { tagline: `${name} in a line`, description: `What ${name} does.`, long_description: `All about ${name}.`,
    category: 'utilities', tags: ['demo'], icon: 'box', icon_file: 'icon.svg', developer: `${name} people`, ...extra };
}

/** A small catalog: two container apps (one with setup files, screenshots and notices), one native app, one bundle. */
function fixture(t: TestContext): string {
  const root = scratch(t, 'market-fixture-');
  put(root, 'store.yaml', 'apiVersion: v1\nkind: store\nid: demo\nname: Demo Market\npublisher: Demo People\nhomepage: https://market.example.org\n');
  put(root, 'catalog.yaml', yaml({
    schema: 'youeye.catalog.v1',
    categories: [{ id: 'utilities', label: 'Utilities', icon: 'wrench', order: 1, tile: { bg: '#fff', fg: '#000' } }],
    curation: { spotlight: { title: 'Ours', apps: ['notes'] }, collections: [{ id: 'pair', label: 'Pair', apps: ['alpha', 'beta'] }] },
  }));
  put(root, 'apps/notes/youeye-app.yaml', yaml(nativeDocument()));
  put(root, 'apps/notes/icon.svg', SVG('red'));
  put(root, 'apps/alpha/youeye-app.yaml', yaml(appDocument({
    id: 'alpha', name: 'Alpha',
    listing: listing('Alpha', { screenshots: [{ path: 'screenshots/a.png', caption: 'The first view' }, { path: 'screenshots/b.svg', caption: 'Shared' }] }),
  })));
  put(root, 'apps/alpha/setup/install.yaml', yaml({ schema: 'youeye.setup.v1', for: 'install', steps: [{ wait: { http: '/health' } }] }));
  put(root, 'apps/alpha/icon.svg', SVG('red'));
  put(root, 'apps/alpha/screenshots/a.png', PNG);
  put(root, 'apps/alpha/screenshots/b.svg', SVG('blue'));
  put(root, 'apps/alpha/LICENSE.upstream.txt', 'Upstream licence\n');
  put(root, 'apps/alpha/ASSET-NOTICES.md', '# Notices\n');
  put(root, 'apps/beta/youeye-app.yaml', yaml(appDocument({ id: 'beta', name: 'Beta', listing: listing('Beta') })));
  put(root, 'apps/beta/icon.svg', SVG('blue'));
  put(root, 'bundles/pair/bundle.yaml', yaml({ schema: 'youeye.bundle.v1', id: 'pair', name: 'Pair', description: 'Both.', members: ['alpha', 'beta'] }));
  put(root, 'LICENSE', 'Catalog licence\n');
  put(root, 'README.md', 'Not published\n');
  writeProvenance(root);
  return root;
}

function refused(root: string, pattern: RegExp): void {
  assert.throws(() => buildMarket(root, OPTIONS), (error: unknown) => {
    assert.ok(error instanceof MarketBuildError, String(error));
    assert.match(error.message, pattern);
    return true;
  });
}

function refused2(root: string, options: Parameters<typeof buildMarket>[1], pattern: RegExp): void {
  assert.throws(() => buildMarket(root, options), (error: unknown) => {
    assert.ok(error instanceof MarketBuildError, String(error));
    assert.match(error.message, pattern);
    return true;
  });
}

const json = (market: BuiltMarket, file: string) => JSON.parse(market.files.get(file)!.toString('utf8'));

test('a catalog builds into files the format readers accept, with right hashes and sizes', (t) => {
  const root = fixture(t);
  const market = buildMarket(root, OPTIONS);
  assert.deepEqual(verifyFiles((file) => market.files.get(file) ?? null), []);

  const pointer = readMarketPointer(market.files.get('market.json')!);
  assert.deepEqual(json(market, 'market.json'), {
    schema: 'youeye.market.v1', name: 'Demo Market', publisher: 'Demo People', homepage: 'https://market.example.org',
    sequence: OPTIONS.sequence, commit: OPTIONS.commit, index: pointer.index,
  });
  const indexBytes = market.files.get(pointer.index.path)!;
  assert.equal(sha256Hex(indexBytes), pointer.index.sha256);
  assert.equal(indexBytes.length, pointer.index.size);
  const index = readMarketIndex(indexBytes);
  assert.deepEqual(index.warnings, []);
  assert.equal((json(market, pointer.index.path) as Record<string, unknown>).native, undefined, 'the index has no native list');
  assert.deepEqual(index.categories.map((category) => category.id), ['utilities']);
  assert.deepEqual(index.curation?.collections?.[0].apps, ['alpha', 'beta']);
  assert.deepEqual(index.bundles.map((bundle) => bundle.id), ['pair']);
  assert.match(index.bundles[0].definition, /^schema: youeye\.bundle\.v1/);

  assert.deepEqual(index.apps.map((app) => [app.id, app.kind]), [['alpha', 'container'], ['beta', 'container'], ['notes', 'native']]);
  const [alpha, beta, notes] = index.apps;
  assert.deepEqual(notes.requires, { youeye: '>=0.6.20' });
  const notesBundle = readMarketAppBundle(market.files.get(notes.bundle!.path)!);
  assert.equal(loadApp({ manifest: notesBundle.manifest }, { market: true }).containers[0].source?.package?.sha256, NOTES_PACKAGE.sha256);
  assert.deepEqual(Object.keys(json(market, pointer.index.path).apps[0]),
    ['id', 'kind', 'name', 'version', 'tagline', 'description', 'category', 'tags', 'developer', 'icon', 'runs_setup', 'bundle']);
  assert.equal(alpha.kind, 'container');
  assert.equal(alpha.description, 'What Alpha does.');
  assert.equal(alpha.runs_setup, true);
  assert.equal(beta.runs_setup, false);
  for (const app of index.apps) {
    const bytes = market.files.get(app.bundle!.path)!;
    assert.equal(sha256Hex(bytes), app.bundle!.sha256);
    assert.equal(bytes.length, app.bundle!.size);
    assert.equal(app.bundle!.path, `h/apps/${app.id}/${app.bundle!.sha256}.json`);
  }

  const bundle = readMarketAppBundle(market.files.get(alpha.bundle!.path)!);
  assert.equal(bundle.manifest, readFileSync(path.join(root, 'apps/alpha/youeye-app.yaml'), 'utf8'));
  assert.equal(bundle.setups!['install.yaml'], readFileSync(path.join(root, 'apps/alpha/setup/install.yaml'), 'utf8'));
  assert.deepEqual(Object.keys(bundle.setups ?? {}), ['install.yaml']);
  assert.deepEqual(Object.keys(bundle.files ?? {}), ['icon.svg', 'screenshots/a.png', 'screenshots/b.svg']);
  assert.equal(bundle.files!['icon.svg'], alpha.icon);
  // The manifest and setup files load as the box loads them (setup files under setup/).
  const loaded = loadApp({ manifest: bundle.manifest, setups: Object.fromEntries(Object.entries(bundle.setups ?? {}).map(([name, text]) => [`setup/${name}`, text])) });
  assert.equal(loaded.metadata.id, 'alpha');

  // Pictures are named by their hash; identical pictures (Alpha's b.svg, Beta's icon) are stored once.
  for (const file of Object.values(bundle.files ?? {})) assert.equal(sha256Hex(market.files.get(file)!), fileHashOf(file)!.sha256);
  assert.equal(bundle.files!['screenshots/b.svg'], beta.icon);
  assert.equal([...market.files.keys()].filter((file) => file.startsWith('h/files/')).length, 3);
  assert.equal(market.summary.pictures, 3);

  // Notices are copied unchanged (a name without .txt or .md gets .txt); besides them only the website is published.
  const website = /^(index\.html|(apps\/[a-z0-9-]+|make-your-own-market|notices)\/index\.html|site\.css|site\.js|fonts\/Geist(Mono)?(\.ttf|-OFL\.txt))$/;
  assert.deepEqual([...market.files.keys()].filter((file) => !file.startsWith('h/') && file !== 'market.json' && !website.test(file)),
    ['notices/LICENSE.txt', 'notices/alpha/ASSET-NOTICES.md', 'notices/alpha/LICENSE.upstream.txt']);
  assert.equal(market.files.get('notices/LICENSE.txt')!.toString(), 'Catalog licence\n');
  assert.deepEqual([...market.files.keys()].filter((file) => file.endsWith('.html')),
    ['apps/alpha/index.html', 'apps/beta/index.html', 'apps/notes/index.html', 'index.html', 'make-your-own-market/index.html', 'notices/index.html']);
  assert.equal(market.summary.pages, 6);
  assert.equal(market.files.get('notices/alpha/LICENSE.upstream.txt')!.toString(), 'Upstream licence\n');
});

test('the same commit builds byte-identical output, also through the command line', (t) => {
  const root = fixture(t);
  const [first, second] = [scratch(t), scratch(t)];
  writeMarket(first, buildMarket(root, OPTIONS));
  const cli = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/market-build.ts', root, '--out', second,
    '--commit', OPTIONS.commit, '--sequence', String(OPTIONS.sequence)], { cwd: controlRoot, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  assert.match(cli.stdout, /3 apps, 1 bundles, 1 native, 0 with a popularity score, 3 pictures, 3 notices, 6 pages; \d+ files/);
  assert.match(cli.stdout, /"Add to YouEye" button: none \(give --official or --address\)/);
  const tree = (dir: string, prefix = ''): string[] => readdirSync(path.join(dir, prefix)).sort().flatMap((name) => {
    const rel = prefix ? `${prefix}/${name}` : name;
    return statSync(path.join(dir, rel)).isDirectory() ? tree(dir, rel) : [rel];
  });
  assert.deepEqual(tree(second), tree(first));
  for (const file of tree(first)) assert.ok(readFileSync(path.join(first, file)).equals(readFileSync(path.join(second, file))), file);
  assert.deepEqual(verifyMarket(second), []);
  assert.ok(!readFileSync(path.join(second, 'market.json'), 'utf8').includes(root), 'no host paths');

  // The output folder must be empty; a plain export needs --commit and --sequence.
  const again = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/market-build.ts', root, '--out', second,
    '--commit', OPTIONS.commit, '--sequence', String(OPTIONS.sequence)], { cwd: controlRoot, encoding: 'utf8' });
  assert.equal(again.status, 1);
  assert.match(again.stderr, /is not empty/);
  const bare = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/market-build.ts', root, '--out', path.join(first, 'x')],
    { cwd: controlRoot, encoding: 'utf8' });
  assert.equal(bare.status, 1);
  assert.match(bare.stderr, /not a git checkout: give --commit <sha> and --sequence <unix seconds>/);
});

test('a changed app changes only its bundle, its pictures, its page, the index and market.json', (t) => {
  const root = fixture(t);
  const before = buildMarket(root, OPTIONS);
  const manifest = path.join(root, 'apps/alpha/youeye-app.yaml');
  writeFileSync(manifest, readFileSync(manifest, 'utf8').replace('version: 1.0.0', 'version: 1.0.1'));
  put(root, 'apps/alpha/screenshots/a.png', Buffer.concat([PNG, Buffer.from([0])]));
  writeProvenance(root);
  const after = buildMarket(root, OPTIONS);

  const removed = [...before.files.keys()].filter((file) => !after.files.has(file));
  const added = [...after.files.keys()].filter((file) => !before.files.has(file));
  const changed = [...after.files.keys()].filter((file) => before.files.has(file) && !before.files.get(file)!.equals(after.files.get(file)!));
  const kinds = (files: string[]) => files.map((file) => file.replace(/[0-9a-f]{64}/, '<sha>')).sort();
  assert.deepEqual(kinds(removed), ['h/apps/alpha/<sha>.json', 'h/files/<sha>.png', 'h/index/<sha>.json']);
  assert.deepEqual(kinds(added), ['h/apps/alpha/<sha>.json', 'h/files/<sha>.png', 'h/index/<sha>.json']);
  assert.deepEqual(changed, ['apps/alpha/index.html', 'market.json']);
  const entry = (market: BuiltMarket, id: string) => readMarketIndex(market.files.get(readMarketPointer(market.files.get('market.json')!).index.path)!)
    .apps.find((app) => app.id === id)!;
  assert.deepEqual(entry(after, 'beta'), entry(before, 'beta'));
  assert.equal(entry(after, 'alpha').version, '1.0.1');
});

test('an app using a field newer than its requires.youeye is refused (rows above the market format\'s floor)', (t) => {
  const root = fixture(t);
  const sidecarApp = (requires?: string) => yaml(appDocument({
    id: 'beta', name: 'Beta', listing: listing('Beta'), data: ['/data'],
    ...(requires ? { requires: { youeye: requires } } : {}),
    sidecars: [{ name: 'worker', image: `ghcr.io/example/worker${PIN}`, data: [{ path: '/data', from: 'main' }] }],
  }));
  // Every row so far is at or below 0.6.11, the oldest YouEye that reads a generated market: no requires needed.
  put(root, 'apps/beta/youeye-app.yaml', sidecarApp());
  assert.ok(buildMarket(root, OPTIONS));
  put(root, 'apps/alpha/youeye-app.yaml', yaml(appDocument({ id: 'alpha', name: 'Alpha', public_access: true,
    listing: listing('Alpha', { screenshots: [{ path: 'screenshots/a.png', caption: 'The first view' }, { path: 'screenshots/b.svg', caption: 'Shared' }] }) })));
  assert.ok(buildMarket(root, OPTIONS));

  // A row above the floor is enforced (a future field, added to the table for this test).
  const rows = FIELDS_SINCE as FieldSince[];
  rows.push({ document: 'app', field: 'sidecars[].data[].from', since: '0.7.1' });
  t.after(() => { rows.pop(); });
  refused(root, /apps\/beta: youeye-app\.yaml: sidecars\[\]\.data\[\]\.from needs YouEye 0\.7\.1, but requires\.youeye is missing/);
  put(root, 'apps/beta/youeye-app.yaml', sidecarApp('>=0.7.0'));
  refused(root, /sidecars\[\]\.data\[\]\.from needs YouEye 0\.7\.1, but requires\.youeye is ">=0\.7\.0"/);
  put(root, 'apps/beta/youeye-app.yaml', sidecarApp('>=0.7.1'));
  const market = buildMarket(root, OPTIONS);
  const index = readMarketIndex(market.files.get(readMarketPointer(market.files.get('market.json')!).index.path)!);
  assert.deepEqual(index.apps.find((app) => app.id === 'beta')!.requires, { youeye: '>=0.7.1' });
});

test('an app whose YouEye ID client has the public issuer (sso.public_issuer) requires YouEye 0.11.0', (t) => {
  const root = fixture(t);
  const strictApp = (changes: Record<string, unknown>) => yaml(appDocument({
    id: 'beta', name: 'Beta', listing: listing('Beta'),
    sso: { callback: '/oidc/callback', public_issuer: true, env: { OIDC_ISSUER: '${sso.issuer}', OIDC_CLIENT_ID: '${sso.client_id}' } },
    ...changes,
  }));
  put(root, 'apps/beta/youeye-app.yaml', strictApp({}));
  refused(root, /apps\/beta: youeye-app\.yaml: sso\.public_issuer needs YouEye 0\.11\.0, but requires\.youeye is missing/);
  put(root, 'apps/beta/youeye-app.yaml', strictApp({ requires: { youeye: '>=0.10.0' } }));
  refused(root, /sso\.public_issuer needs YouEye 0\.11\.0, but requires\.youeye is ">=0\.10\.0"/);
  put(root, 'apps/beta/youeye-app.yaml', strictApp({ requires: { youeye: '>=0.11.0' } }));
  const market = buildMarket(root, OPTIONS);
  const index = readMarketIndex(market.files.get(readMarketPointer(market.files.get('market.json')!).index.path)!);
  assert.deepEqual(index.apps.find((app) => app.id === 'beta')!.requires, { youeye: '>=0.11.0' });
});

test('an app on the home network needs its own sign-in and requires YouEye 0.6.21', (t) => {
  const root = fixture(t);
  const lanApp = (changes: Record<string, unknown>) => yaml(appDocument({
    id: 'beta', name: 'Beta', listing: listing('Beta'), lan: { reason: 'Finds devices', discovery: ['mdns'] },
    usb: [{ name: 'zigbee', kind: 'serial', label: 'Zigbee stick', path: '/dev/ttyUSB0' }], ...changes,
  }));
  put(root, 'apps/beta/youeye-app.yaml', lanApp({ public_access: true }));
  refused(root, /apps\/beta: youeye-app\.yaml: lan needs YouEye 0\.6\.21, but requires\.youeye is missing/);
  put(root, 'apps/beta/youeye-app.yaml', lanApp({ requires: { youeye: '>=0.6.21' } }));
  refused(root, /apps\/beta: lan: an app on the home network needs its own sign-in/);
  put(root, 'apps/beta/youeye-app.yaml', lanApp({ requires: { youeye: '>=0.6.21' }, public_access: true,
    env: { LOGIN_USER_HEADER: 'X-YouEye-Username' } }));
  refused(root, /apps\/beta: lan: an app on the home network cannot take the signed-in person from the gate's login header/);
  for (const ownSignIn of [{ public_access: true }, { credentials: [{ label: 'Admin', username: 'admin', password: 'admin_password' }] }]) {
    put(root, 'apps/beta/youeye-app.yaml', lanApp({ requires: { youeye: '>=0.6.21' }, ...ownSignIn }));
    assert.ok(buildMarket(root, OPTIONS));
  }
  // usb: alone needs no own sign-in (the app stays behind the gate), only the version.
  put(root, 'apps/beta/youeye-app.yaml', lanApp({ lan: undefined, requires: { youeye: '>=0.6.21' } }));
  assert.ok(buildMarket(root, OPTIONS));
});

test('an app that asks the owner for values (inputs:) requires YouEye 0.6.21', (t) => {
  const root = fixture(t);
  const inputsApp = (changes: Record<string, unknown>) => yaml(appDocument({
    id: 'beta', name: 'Beta', listing: listing('Beta'),
    inputs: { client_id: { label: 'Client ID', required: true }, client_secret: { label: 'Client secret', secret: true, required: true } },
    env: { CLIENT_ID: '${input.client_id}', CLIENT_SECRET: '${input.client_secret}' }, ...changes,
  }));
  put(root, 'apps/beta/youeye-app.yaml', inputsApp({}));
  refused(root, /apps\/beta: youeye-app\.yaml: inputs needs YouEye 0\.6\.21, but requires\.youeye is missing/);
  put(root, 'apps/beta/youeye-app.yaml', inputsApp({ requires: { youeye: '>=0.6.21' } }));
  const market = buildMarket(root, OPTIONS);
  const index = readMarketIndex(market.files.get(readMarketPointer(market.files.get('market.json')!).index.path)!);
  assert.deepEqual(index.apps.find((app) => app.id === 'beta')!.requires, { youeye: '>=0.6.21' });
});

test('an app whose sign-in the owner chooses (credentials[].choose) requires YouEye 0.11.0', (t) => {
  const root = fixture(t);
  const signInApp = (changes: Record<string, unknown>) => yaml(appDocument({
    id: 'beta', name: 'Beta', listing: listing('Beta'),
    credentials: [{ label: 'Dashboard', username: 'admin', password: 'admin_password', id: 'signin',
      choose: { username: 'name', password: true, change: 'restart' } }],
    env: { DASHBOARD_USER: '${credential.signin.username}', DASHBOARD_PASSWORD: '${secret.admin_password}' }, ...changes,
  }));
  put(root, 'apps/beta/youeye-app.yaml', signInApp({}));
  refused(root, /apps\/beta: youeye-app\.yaml: credentials\[\]\.(id|choose) needs YouEye 0\.11\.0, but requires\.youeye is missing/);
  put(root, 'apps/beta/youeye-app.yaml', signInApp({ requires: { youeye: '>=0.10.0' } }));
  refused(root, /credentials\[\]\.(id|choose) needs YouEye 0\.11\.0, but requires\.youeye is ">=0\.10\.0"/);
  put(root, 'apps/beta/youeye-app.yaml', signInApp({ requires: { youeye: '>=0.11.0' } }));
  const market = buildMarket(root, OPTIONS);
  const index = readMarketIndex(market.files.get(readMarketPointer(market.files.get('market.json')!).index.path)!);
  assert.deepEqual(index.apps.find((app) => app.id === 'beta')!.requires, { youeye: '>=0.11.0' });
});

test('an app with host ports or no web page requires YouEye 0.6.21', (t) => {
  const root = fixture(t);
  const voiceApp = (changes: Record<string, unknown>) => yaml(appDocument({
    id: 'beta', name: 'Beta', listing: { ...listing('Beta'), web_page: false, how_to_connect: 'Add this server in the app.' },
    port: undefined, health: { tcp: 64738 }, ports: [{ name: 'voice', protocol: 'both', container: 64738, host: 64738 }], ...changes,
  }));
  put(root, 'apps/beta/youeye-app.yaml', voiceApp({}));
  refused(root, /apps\/beta: youeye-app\.yaml: (ports|health\.tcp|listing\.web_page|listing\.how_to_connect) needs YouEye 0\.6\.21, but requires\.youeye is missing/);
  put(root, 'apps/beta/youeye-app.yaml', voiceApp({ requires: { youeye: '>=0.6.20' } }));
  refused(root, /needs YouEye 0\.6\.21, but requires\.youeye is ">=0\.6\.20"/);
  put(root, 'apps/beta/youeye-app.yaml', voiceApp({ requires: { youeye: '>=0.6.21' } }));
  assert.ok(buildMarket(root, OPTIONS));
});

test('an unknown manifest field, a wrong id and an unnamed setup file are refused, all at once', (t) => {
  const root = fixture(t);
  const manifest = path.join(root, 'apps/alpha/youeye-app.yaml');
  writeFileSync(manifest, `${readFileSync(manifest, 'utf8')}colour: blue\n`);
  put(root, 'apps/beta/youeye-app.yaml', yaml(appDocument({ id: 'gamma', name: 'Beta', listing: listing('Beta') })));
  put(root, 'apps/beta/setup/connect-alpha.yaml', yaml({ schema: 'youeye.setup.v1', for: 'connect:alpha', steps: [{ sleep: 1 }] }));
  assert.throws(() => buildMarket(root, OPTIONS), (error: unknown) => {
    assert.ok(error instanceof MarketBuildError);
    assert.match(error.message, /apps\/alpha: youeye-app\.yaml: colour: unknown field "colour"/);
    assert.match(error.message, /apps\/beta: .*no connects entry for app "alpha" names this file/);
    return true;
  });
  rmSync(path.join(root, 'apps/beta/setup'), { recursive: true });
  refused(root, /apps\/beta: id is "gamma"; it must equal the folder name/);
});

test('pictures: provenance is required and current, and a picture over the limit is refused', (t) => {
  const root = fixture(t);
  writeProvenance(root, ['apps/alpha/screenshots/a.png']);
  refused(root, /apps\/alpha\/screenshots\/a\.png: picture has no record in asset-provenance\.json/);

  writeProvenance(root);
  put(root, 'apps/alpha/screenshots/a.png', Buffer.concat([PNG, Buffer.from([1])]));
  refused(root, /asset-provenance\.json: apps\/alpha\/screenshots\/a\.png: sha256 is stale/);

  put(root, 'apps/alpha/screenshots/a.png', Buffer.alloc(MARKET_LIMITS.file + 1, 1));
  writeProvenance(root);
  refused(root, /apps\/alpha: screenshots\/a\.png: 5242881 bytes, more than the 5242880 allowed/);

  put(root, 'apps/alpha/screenshots/a.png', PNG);
  rmSync(path.join(root, 'apps/beta/icon.svg'));
  writeProvenance(root);
  refused(root, /apps\/beta: icon\.svg: the listing names it, but the file does not exist/);
});

test('the sequence is plausible Unix seconds and at most 300 seconds ahead of this machine\'s clock', (t) => {
  const root = fixture(t);
  const now = OPTIONS.sequence;
  assert.ok(buildMarket(root, { ...OPTIONS, sequence: now + 300, now }));
  refused2(root, { ...OPTIONS, sequence: now + 301, now }, /--sequence 1795000301 is 301 seconds ahead of this machine's clock \(at most 300\)/);
  // Milliseconds, or a time after 2100, are not seconds of a commit.
  for (const sequence of [now * 1000, 4_102_444_801, 0, -1, 1.5, Number.NaN]) {
    refused2(root, { ...OPTIONS, sequence, now: 5_000_000_000 }, /--sequence must be Unix seconds: a positive whole number up to 4102444800 \(the year 2100\)/);
  }
  assert.ok(buildMarket(root, { ...OPTIONS, sequence: 4_102_444_800, now: 4_102_444_800 }));
  // Without --now, the real clock: a commit time a day ahead is refused through the command line too.
  const ahead = Math.floor(Date.now() / 1000) + 86400;
  const cli = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/market-build.ts', root, '--out', path.join(scratch(t), 'out'),
    '--commit', OPTIONS.commit, '--sequence', String(ahead)], { cwd: controlRoot, encoding: 'utf8' });
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /seconds ahead of this machine's clock/);
});

test('notice files are published as text: .txt or .md kept, no type gets .txt, anything else is refused', (t) => {
  // The names of the real catalog (YE-AppMarket), and what they become.
  const expected: Record<string, string> = {
    LICENSE: 'LICENSE.txt', 'ASSET-NOTICES.md': 'ASSET-NOTICES.md', 'LICENSE.upstream.txt': 'LICENSE.upstream.txt',
    'COPYING.GPLv2': 'COPYING.GPLv2.txt', 'COPYING.GPLv3': 'COPYING.GPLv3.txt', 'LICENSE-dashboard-icons.txt': 'LICENSE-dashboard-icons.txt',
    LICENCE: 'LICENCE.txt', 'NOTICE.TXT': 'NOTICE.TXT', COPYING: 'COPYING.txt', 'NOTICES.md': 'NOTICES.md', 'LICENSE_MIT': 'LICENSE_MIT.txt',
    'COPYING.LGPL-2-1': 'COPYING.LGPL-2-1.txt', 'LICENSE.Apache-2': 'LICENSE.Apache-2.txt',
  };
  for (const [name, output] of Object.entries(expected)) assert.equal(noticeOutputName(name), output, name);
  for (const name of ['README.md', 'licensed.txt', 'NOTICEBOARD.txt', 'icon.svg', 'youeye-app.yaml']) assert.equal(noticeOutputName(name), null, name);
  for (const name of ['LICENSE.html', 'NOTICE.svg', 'LICENSE.htm', 'COPYING.js', 'LICENSE.txt.html', 'LICENSE.md.svg', 'NOTICE.xml',
    'LICENSE.pdf', 'LICENSE.upstream', 'LICENSE..txt', 'LICENSE.a.b.txt', 'LICENSE-<b>.txt', 'LICENSE.GPL v2']) {
    assert.ok(typeof noticeOutputName(name) === 'object' && noticeOutputName(name) !== null, name);
  }

  const root = fixture(t);
  put(root, 'apps/alpha/LICENSE.html', '<script>alert(1)</script>');
  put(root, 'NOTICE.svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  put(root, 'apps/beta/LICENSE', 'x');
  put(root, 'apps/beta/LICENSE.txt', 'y');
  put(root, 'apps/beta/NOTICE.md', Buffer.alloc(MAX_NOTICE_BYTES + 1, 0x61));
  assert.throws(() => buildMarket(root, OPTIONS), (error: unknown) => {
    assert.ok(error instanceof MarketBuildError);
    assert.match(error.message, /apps\/alpha\/LICENSE\.html: a licence or notice file is published as text/);
    assert.match(error.message, /NOTICE\.svg: a licence or notice file is published as text/);
    assert.match(error.message, /apps\/beta\/LICENSE\.txt: published as notices\/beta\/LICENSE\.txt, the same as apps\/beta\/LICENSE/);
    assert.match(error.message, /apps\/beta\/NOTICE\.md: 1048577 bytes, more than the 1048576 allowed for a notice file/);
    return true;
  });
  rmSync(path.join(root, 'apps/alpha/LICENSE.html'));
  rmSync(path.join(root, 'NOTICE.svg'));
  rmSync(path.join(root, 'apps/beta/LICENSE.txt'));
  put(root, 'apps/beta/NOTICE.md', Buffer.alloc(MAX_NOTICE_BYTES, 0x61));
  const market = buildMarket(root, OPTIONS);
  assert.deepEqual([...market.files.keys()].filter((file) => file.startsWith('notices/') && !file.endsWith('index.html')),
    ['notices/LICENSE.txt', 'notices/alpha/ASSET-NOTICES.md', 'notices/alpha/LICENSE.upstream.txt', 'notices/beta/LICENSE.txt', 'notices/beta/NOTICE.md']);
  // Every published notice ends in .txt or .md, so any host serves it as text.
  for (const file of market.files.keys()) if (file.startsWith('notices/') && !file.endsWith('/index.html')) assert.match(file, /\.(txt|md)$/i, file);
  assert.match(market.files.get('apps/beta/index.html')!.toString(), /href="\.\.\/\.\.\/notices\/beta\/LICENSE\.txt"/);
});

test('--require-provenance refuses a catalog without asset-provenance.json', (t) => {
  const root = fixture(t);
  assert.ok(buildMarket(root, { ...OPTIONS, requireProvenance: true }));
  rmSync(path.join(root, 'asset-provenance.json'));
  assert.ok(buildMarket(root, OPTIONS));
  refused2(root, { ...OPTIONS, requireProvenance: true }, /asset-provenance\.json: missing \(--require-provenance/);
  const run = (...extra: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'scripts/market-build.ts', root, '--out', path.join(scratch(t), 'out'),
    '--commit', OPTIONS.commit, '--sequence', String(OPTIONS.sequence), ...extra], { cwd: controlRoot, encoding: 'utf8' });
  const refusedCli = run('--require-provenance');
  assert.equal(refusedCli.status, 1);
  assert.match(refusedCli.stderr, /asset-provenance\.json: missing/);
  assert.equal(run().status, 0);
});

test('provenance is checked only when the repository has asset-provenance.json', (t) => {
  const root = fixture(t);
  // With the file, a picture without a record is refused (above); without it, the market builds.
  rmSync(path.join(root, 'asset-provenance.json'));
  const market = buildMarket(root, OPTIONS);
  assert.deepEqual(verifyFiles((file) => market.files.get(file) ?? null), []);
  assert.equal(market.summary.pictures, 3);
  // A broken file is still refused when it is there.
  put(root, 'asset-provenance.json', '{"apiVersion": "something else", "assets": []}\n');
  refused(root, /asset-provenance\.json: apiVersion must be youeye\.market\/asset-provenance\/v1/);
  put(root, 'asset-provenance.json', 'not json');
  refused(root, /asset-provenance\.json: not JSON/);
});

test('catalog-level problems: a native list, unknown curation and bundle members, missing publisher', (t) => {
  const root = fixture(t);
  put(root, 'catalog.yaml', yaml({ schema: 'youeye.catalog.v1', native: ['alpha'], curation: { spotlight: { apps: ['nowhere'] } } }));
  put(root, 'bundles/pair/bundle.yaml', yaml({ schema: 'youeye.bundle.v1', id: 'pair', name: 'Pair', description: 'Both.', members: ['alpha', 'ghost'] }));
  put(root, 'store.yaml', 'name: Demo Market\n');
  assert.throws(() => buildMarket(root, OPTIONS), (error: unknown) => {
    assert.ok(error instanceof MarketBuildError);
    for (const pattern of [/native: is gone; a native app is an apps\/<id>\/ folder whose manifest has source\.package/,
      /bundles\/pair\/bundle\.yaml: member "ghost" is not in the catalog/, /store\.yaml: publisher must be text/]) assert.match(error.message, pattern);
    return true;
  });
});

test('a native app folder: its package is required and well formed, and it requires YouEye 0.6.20', (t) => {
  const root = fixture(t);
  const market = buildMarket(root, OPTIONS);
  assert.equal(market.summary.native, 1);
  assert.equal(market.summary.apps, 3);
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ requires: undefined }, /apps\/notes: youeye-app\.yaml: source\.package needs YouEye 0\.6\.20, but requires\.youeye is missing/],
    [{ requires: { youeye: '>=0.6.19' } }, /source\.package needs YouEye 0\.6\.20, but requires\.youeye is ">=0\.6\.19"/],
    [{ source: { node: '24' } }, /apps\/notes: .*source\.package: a native app from a market names its package/],
    [{ source: { node: '24', package: { ...NOTES_PACKAGE, sha256: 'D'.repeat(64) } } }, /package sha256 must be 64 lowercase hex/],
    [{ source: { node: '24', package: { ...NOTES_PACKAGE, sha256: 'd'.repeat(40) } } }, /package sha256 must be 64 lowercase hex/],
    [{ source: { node: '24', package: { ...NOTES_PACKAGE, url: 'https://example.org/standalone.tar?raw=1' } } }, /package url must be an exact https/],
    [{ source: { node: '24', package: { ...NOTES_PACKAGE, size: 2 * 1024 * 1024 * 1024 } } }, /package size must be at most 1 GiB/],
  ];
  for (const [changes, pattern] of cases) {
    put(root, 'apps/notes/youeye-app.yaml', yaml(nativeDocument(changes)));
    refused(root, pattern);
  }
  // A higher requirement is fine.
  put(root, 'apps/notes/youeye-app.yaml', yaml(nativeDocument({ requires: { youeye: '>=0.7.0' } })));
  assert.equal(buildMarket(root, OPTIONS).summary.native, 1);
});

test('popularity.json gives the apps it names a score, a trend and their facts; a catalog without it builds as before', (t) => {
  const root = fixture(t);
  put(root, 'apps/delta/youeye-app.yaml', yaml(appDocument({ id: 'delta', name: 'Delta', listing: listing('Delta') })));
  put(root, 'apps/delta/icon.svg', SVG('green'));
  writeProvenance(root);
  const without = buildMarket(root, OPTIONS);
  const entries = (market: BuiltMarket) => json(market, readMarketPointer(market.files.get('market.json')!).index.path).apps as Array<Record<string, unknown>>;
  assert.ok(entries(without).every((entry) => !('popularity' in entry)), 'no file, no field');
  assert.equal(without.summary.scored, 0);

  // Ids the market does not have are ignored: the output is the same bytes as without the file.
  put(root, 'popularity.json', JSON.stringify({ fetched: '2026-12-01T16:14:31Z', apps: { elsewhere: { stars: 5, pulls: 9, pulls_source: 'dockerhub' } } }));
  assert.deepEqual([...buildMarket(root, OPTIONS).files.entries()], [...without.files.entries()]);

  put(root, 'popularity.json', `${JSON.stringify({ fetched: '2026-12-01T16:14:31Z', apps: {
    // Only stars; only pulls; an archived repository; Notes (native) has no record at all.
    alpha: { repo: 'https://github.com/example/alpha', stars: 900, stars_90d_ago: null, pulls: null, pulls_source: null, last_release: '2026-11-20', archived: false },
    beta: { repo: null, stars: null, stars_90d_ago: null, pulls: 4_000_000, pulls_source: 'dockerhub', last_release: null, archived: false },
    delta: { repo: 'https://codeberg.org/example/delta', stars: 30, stars_90d_ago: 20, pulls: 70, pulls_source: 'dockerhub', last_release: '2024-01-02', archived: true },
    elsewhere: { stars: 1_000_000 },
  } }, null, 2)}\n`);
  const market = buildMarket(root, OPTIONS);
  assert.deepEqual(verifyFiles((file) => market.files.get(file) ?? null), []);
  const byId = Object.fromEntries(entries(market).map((entry) => [entry.id, entry]));
  // stars: delta 30 → 1/4, alpha 900 → 3/4; growth: delta alone → 1/2; pulls: delta 70 → 1/4, beta 4M → 3/4.
  // delta: (0.5 × 1/4 + 0.35 × 1/2 + 0.15 × 1/4) × 0.6 (archived) = 0.2025.
  // Only delta has star growth, so only delta has a trend.
  assert.deepEqual(byId.alpha.popularity, { score: 0.625, stars: 900, forge: 'github', last_release: '2026-11-20' });
  assert.deepEqual(byId.beta.popularity, { score: 0.538, pulls: 4_000_000, pulls_source: 'dockerhub' });
  assert.deepEqual(byId.delta.popularity, {
    score: 0.202, trend: 0.5, stars: 30, forge: 'codeberg', stars_90d: 10, pulls: 70, pulls_source: 'dockerhub', last_release: '2024-01-02', archived: true,
  });
  assert.equal(byId.notes.popularity, undefined, 'an app the file does not name has none');
  assert.deepEqual(Object.keys(byId.alpha).slice(-2), ['popularity', 'bundle']);
  assert.equal(market.summary.scored, 3);
  // The box reads the same values.
  const index = readMarketIndex(market.files.get(readMarketPointer(market.files.get('market.json')!).index.path)!);
  assert.deepEqual(index.apps.find((app) => app.id === 'delta')?.popularity, byId.delta.popularity);
  // Only the index and market.json changed (the bundles and the website do not carry popularity).
  const changed = [...market.files.keys()].filter((file) => !without.files.get(file)?.equals(market.files.get(file)!));
  assert.deepEqual(changed.map((file) => file.replace(/[0-9a-f]{64}/, '<sha>')), ['h/index/<sha>.json', 'market.json']);

  // A malformed file is refused with the reason; nothing is built.
  put(root, 'popularity.json', JSON.stringify({ fetched: '2026-12-01T16:14:31Z', apps: { alpha: { pulls: 12 } } }));
  refused(root, /popularity\.json: apps\.alpha\.pulls_source: pulls need pulls_source/);
  put(root, 'popularity.json', '{"fetched": "2026-12-01"');
  refused(root, /popularity\.json: not JSON/);
});

test('an icon for dark mode beside the app\'s files goes into its index entry, and nothing of the app changes', (t) => {
  const root = fixture(t);
  const before = buildMarket(root, OPTIONS);
  const indexOf = (market: BuiltMarket) => readMarketIndex(market.files.get(readMarketPointer(market.files.get('market.json')!).index.path)!);
  assert.ok(indexOf(before).apps.every((app) => app.icon_dark === undefined));
  assert.equal(hasDarkIcons(indexOf(before)), false);
  assert.equal(darkIconOf(indexOf(before).apps[0], false), 'tile', 'a market without any: a light tile, so no logo vanishes');

  put(root, 'apps/alpha/icon-dark.png', PNG);
  writeProvenance(root);
  const market = buildMarket(root, OPTIONS);
  assert.deepEqual(verifyFiles((file) => market.files.get(file) ?? null), []);
  const index = indexOf(market);
  const alpha = index.apps.find((app) => app.id === 'alpha')!;
  const beta = index.apps.find((app) => app.id === 'beta')!;
  assert.match(alpha.icon_dark!, /^h\/files\/[a-f0-9]{64}\.png$/);
  assert.equal(fileHashOf(alpha.icon_dark!)!.sha256, sha256Hex(PNG));
  assert.ok(market.files.has(alpha.icon_dark!));
  assert.equal('icon_dark' in beta, false);
  assert.equal(hasDarkIcons(index), true);
  assert.equal(darkIconOf(alpha, true), alpha.icon_dark);
  assert.equal(darkIconOf(beta, true), undefined, 'the market has them, this app needs none');
  // The app's own file and its digest are the same, so no box sees an update.
  assert.deepEqual(alpha.bundle, indexOf(before).apps.find((app) => app.id === 'alpha')!.bundle);
  assert.deepEqual(json(market, alpha.bundle!.path).files, json(before, alpha.bundle!.path).files);
  // A box that cannot use the value keeps the app; a box before the field drops it unread (z.object).
  const raw = json(market, readMarketPointer(market.files.get('market.json')!).index.path);
  raw.apps.find((app: { id: string }) => app.id === 'alpha').icon_dark = 'https://example.org/icon.png';
  const odd = readMarketIndex(JSON.stringify(raw)).apps.find((app) => app.id === 'alpha')!;
  assert.equal(odd.icon_dark, undefined);
  assert.equal(odd.icon, alpha.icon);

  // Checked like any picture, plus: one of three types, only one, small enough for a box to keep, beside the app's own icon.
  writeProvenance(root, ['apps/alpha/icon-dark.png']);
  refused(root, /apps\/alpha\/icon-dark\.png: picture has no record in asset-provenance\.json/);
  put(root, 'apps/alpha/icon-dark.svg', SVG('white'));
  writeProvenance(root);
  refused(root, /apps\/alpha: icon-dark\.png, icon-dark\.svg: an app has one icon for dark mode/);
  rmSync(path.join(root, 'apps/alpha/icon-dark.svg'));
  put(root, 'apps/alpha/icon-dark.png', Buffer.alloc(512 * 1024 + 1, 1));
  writeProvenance(root);
  refused(root, /apps\/alpha: icon-dark\.png: 524289 bytes, more than the 524288 allowed/);
  put(root, 'apps/alpha/icon-dark.png', '');
  writeProvenance(root);
  refused(root, /apps\/alpha: icon-dark\.png: the file is empty/);
  rmSync(path.join(root, 'apps/alpha/icon-dark.png'));
  put(root, 'apps/alpha/icon-dark.jpg', PNG);
  writeProvenance(root);
  refused(root, /apps\/alpha: icon-dark\.jpg: the icon for dark mode is icon-dark\.svg, icon-dark\.png, icon-dark\.webp/);
  rmSync(path.join(root, 'apps/alpha/icon-dark.jpg'));
  rmSync(path.join(root, 'apps/beta/icon.svg'));
  put(root, 'apps/beta/icon-dark.svg', SVG('white'));
  put(root, 'apps/beta/youeye-app.yaml', yaml(appDocument({ id: 'beta', name: 'Beta', listing: listing('Beta', { icon_file: undefined }) })));
  writeProvenance(root);
  refused(root, /apps\/beta: icon-dark\.svg: an icon for dark mode needs the app's own icon \(listing\.icon_file\)/);
});

function resolveMarketRoot(): string | null {
  const candidates = [process.env.MARKET_ROOT, path.join(controlRoot, '..', '..', 'YE-AppMarket')].filter((p): p is string => Boolean(p));
  return candidates.find((p) => existsSync(path.join(p, 'catalog.yaml'))) ?? null;
}

test('every app of the real catalog builds and reads back', (t) => {
  const marketRoot = resolveMarketRoot();
  if (!marketRoot) { t.skip('YE-AppMarket repo not checked out beside YouEye (set MARKET_ROOT)'); return; }
  const market = buildMarket(marketRoot, OPTIONS);
  assert.deepEqual(verifyFiles((file) => market.files.get(file) ?? null), []);
  const index = readMarketIndex(market.files.get(readMarketPointer(market.files.get('market.json')!).index.path)!);
  const folders = readdirSync(path.join(marketRoot, 'apps')).filter((name) => statSync(path.join(marketRoot, 'apps', name)).isDirectory()).sort();
  assert.deepEqual(index.apps.map((app) => app.id), folders);
  for (const app of index.apps) {
    const bundle = readMarketAppBundle(market.files.get(app.bundle!.path)!);
    assert.equal(bundle.manifest, readFileSync(path.join(marketRoot, 'apps', app.id, 'youeye-app.yaml'), 'utf8'), app.id);
  }
  assert.ok(market.summary.bytes.index < MARKET_LIMITS.index);
});

test('an image app with platform: native is a native entry of the index (YouEye 0.8.0)', (t) => {
  const root = fixture(t);
  put(root, 'apps/notes/youeye-app.yaml', yaml(nativeDocument({
    source: undefined, image: `ghcr.io/youeye-platform/notes${PIN}`, platform: 'native', requires: { youeye: '>=0.8.0' },
    image_file: { url: 'https://github.com/YouEye-Platform/Notes/releases/download/v0.8.0/image.tar', sha256: 'e'.repeat(64), size: 52428800 },
  })));
  writeProvenance(root);
  const market = buildMarket(root, OPTIONS);
  const pointer = readMarketPointer(market.files.get('market.json')!);
  const index = readMarketIndex(market.files.get(pointer.index.path)!);
  assert.deepEqual(index.apps.map((app) => [app.id, app.kind]), [['alpha', 'container'], ['beta', 'container'], ['notes', 'native']]);
  // Without its requirement the generator refuses it: an older box would read fields it does not know.
  put(root, 'apps/notes/youeye-app.yaml', yaml(nativeDocument({
    source: undefined, image: `ghcr.io/youeye-platform/notes${PIN}`, platform: 'native', requires: { youeye: '>=0.6.20' },
  })));
  writeProvenance(root);
  refused(root, /platform.*needs YouEye 0\.8\.0/);
});

// ─── Household folders: the dictionary in catalog.yaml and the apps' folders ───

const NAMES = (en: string) => ({ en, ru: `${en} ru`, es: `${en} es`, de: `${en} de`, fr: `${en} fr` });
const DICTIONARY = {
  spaces: { media: { names: NAMES('Media'), whole: ['alpha'] }, personal: { names: NAMES('Personal'), private: true } },
  folders: {
    movies: { names: NAMES('Movies'), icon: 'film', space: 'media', at: 'media/movies' },
    music: { names: NAMES('Music'), icon: 'music', space: 'media', at: 'media/music' },
    downloads: { names: NAMES('Downloads'), icon: 'download', space: 'media', people: 'read', working: true,
      parts: { torrents: { names: NAMES('Torrents'), at: 'torrents' }, usenet: { names: NAMES('Usenet'), at: 'usenet' } } },
    photos: { names: NAMES('Photos'), icon: 'image', space: 'personal', at: 'photos' },
  },
};

function folderCatalog(root: string, changes: Record<string, unknown> = {}): void {
  put(root, 'catalog.yaml', yaml({
    schema: 'youeye.catalog.v1',
    categories: [{ id: 'utilities', label: 'Utilities', icon: 'wrench', order: 1, tile: { bg: '#fff', fg: '#000' } }],
    ...structuredClone(DICTIONARY), ...changes,
  }));
}

function folderApp(root: string, id: 'alpha' | 'beta', changes: Record<string, unknown>): void {
  put(root, `apps/${id}/youeye-app.yaml`, yaml(appDocument({ id, name: id === 'alpha' ? 'Alpha' : 'Beta', listing: listing(id === 'alpha' ? 'Alpha' : 'Beta'),
    requires: { youeye: '>=0.11.0' }, ...changes })));
}

test('household folders: catalog.yaml\'s spaces and folders go into the index, and the box reads them back', (t) => {
  const root = fixture(t);
  put(root, 'catalog.yaml', yaml({ schema: 'youeye.catalog.v1', categories: [{ id: 'utilities', label: 'Utilities', icon: 'wrench', order: 1, tile: { bg: '#fff', fg: '#000' } }] }));
  folderCatalog(root);
  folderApp(root, 'alpha', { shared: { media: '/data' }, folders: { movies: {}, downloads: {} } });
  folderApp(root, 'beta', { folders: { movies: '/media/movies', music: { path: '/media/music', write: true } } });
  const market = buildMarket(root, OPTIONS);
  const pointer = json(market, 'market.json');
  const raw = json(market, pointer.index.path);
  assert.deepEqual(Object.keys(raw.spaces), ['media', 'personal']);
  assert.deepEqual(raw.spaces.media, { names: NAMES('Media'), whole: ['alpha'] });
  assert.deepEqual(raw.folders.downloads.parts.torrents, { names: NAMES('Torrents'), at: 'torrents' });
  const index = readMarketIndex(market.files.get(pointer.index.path)!);
  assert.deepEqual(index.warnings, []);
  assert.deepEqual(index.dictionary.spaces.personal, { names: NAMES('Personal'), private: true });
  assert.equal(index.dictionary.folders.movies.at, 'media/movies');
  assert.equal(index.dictionary.folders.downloads.working, true);
  assert.deepEqual(verifyFiles((file) => market.files.get(file) ?? null), []);

  // A catalog without the sections builds an index without them.
  put(root, 'catalog.yaml', yaml({ schema: 'youeye.catalog.v1', categories: [{ id: 'utilities', label: 'Utilities', icon: 'wrench', order: 1, tile: { bg: '#fff', fg: '#000' } }] }));
  folderApp(root, 'alpha', {});
  folderApp(root, 'beta', {});
  const plain = buildMarket(root, OPTIONS);
  const plainIndex = json(plain, json(plain, 'market.json').index.path);
  assert.equal('spaces' in plainIndex, false);
  assert.equal('folders' in plainIndex, false);
});

test('household folders: each rule of the dictionary and of the apps\' folders is refused with its reason', (t) => {
  const root = fixture(t);
  const dictionaryCases: Array<[Record<string, unknown>, RegExp]> = [
    [{ spaces: { ...DICTIONARY.spaces, media: { names: { ...NAMES('Media'), fr: 'Mé/dia' } } } }, /spaces\.media\.names\.fr: a name has none of/],
    [{ spaces: { ...DICTIONARY.spaces, media: { names: { ...NAMES('Media'), de: ' Medien' } } } }, /a name does not start or end with a dot or a space/],
    [{ spaces: { ...DICTIONARY.spaces, media: { names: { ...NAMES('Media'), ru: 'x'.repeat(41) } } } }, /a name is 1 to 40 characters/],
    [{ spaces: { ...DICTIONARY.spaces, media: { names: { en: 'Media', ru: 'Медиа', es: 'Medios', de: 'Medien' } } } }, /spaces\.media\.names\.fr/],
    [{ spaces: { ...DICTIONARY.spaces, personal: { names: NAMES('Personal'), private: true, whole: ['alpha'] } } }, /a private space is never mounted whole: no whole list/],
    [{ spaces: { ...DICTIONARY.spaces, media: { names: NAMES('Media'), whole: ['ghost'] } } }, /spaces\.media\.whole names "ghost", which is not in the catalog/],
    [{ folders: { ...DICTIONARY.folders, movies: { ...DICTIONARY.folders.movies, at: '/media/movies' } } }, /a place is relative to its space/],
    [{ folders: { ...DICTIONARY.folders, movies: { ...DICTIONARY.folders.movies, at: 'media/../movies' } } }, /a place has no \. or \.\. parts/],
    [{ folders: { ...DICTIONARY.folders, movies: { ...DICTIONARY.folders.movies, at: 'media/.hidden' } } }, /a place has no dot-named parts/],
    [{ folders: { ...DICTIONARY.folders, movies: { ...DICTIONARY.folders.movies, at: '' } } }, /a place is not empty/],
    [{ folders: { ...DICTIONARY.folders, films: { ...DICTIONARY.folders.movies, at: 'media/movies/films' } } }, /movies \(media\/movies\) and films \(media\/movies\/films\) of space media/],
    [{ folders: { ...DICTIONARY.folders, more: { ...DICTIONARY.folders.movies, at: 'torrents' } } }, /downloads\.torrents \(torrents\) and more \(torrents\)/],
    [{ folders: { ...DICTIONARY.folders, movies: { ...DICTIONARY.folders.movies, space: 'books' } } }, /folders\.movies\.space.*space "books" is not in spaces/],
    [{ folders: { ...DICTIONARY.folders, movies: { ...DICTIONARY.folders.movies, icon: 'not-an-icon-at-all' } } }, /folders\.movies\.icon "not-an-icon-at-all" is not a Lucide icon/],
    [{ folders: { ...DICTIONARY.folders, movies: { names: NAMES('Movies'), icon: 'film', space: 'media' } } }, /a folder has exactly one of at \(its place\) or parts/],
    [{ folders: { ...DICTIONARY.folders, Movies: DICTIONARY.folders.movies } }, /folders/],
    [{ folders: { ...DICTIONARY.folders, movies: { ...DICTIONARY.folders.movies, people: 'write' } } }, /folders\.movies\.people/],
  ];
  for (const [changes, pattern] of dictionaryCases) {
    folderCatalog(root, changes);
    refused(root, pattern);
  }

  folderCatalog(root);
  const appCases: Array<['alpha' | 'beta', Record<string, unknown>, RegExp]> = [
    ['beta', { folders: { films: '/films' } }, /apps\/beta: folders: Uses a folder the Market doesn't know yet: films/],
    ['beta', { shared: { media: '/data' } }, /apps\/beta: folders: Only apps the Market lets change all of Media may use it whole/],
    ['beta', { shared: { personal: '/personal' } }, /apps\/beta: folders: No app may change all of Personal/],
    ['alpha', { shared: { media: '/data' }, folders: { movies: '/data/media/movies' } }, /apps\/alpha: .*mounted|inside/],
    ['alpha', { shared: { media: '/data' }, folders: { movies: '/movies' } }, /movies: Media is mounted whole at \/data, so the folder is already there; give it no path/],
    ['beta', { folders: { movies: {} } }, /movies: give the folder its path \(the container doesn't mount all of Media\)/],
    ['beta', { folders: { movies: { write: true } } }, /write is for a folder mounted alone/],
    ['beta', { folders: { movies: '/media', music: '/media/music' } }, /folders\.music: \/media\/music is inside or above \/media, another mount of the container/],
    ['beta', { data: ['/media'], folders: { movies: '/media/movies' } }, /folders\.movies: \/media\/movies is inside or above \/media, another mount/],
    ['beta', { folders: { movies: 'media/movies' } }, /folders\.movies/],
    ['beta', { requires: { youeye: '>=0.10.0' }, folders: { movies: '/movies' } }, /folders needs YouEye 0\.11\.0/],
  ];
  for (const [id, changes, pattern] of appCases) {
    folderApp(root, 'alpha', {});
    folderApp(root, 'beta', {});
    folderApp(root, id, changes);
    refused(root, pattern);
  }
  // A shared group no dictionary names is a plain shared folder, as before; two folders of one space side by side.
  folderApp(root, 'alpha', {});
  folderApp(root, 'beta', { shared: { books: '/books' }, folders: { movies: '/media/movies', music: '/media/music' } });
  assert.equal(buildMarket(root, OPTIONS).summary.apps, 3);
});

test('household folders: an index with spaces and folders still reads where a box knows neither key', async () => {
  // Today's reader without the two keys is the reader of a box before them: z.object drops unknown keys.
  const { MarketIndexSchema } = await import('../src/lib/market/market-format');
  const old = MarketIndexSchema.omit({ spaces: true, folders: true });
  const { MARKET_INDEX_SCHEMA } = await import('../src/lib/market/market-format');
  const index = { schema: MARKET_INDEX_SCHEMA, apps: [], spaces: { media: { names: NAMES('Media') } }, folders: { movies: DICTIONARY.folders.movies } };
  const parsed = old.safeParse(index);
  assert.ok(parsed.success);
  assert.equal('spaces' in parsed.data, false);
  // The box's reader skips a broken entry with a warning and keeps the others.
  const read = readMarketIndex(JSON.stringify({ ...index, schema: MARKET_INDEX_SCHEMA,
    spaces: { media: { names: NAMES('Media'), future: 1 }, bad: { names: { en: 'Bad' } } },
    folders: { movies: DICTIONARY.folders.movies, films: { ...DICTIONARY.folders.movies, at: 'media/movies/films' }, orphan: { ...DICTIONARY.folders.music, space: 'nowhere' } } }));
  assert.deepEqual(Object.keys(read.dictionary.spaces), ['media']);
  assert.deepEqual(Object.keys(read.dictionary.folders), ['movies']);
  assert.equal(read.warnings.length, 3);
  assert.match(read.warnings.join('\n'), /space bad: names/);
  assert.match(read.warnings.join('\n'), /folder films: its place is the same as or inside another folder's/);
  assert.match(read.warnings.join('\n'), /folder orphan: space nowhere is not in the dictionary/);
});

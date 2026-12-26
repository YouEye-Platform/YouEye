import assert from 'node:assert/strict';
import test from 'node:test';
import { loadFrozenApp } from '../src/lib/market/app-format/compile';
import { AppFormatError, parseApp, parseAppSource } from '../src/lib/market/app-format/parse';
import { FIRST_FORMAT_VERSION, requiresProblems } from '../src/lib/market/app-format/since';
import { checkVariable } from '../src/lib/market/app-format/variables';
import { appFixture, appYAML, PIN } from './fixtures/app-format';

const link = { types: ['txt'], url: '/?file=${open.read}&title=${open.name}&type=${open.type}' };
const save = { match: { event: 'save' }, field: 'xml' };
const message = {
  ready: { event: 'init' },
  load: { action: 'load', xml: '${open.text}', title: '${open.name}', autosave: 1, readOnly: '${open.readonly}' },
  save: [save, { match: { event: 'autosave' }, field: 'xml' }],
  saved: { action: 'status', modified: false },
  close: { event: 'exit' },
};
const diagram = { types: ['drawio', 'dio'], url: '/?embed=1&proto=json&spin=1&saveAndExit=0&noExitBtn=1', by: 'message', write: true, message };
const files = (...handlers: unknown[]) => ({ opens: { files: handlers } });

test('compile WOPI and file handlers without expanding anything during installation', () => {
  const wopi = { discovery: '/hosting/discovery' };
  assert.deepEqual(appFixture({ opens: { wopi } }).opens, { wopi });
  const editor = { ...link, name: 'Editor', types: ['md'], write: true, url: '/edit?r=${open.read}&s=${open.save}' };
  const app = appFixture(files(link, editor, diagram));
  assert.deepEqual(app.opens?.files, [
    { ...link, by: 'link', write: false }, { ...editor, by: 'link' },
    { ...diagram, message: { ...message, encoding: 'json-text' } },
  ]);
  assert.deepEqual(loadFrozenApp(app.frozen!).opens, app.opens);
  const object = { ready: { init: true }, load: { values: ['${open.type}', '${open.dataurl}'] }, encoding: 'object' };
  assert.deepEqual(appFixture(files({ ...diagram, write: false, message: object })).opens?.files?.[0].message, object);
});

test('reject invalid endpoints, variables and declarations', () => {
  for (const opens of [{}, { files: [] }, { files: Array(9).fill(link) },
    ...['//elsewhere', '/path?x=2', '/path#x', '/a%2', '/100%/x', '/${app.id}', 'https://example.test/path'].map(discovery => ({ wopi: { discovery } }))]) {
    assert.throws(() => parseApp(appYAML({ opens })), AppFormatError);
  }
  for (const url of ['//example.test', '/\\example.test', '/?s=${open.save}', '/?x=${app.id}', '/?x=${open.other}',
    '/?x=${open.text}', '/?x=${open.read', '/a#b', 'javascript:alert(1)']) {
    assert.throws(() => parseApp(appYAML(files({ ...link, url }))), AppFormatError, url);
  }
  for (const types of [[], ['.txt'], ['TXT'], ['a'.repeat(33)], Array.from({ length: 33 }, (_, i) => 't' + i)]) {
    assert.throws(() => parseApp(appYAML(files({ ...link, types }))), AppFormatError);
  }
  // As long as Drive takes them.
  assert.deepEqual(parseApp(appYAML(files({ ...link, types: ['a'.repeat(32)] }))).opens?.files?.[0].types, ['a'.repeat(32)]);
  assert.throws(() => parseApp(appYAML({ ...files(link), env: { URL: '${open.read}' } })), /open.read/);
});

test('message handlers take only bounded plain messages and whole load variables', () => {
  for (const handler of [
    { ...link, message }, { ...diagram, message: undefined }, { ...diagram, url: link.url },
    { ...diagram, url: '/?s=${open.save}' },
    ...[{ ready: {} }, { save: Array(5).fill(save) }, { saved: { title: 'a'.repeat(5000) } },
      { load: { title: 'file ${open.name}' } }, { load: { body: '${open.read}' } }, { close: { type: '${open.type}' } },
      { encoding: 'script' }, { load: { data: 'é'.repeat(2100) } }].map(change => ({ ...diagram, message: { ...message, ...change } })),
  ]) assert.throws(() => parseApp(appYAML(files(handler))), AppFormatError);
});

test('an editor may say when it has changes it has not handed over, and that it has none any more', () => {
  const said = { ...message, changed: { event: 'dirty', by: { hand: true } }, clean: { event: 'pristine' } };
  assert.deepEqual(appFixture(files({ ...diagram, message: said })).opens?.files?.[0].message, { ...said, encoding: 'json-text' });
  for (const field of ['changed', 'clean']) {
    for (const bad of [{}, 'dirty', { event: '${open.name}' }, { event: 'a'.repeat(5000) }]) {
      assert.throws(() => parseApp(appYAML(files({ ...diagram, message: { ...message, [field]: bad } }))), AppFormatError);
    }
    const app = (youeye: string) => parseAppSource({ manifest: appYAML({ ...files({ ...diagram, message: { ...message, [field]: { event: 'x' } } }), requires: { youeye } }), setups: {} });
    assert.ok(requiresProblems(app('>=0.12.0'), FIRST_FORMAT_VERSION).some(problem => problem.includes(`message.${field}`) && problem.includes('0.13.0')));
    assert.deepEqual(requiresProblems(app('>=0.13.0'), FIRST_FORMAT_VERSION), []);
  }
});

test('old frozen copies still load with a host port the box has kept since, on main and sidecars', () => {
  for (const host of [3004, 3702, 5357]) {
    const ports = [{ name: 'service', protocol: 'tcp', container: 9000, host }];
    for (const entry of [{ ports }, { sidecars: [{ name: 'worker', image: `worker${PIN}`, ports }] }]) {
      const manifest = appYAML(entry);
      const old = loadFrozenApp({ manifest, setups: {}, version: '1.0.0' });
      assert.equal(Object.hasOwn(old, 'opens'), false);
      assert.equal(old.containers.flatMap(c => c.ports ?? [])[0].host, host);
      assert.throws(() => parseApp(manifest), new RegExp(`port ${host} is kept`));
    }
  }
});

test('an office app can name the address it reaches Drive at, and no other app or setup file can', () => {
  const env = { ALLOWED: 'allow ${opens.wopi_host}' };
  const opens = { wopi: { discovery: '/hosting/discovery' } };
  assert.equal(appFixture({ opens, env }).env_mapping.ALLOWED, env.ALLOWED);
  for (const other of [{}, files(link)]) assert.throws(() => parseApp(appYAML({ ...other, env })), /opens\.wopi_host.*needs `opens\.wopi`/);
  const sso = { callback: '/back/${opens.wopi_host}' };
  assert.throws(() => parseApp(appYAML({ opens, sso })), /opens\.wopi_host.* works only in env, command and files/);
  const scope = { sidecars: new Map(), database: false, sso: false, smtp: false, ai: false, exec: false, opensWopi: true };
  assert.equal(checkVariable('opens.wopi_host', scope), null);
  assert.match(checkVariable('opens.wopi_host', { ...scope, setupFor: 'install' }) ?? '', /not available in setup files/);
  const app = parseAppSource({ manifest: appYAML({ opens, env, requires: { youeye: '>=0.10.0' } }), setups: {} });
  assert.ok(requiresProblems(app, FIRST_FORMAT_VERSION).some(problem => /\$\{opens\.wopi_host\} needs YouEye 0\.11\.0/.test(problem)));
});

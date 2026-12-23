import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  API_OPERATIONS, CONTROL_SERVICE_TOKEN_PATH, IDENTITY_API_ADDRESS_PATH, IDENTITY_API_TOKEN_PATH,
  IDENTITY_CONTROL_ADDRESS_PATH, IDENTITY_SERVICE_TOKEN_PATH,
  IdentityOperationMissingError, argumentsFromWire, identityOperation, identityUnansweredSince, internalCallAllowed,
  isIdentityUnavailable, serveIdentityOperation, setIdentityTransport, wireArguments,
} from '../src/lib/identity/internal-api';
import { PlatformDatabaseUnavailableError } from '../src/lib/postgres/platform-transport';

// YouEye ID's internal API: who may call it, how answers and refusals travel, and that every operation is served.

const TOKEN = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);
const CONTROL = '10.10.10.2';
const standalone = { IDENTITY_SERVICE: 'true', IDENTITY_STANDALONE: 'true', YOUEYE_PEER_HEADER: '1', NODE_ENV: 'production' } as NodeJS.ProcessEnv;
const beside = { IDENTITY_SERVICE: 'true', YOUEYE_PEER_HEADER: '1', NODE_ENV: 'production' } as NodeJS.ProcessEnv;
const controlPanel = { YOUEYE_PEER_HEADER: '1', NODE_ENV: 'production' } as NodeJS.ProcessEnv;
const files: Record<string, string> = {
  [IDENTITY_SERVICE_TOKEN_PATH]: TOKEN, [CONTROL_SERVICE_TOKEN_PATH]: TOKEN, [IDENTITY_CONTROL_ADDRESS_PATH]: CONTROL,
};
const read = async (file: string) => { if (!(file in files)) throw new Error('missing'); return files[file]; };
const headers = (values: Record<string, string>) => new Headers(values);

test('a call needs the token, and comes from youeye-control', async () => {
  assert.equal(await internalCallAllowed(headers({ 'x-youeye-peer': CONTROL }), standalone, read), 'unauthorized');
  assert.equal(await internalCallAllowed(headers({ authorization: `Bearer ${OTHER}`, 'x-youeye-peer': CONTROL }), standalone, read), 'unauthorized');
  assert.equal(await internalCallAllowed(headers({ authorization: `Basic ${TOKEN}`, 'x-youeye-peer': CONTROL }), standalone, read), 'unauthorized');
  assert.equal(await internalCallAllowed(headers({ authorization: `Bearer ${TOKEN}`, 'x-youeye-peer': '10.10.10.50' }), standalone, read), 'forbidden');
  assert.equal(await internalCallAllowed(headers({ authorization: `Bearer ${TOKEN}` }), standalone, read), 'forbidden');
  assert.equal(await internalCallAllowed(headers({ authorization: `Bearer ${TOKEN}`, 'x-youeye-peer': CONTROL }), standalone, read), 'ok');
  // YouEye ID runs only in youeye-id: IDENTITY_SERVICE without IDENTITY_STANDALONE serves nothing, loopback included.
  assert.equal(await internalCallAllowed(headers({ authorization: `Bearer ${TOKEN}`, 'x-youeye-peer': '127.0.0.1' }), beside, read), 'forbidden');
  assert.equal(await internalCallAllowed(headers({ authorization: `Bearer ${TOKEN}`, 'x-youeye-peer': CONTROL }), beside, read), 'forbidden');
  // The Control Panel serves none of it, token or not.
  assert.equal(await internalCallAllowed(headers({ authorization: `Bearer ${TOKEN}`, 'x-youeye-peer': '127.0.0.1' }), controlPanel, read), 'forbidden');
  // No token file yet (Spine has not placed it): nobody gets in, an empty bearer included.
  const none = async () => { throw new Error('missing'); };
  assert.equal(await internalCallAllowed(headers({ authorization: 'Bearer ', 'x-youeye-peer': CONTROL }), standalone, none), 'unauthorized');
  // In production without the proxy's peer header nothing is trusted.
  assert.equal(await internalCallAllowed(headers({ authorization: `Bearer ${TOKEN}`, 'x-youeye-peer': CONTROL }),
    { ...standalone, YOUEYE_PEER_HEADER: '' }, read), 'forbidden');
});

test("youeye-api's own token works only from youeye-api's address, and only for the agents' operations", async () => {
  const API_TOKEN = 'c'.repeat(64);
  const API = '10.10.10.19';
  const withApi: Record<string, string> = { ...files, [IDENTITY_API_TOKEN_PATH]: API_TOKEN, [IDENTITY_API_ADDRESS_PATH]: API };
  const readApi = async (file: string) => { if (!(file in withApi)) throw new Error('missing'); return withApi[file]; };
  assert.equal(await internalCallAllowed(headers({ authorization: `Bearer ${API_TOKEN}`, 'x-youeye-peer': API }), standalone, readApi), 'api');
  // Its token from youeye-control's address, or the Control Panel's token from youeye-api's, is refused.
  assert.equal(await internalCallAllowed(headers({ authorization: `Bearer ${API_TOKEN}`, 'x-youeye-peer': CONTROL }), standalone, readApi), 'forbidden');
  assert.equal(await internalCallAllowed(headers({ authorization: `Bearer ${TOKEN}`, 'x-youeye-peer': API }), standalone, readApi), 'forbidden');
  assert.equal(await internalCallAllowed(headers({ authorization: `Bearer ${TOKEN}`, 'x-youeye-peer': CONTROL }), standalone, readApi), 'ok');
  // No api token file (a box whose youeye-api is not made yet): its token is just unknown.
  assert.equal(await internalCallAllowed(headers({ authorization: `Bearer ${API_TOKEN}`, 'x-youeye-peer': API }), standalone, read), 'unauthorized');
  assert.deepEqual([...API_OPERATIONS].sort(), ['agents.apps', 'agents.check', 'agents.record', 'agents.site', 'agents.timeline', 'agents.timelineForget']);
  const route = readFileSync(path.join(import.meta.dirname, '../src', 'app/internal/v1/[operation]/route.ts'), 'utf8');
  assert.match(route, /allowed === 'api' && !API_OPERATIONS\.has\(operation\)\) return NextResponse\.json\([^)]*status: 403/);
});

test('answers carry the result; a refusal keeps its name, code and details; an unknown name is 404', async () => {
  identityOperation('test.echo', async (a: number, b: string) => ({ a, b }));
  identityOperation('test.refuse', async () => {
    throw Object.assign(new Error('Username taken'), { name: 'IdentityConflictError', code: 'username_taken', details: { field: 'username' } });
  });
  assert.deepEqual(await serveIdentityOperation('test.echo', JSON.stringify({ args: [1, 'x'] })), { status: 200, body: { result: { a: 1, b: 'x' } } });
  const refused = await serveIdentityOperation('test.refuse', '{"args":[]}');
  assert.equal(refused.status, 422);
  assert.deepEqual(refused.body, { error: { name: 'IdentityConflictError', message: 'Username taken', code: 'username_taken', details: { field: 'username' } } });
  assert.equal((await serveIdentityOperation('test.nothing', '{"args":[]}')).status, 404);
  assert.equal((await serveIdentityOperation('test.echo', '{"args":{}}')).status, 400);
  assert.equal((await serveIdentityOperation('test.echo', 'not json')).status, 400);
});

test('YouEye ID\'s own database failing is 503, which the Control Panel takes as YouEye ID not answering', async () => {
  identityOperation('test.databaseDown', async () => {
    throw new Error('Looking up the user failed', { cause: new PlatformDatabaseUnavailableError('Platform database command failed') });
  });
  identityOperation('test.databaseRefused', async () => { throw new Error('Platform database command failed (23505)'); });
  const down = await serveIdentityOperation('test.databaseDown', '{"args":[]}');
  assert.equal(down.status, 503);
  assert.doesNotMatch(JSON.stringify(down.body), /Looking up|Platform database/, 'no detail from the database leaves YouEye ID');
  // A command the database ran and refused stays the operation's refusal.
  assert.equal((await serveIdentityOperation('test.databaseRefused', '{"args":[]}')).status, 422);
  // The Control Panel's side of that 503: unavailable, so a box-password session stands (lib/auth/session.ts).
  const saved = { ...process.env };
  delete process.env.IDENTITY_SERVICE;
  delete process.env.IDENTITY_STANDALONE;
  const call = identityOperation('test.databaseDownCall', async () => 0);
  setIdentityTransport({
    token: TOKEN,
    origin: async () => 'http://youeye-id.test:3001',
    fetch: (async () => Response.json(down.body, { status: down.status })) as unknown as typeof fetch,
  });
  try {
    await assert.rejects(call(), isIdentityUnavailable);
  } finally {
    process.env = saved;
    setIdentityTransport({ token: null });
  }
  // The session check keeps a box-password session on exactly that.
  const session = readFileSync(path.join(import.meta.dirname, '../src/lib/auth/session.ts'), 'utf8');
  assert.match(session, /session\.authMethod === 'pam' && isIdentityUnavailable\(error\)/);
});

test('an argument given as undefined arrives as undefined, so the parameter\'s default applies (not null)', async () => {
  // The back-channel logout's retry signs with `issuedAt = now` when the queued row has none: null signed `iat: null`,
  // and the app refused the token.
  identityOperation('test.stamp', async (who: string, at: number | null = 42, tail?: string) => ({ who, at, tail: tail ?? 'none' }));
  const wire = wireArguments(['tester', undefined, undefined]);
  assert.deepEqual(JSON.parse(wire), { args: ['tester', null, null], undefinedAt: [1, 2] });
  assert.deepEqual(await serveIdentityOperation('test.stamp', wire), { status: 200, body: { result: { who: 'tester', at: 42, tail: 'none' } } });
  // A null the caller gave stays null; a call with no undefined is the plain list.
  assert.deepEqual(await serveIdentityOperation('test.stamp', wireArguments(['tester', null])), { status: 200, body: { result: { who: 'tester', at: null, tail: 'none' } } });
  assert.equal(wireArguments([2, 3]), '{"args":[2,3]}');
  // Places that are not undefined-made nulls are refused.
  for (const bad of [{ args: [1], undefinedAt: [3] }, { args: [1], undefinedAt: [0] }, { args: [null], undefinedAt: ['0'] }, { args: [null], undefinedAt: 0 }]) {
    assert.equal(argumentsFromWire(JSON.stringify(bad)), null, JSON.stringify(bad));
    assert.equal((await serveIdentityOperation('test.stamp', JSON.stringify(bad))).status, 400);
  }
});

test('in the Control Panel an operation is a call: the refusal comes back as one, a silent YouEye ID as unavailable', async () => {
  const saved = { ...process.env };
  delete process.env.IDENTITY_SERVICE;
  delete process.env.IDENTITY_STANDALONE;
  let ran = 0;
  const add = identityOperation('test.add', async (a: number, b: number) => { ran++; return a + b; });
  const refuse = identityOperation('test.refuseAgain', async () => { throw new Error('never here'); });
  const seen: Array<{ url: string; auth: string | null; body: string }> = [];
  let answer: () => Response = () => new Response('{}', { status: 500 });
  const serveIdentityOperationAnswer = await serveIdentityOperation('test.notThere', '{"args":[]}');
  assert.equal(serveIdentityOperationAnswer.status, 404);
  setIdentityTransport({
    token: TOKEN,
    origin: async () => 'http://youeye-id.test:3001',
    fetch: (async (url: string, init: RequestInit) => {
      seen.push({ url, auth: new Headers(init.headers).get('authorization'), body: String(init.body) });
      return answer();
    }) as typeof fetch,
  });
  try {
    answer = () => Response.json({ result: 5 });
    assert.equal(await add(2, 3), 5);
    assert.equal(ran, 0, 'the body runs in YouEye ID, not here');
    assert.deepEqual(seen.at(-1), { url: 'http://youeye-id.test:3001/internal/v1/test.add', auth: `Bearer ${TOKEN}`, body: '{"args":[2,3]}' });

    answer = () => Response.json({ error: { name: 'IdentityConflictError', message: 'Taken', code: 'username_taken' } }, { status: 422 });
    await assert.rejects(refuse(), (error: Error & { code?: string }) => error.name === 'IdentityConflictError' && error.code === 'username_taken' && !isIdentityUnavailable(error));

    // An older YouEye ID without the operation answers 404 "No such operation" (serveIdentityOperation): an answer,
    // which a caller with an older way takes; any other 404 is YouEye ID not answering as it should.
    answer = () => Response.json((serveIdentityOperationAnswer).body, { status: 404 });
    await assert.rejects(add(1, 1), (error: Error) => error instanceof IdentityOperationMissingError && !isIdentityUnavailable(error));
    assert.equal(identityUnansweredSince(), null, 'a missing operation is an answer');
    answer = () => new Response('Not Found', { status: 404 });
    await assert.rejects(add(1, 1), (error: Error) => isIdentityUnavailable(error) && !(error instanceof IdentityOperationMissingError));

    answer = () => { throw new TypeError('fetch failed'); };
    await assert.rejects(add(1, 1), isIdentityUnavailable);
    answer = () => new Response('Bad gateway', { status: 502 });
    await assert.rejects(add(1, 1), isIdentityUnavailable);
    // A refused token is read again next time (a restored data folder may hold a new one).
    answer = () => Response.json({ error: 'Unauthorized' }, { status: 401 });
    await assert.rejects(add(1, 1), isIdentityUnavailable);
    await assert.rejects(add(1, 1), (error: Error) => isIdentityUnavailable(error) && String(error.cause).includes('service token'));
  } finally {
    process.env = saved;
    setIdentityTransport({ token: null });
  }
});

const SRC = path.join(import.meta.dirname, '../src');
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const file = path.join(dir, name);
    return statSync(file).isDirectory() ? sources(file) : /\.tsx?$/.test(name) ? [file] : [];
  });
}

test('every module that names operations is loaded by the route that serves them', () => {
  const list = readFileSync(path.join(SRC, 'lib/identity/operations.ts'), 'utf8');
  const missing = sources(SRC)
    .filter(file => !file.endsWith('identity/internal-api.ts') && readFileSync(file, 'utf8').includes('identityOperation('))
    .map(file => path.relative(SRC, file).replace(/\.tsx?$/, ''))
    .filter(module => !list.includes(`'@/${module}'`) && !list.includes(`'./${path.relative('lib/identity', module)}'`));
  assert.deepEqual(missing, []);
});

test('the route checks the caller before it looks at the name', () => {
  const route = readFileSync(path.join(SRC, 'app/internal/v1/[operation]/route.ts'), 'utf8');
  assert.ok(route.indexOf('internalCallAllowed(') < route.indexOf('serveIdentityOperation('));
  assert.match(route, /'unauthorized'\) return NextResponse\.json\([^)]*status: 401/);
  assert.match(route, /'forbidden'\) return NextResponse\.json\([^)]*status: 403/);
  assert.doesNotMatch(route, /export (async )?function (GET|PUT|PATCH|DELETE)/);
});

test('only YouEye ID serves /internal/: the Control Panel answers 404, and Caddy never forwards it', () => {
  const proxy = readFileSync(path.join(SRC, 'proxy.ts'), 'utf8');
  assert.match(proxy, /pathname === '\/internal' \|\| pathname\.startsWith\('\/internal\/'\)\) \{\s*return new NextResponse\('Not Found', \{ status: 404 \}\)/);
  const caddy = readFileSync(path.join(SRC, 'lib/caddy/client.ts'), 'utf8');
  assert.match(caddy, /path: \['\/internal\/\*'\]/);
  assert.match(caddy, /handler: 'static_response', status_code: 404/);
});

test('only YouEye ID\'s own modules run SQL on its tables; the Control Panel reaches them through operations', () => {
  // SQL text builders and the schema (run as the owner login in the schema step), and the health probe (owner login).
  const builders = new Set(['lib/identity/removal-sql.ts', 'lib/admission/reopen-sql.ts', 'lib/admission/schema.ts',
    'lib/copy/admission-schema.ts', 'lib/identity/agents-schema.ts', 'app/api/appliance/core-component/route.ts']);
  const tables = /(FROM|INTO|UPDATE|JOIN|TABLE)\s+(identity|admission)_[a-z_]+/;
  const raw = /\b(identityRows|identityCommand|identityStatementRows)\b/;
  const outside = sources(SRC).map(file => path.relative(SRC, file)).filter(file => {
    const text = readFileSync(path.join(SRC, file), 'utf8');
    if (file === 'lib/identity/store.ts' || file === 'lib/identity/internal-api.ts') return false;
    if (!tables.test(text) && !raw.test(text.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ''))) return false;
    return !text.includes('identityOperation(') && !builders.has(file);
  });
  assert.deepEqual(outside, []);
});

test('in the Control Panel the identity database refuses a connection outside its owner scope', async () => {
  const saved = { ...process.env };
  delete process.env.IDENTITY_SERVICE;
  delete process.env.IDENTITY_STANDALONE;
  try {
    const { identityDatabaseCommand } = await import('../src/lib/identity/database');
    await assert.rejects(identityDatabaseCommand('SELECT 1'), (error: Error) => error.name === 'IdentityDatabaseRefused');
    // A signing secret is never read in the Control Panel, not even through the operations.
    const { getSigningSecret } = await import('../src/lib/identity/store');
    await assert.rejects(getSigningSecret(), (error: Error) => error.name === 'IdentityDatabaseRefused' || /Control Panel/.test(error.message));
  } finally {
    process.env = saved;
  }
});

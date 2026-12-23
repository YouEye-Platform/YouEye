// Tools for AI agents in the format (docs/app-manifest.md, "Tools for AI agents"): `api.tools[]` and `api.mcp`, the
// strict parser's checks, their since rows, and that an installed app's frozen copy keeps loading whatever it says.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse as parseYaml, stringify } from 'yaml';

import { AppFormatError, parseAppSource } from '../src/lib/market/app-format/parse';
import { requiresProblems } from '../src/lib/market/app-format/since';
import { appDocument } from './fixtures/app-format';
import { validAgentAppEntry } from '../src/lib/identity/agent-apps';

const yaml = (value: unknown) => stringify(value, { aliasDuplicateObjects: false });
const manual = { id: 'own', principal: 'user', scheme: 'token', provision: 'manual' };
const search = {
  name: 'search_documents', description: 'Full-text search of the person\'s documents.', access: 'read', method: 'GET',
  path: '/api/documents/', query: { page_size: '25' },
  input: { query: { type: 'string', required: true, in: 'query', description: 'Words to search for' } },
};
const getDocument = {
  name: 'get_document', description: 'One document by its id.', access: 'read', method: 'GET', path: '/api/documents/{id}/',
  input: { id: { type: 'integer', required: true, in: 'path', description: 'The document\'s id' } },
};
const smart = {
  name: 'search_photos', description: 'Find photos by what they show.', access: 'read', method: 'POST', path: '/api/search/smart',
  body: { withExif: false }, input: { query: { type: 'string', required: true, in: 'body', description: 'What they show' } },
};

function parse(api: Record<string, unknown>, extra: Record<string, unknown> = {}, requires: string | null = '>=0.11.0', lenient = false) {
  return parseAppSource({
    manifest: yaml({ ...(requires ? { requires: { youeye: requires } } : {}), ...appDocument({ api, ...extra }) }),
    setups: {},
  }, lenient ? { lenient: true } : {});
}

function refused(run: () => unknown, pattern: RegExp) {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof AppFormatError, String(error));
    assert.match(error.issues.join('\n'), pattern);
    return true;
  });
}

test('an app lists the tools agents may call as the person, and its own MCP server', () => {
  const parsed = parse({ auth: [manual], tools: [search, getDocument, smart], mcp: { path: '/mcp' } });
  assert.deepEqual(parsed.app.api?.tools?.map((tool) => tool.name), ['search_documents', 'get_document', 'search_photos']);
  assert.equal(parsed.app.api?.mcp?.path, '/mcp');
  // A YouEye ID token serves as well as a person's key.
  parse({ auth: [{ id: 'sso', principal: 'user', scheme: 'bearer', provision: 'identity' }], tools: [search] });
});

test('the tools in the docs\' example parse as written', () => {
  // docs/app-manifest.md, "Tools for AI agents": an author copies this block, so it must pass the strict parser.
  const docs = readFileSync(new URL('../../docs/app-manifest.md', import.meta.url), 'utf8');
  const block = [...docs.matchAll(/```yaml\n([\s\S]*?)```/g)].map((match) => match[1]).find((text) => text.includes('get_document'));
  assert.ok(block, 'the example with get_document');
  const example = parseYaml(block) as { api: { tools: Array<{ name: string; input?: Record<string, { in: string; required?: boolean }> }> } };
  // A path input may leave out required: it is required anyway, and only required: false is refused.
  assert.equal(example.api.tools.find((tool) => tool.name === 'get_document')?.input?.id.required, undefined);
  const parsed = parse({ auth: [manual], tools: example.api.tools });
  assert.deepEqual(parsed.app.api?.tools?.map((tool) => tool.name), example.api.tools.map((tool) => tool.name));
});

test('tools and an MCP server need the person\'s key or token', () => {
  refused(() => parse({ tools: [search] }), /tools and mcp act as the person: they need an api\.auth entry with principal: user/);
  refused(() => parse({ auth: [{ id: 'admin', principal: 'admin', scheme: 'bearer', provision: 'setup' }], mcp: { path: '/mcp' } }),
    /need an api\.auth entry with principal: user/);
});

test('the strict parser refuses tools that could not work', () => {
  const tools = (...list: unknown[]) => parse({ auth: [manual], tools: list });
  refused(() => tools(search, search), /api\.tools\[1\]\.name: "search_documents" is listed twice/);
  refused(() => tools({ ...search, name: 'Search' }), /tool name is 1–40 chars/);
  refused(() => tools({ ...search, access: 'write' }), /access/);
  refused(() => tools({ ...getDocument, input: {} }), /\{id\} needs an input "id" with in: path/);
  refused(() => tools({ ...getDocument, input: { id: { ...getDocument.input.id, required: false } } }), /a path input is always required/);
  refused(() => tools({ ...search, input: { id: { type: 'integer', in: 'path', required: true, description: 'x' } } }),
    /in: path, but the path has no \{id\}/);
  refused(() => tools({ ...search, input: { query: { ...search.input.query, in: 'body' } } }), /in: body, but GET sends no body/);
  refused(() => tools({ ...search, body: { a: 1 } }), /api\.tools\[0\]\.body: GET sends no body/);
  refused(() => tools({ ...search, input: { page_size: { type: 'integer', in: 'query', description: 'How many' } } }),
    /query already sets page_size/);
  refused(() => tools({ ...smart, input: { withExif: { type: 'boolean', in: 'body', description: 'x' } } }), /Invalid key in record|input name/);
  refused(() => tools({ ...search, path: '/api/documents/?query=x' }), /path must be a path on the app with \{name\} places only/);
  refused(() => tools({ ...search, path: 'https://elsewhere.example/api' }), /path must be a path on the app/);
  refused(() => tools({ ...search, input: { query: { ...search.input.query, type: 'array' } } }), /type/);
  refused(() => tools({ ...search, unknown: true }), /unknown field "unknown"/);
  for (const method of ['PUT', 'PATCH', 'DELETE']) {
    refused(() => tools({ ...getDocument, method }), new RegExp(`api\\.tools\\[0\\]\\.access: ${method} changes things`));
    tools({ ...getDocument, method, access: 'change' });
  }
  // Agents take names of at most 64 characters: `<app id>__<tool name>`.
  refused(() => parse({ auth: [manual], tools: [{ ...search, name: 'a'.repeat(40) }] }, { id: 'a-very-long-application-ident' }),
    /longer than 64 characters/);
});

test('what the schema takes, YouEye ID takes as a catalog entry', () => {
  const wide = {
    name: 'find', description: 'd'.repeat(500), access: 'change', method: 'DELETE', path: `/api/${'p'.repeat(480)}/{id}/`,
    query: { 'filter[tag].x-1': 'v'.repeat(500), '9': 'x' }, body: { '1.a-b_c': { nested: [1] } },
    input: { id: { type: 'integer', required: true, in: 'path', description: 'i'.repeat(300) }, n: { type: 'number', in: 'body', description: 'x' } },
  };
  const parsed = parse({ auth: [manual], tools: [search, getDocument, smart, wide] }, { name: 'N'.repeat(200) });
  const entry = { id: 'demo', name: parsed.app.name, url: 'http://10.76.0.2:8080', auth: { id: 'own', scheme: 'token', provision: 'manual' }, tools: parsed.app.api?.tools };
  assert.equal(validAgentAppEntry(entry), null, 'the name is cut to 80 by the catalog first');
  assert.deepEqual(validAgentAppEntry({ ...entry, name: parsed.app.name.slice(0, 80) })?.tools.map((tool) => tool.name),
    ['search_documents', 'get_document', 'search_photos', 'find']);
});

test('the tools fit in YouEye ID\'s catalog entry', () => {
  const big = Array.from({ length: 32 }, (_, index) => ({ ...search, name: `search_${index}`, description: 'd'.repeat(500),
    query: Object.fromEntries(Array.from({ length: 8 }, (_, key) => [`k${key}`, 'v'.repeat(200)])) }));
  refused(() => parse({ auth: [manual], tools: big }), /api\.tools: 48 KiB at most altogether/);
  parse({ auth: [manual], tools: big.slice(0, 12) });
});

test('an MCP server in a container the app has, on a port it serves', () => {
  refused(() => parse({ auth: [manual], mcp: { path: '/mcp', container: 'worker' } }), /"worker" is not a container of this app/);
  const worker = { name: 'worker', image: appDocument().image };
  refused(() => parse({ auth: [manual], mcp: { path: '/mcp', container: 'worker' } }, { sidecars: [worker] }),
    /api\.mcp\.port: worker has no port of its own/);
  parse({ auth: [manual], mcp: { path: '/mcp', container: 'worker', port: 8811 } }, { sidecars: [worker] });
  parse({ auth: [manual], mcp: { path: '/mcp', container: 'worker' } }, { sidecars: [{ ...worker, port: 8811 }] });
  refused(() => parse({ auth: [manual], mcp: { path: 'mcp' } }), /api\.mcp\.path/);
});

test('api.tools and api.mcp need YouEye 0.11.0', () => {
  const lenient = (api: Record<string, unknown>) => parse(api, {}, null, true);
  assert.match(requiresProblems(lenient({ auth: [manual], tools: [search] })).join('\n'), /api\.tools needs YouEye 0\.11\.0/);
  assert.match(requiresProblems(lenient({ auth: [manual], mcp: { path: '/mcp' } })).join('\n'), /api\.mcp needs YouEye 0\.11\.0/);
  assert.deepEqual(requiresProblems(parse({ auth: [manual], tools: [search], mcp: { path: '/mcp' } })), []);
});

test('an installed app\'s frozen copy keeps loading whatever its tools say', () => {
  const parsed = parse({ auth: [{ ...manual, provision: 'whatever' }], tools: [{ ...search, path: '/api/{missing}' }, search] }, {}, null, true);
  assert.equal(parsed.app.api?.tools?.length, 2);
});

/**
 * The Control Panel's agent door (lib/agents/door.ts): every check in its order, with youeye-api's key, its address
 * and YouEye ID's answer stood in. A request through Caddy, from another container, with the wrong key or from off the
 * home network never reaches the agent's check; an expired or removed grant, a person who is no admin and a grant
 * without Manage the box are refused at every call.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isHomeNetworkAddress, openAgentDoor, type AgentDoorDeps } from '../src/lib/agents/door';
import type { AgentCaller } from '../src/lib/identity/agents';

const KEY = 'a'.repeat(64);
const API = '10.0.0.19';
const ADMIN_ID = '11111111-1111-4111-8111-111111111111';

function caller(changes: Partial<AgentCaller> = {}): AgentCaller {
  return { subject: ADMIN_ID, username: 'maple', name: 'Maple', admin: true, kind: 'agent', grantId: '22222222-2222-4222-8222-222222222222',
    clientId: 'youeye-agent-x', clientName: 'Claude Code', scopes: ['apps:read', 'box:manage'], apps: {}, expiresAt: null, ...changes };
}

/** A grant YouEye ID knows; anything else (an expired, removed or foreign credential) is null, as agents.check answers. */
function deps(changes: Partial<AgentDoorDeps> = {}, grants: Record<string, AgentCaller> = { good: caller() }): AgentDoorDeps & { checked: string[] } {
  const checked: string[] = [];
  return {
    checked,
    token: async () => KEY,
    apiAddress: async () => API,
    check: async (credential) => { checked.push(credential); return grants[credential] ?? null; },
    // The core containers' bridge, an app's bridge (IPv4 and IPv6) and the host's home-network address.
    boxNetworks: async () => ({ addresses: ['192.168.1.5'], subnets: ['10.0.0.1/24', '10.20.7.1/24', 'fd42:1::1/64'] }),
    ...changes,
  };
}

function knock(headers: Record<string, string> = {}): Request {
  return new Request('http://youeye-control.internal/api/internal/agent-admin/list_box_apps', {
    method: 'POST',
    headers: { 'x-youeye-peer': API, 'x-youeye-forwarded': '0', authorization: `Bearer ${KEY}`,
      'x-youeye-agent-client': '192.168.1.20', 'x-youeye-agent-credential': 'good', ...headers },
  });
}

async function refusal(request: Request, door = deps()) {
  const opened = await openAgentDoor(request, door);
  assert.ok('refusal' in opened, 'refused');
  return opened.refusal;
}

const flag = process.env.YOUEYE_PEER_HEADER;
test.beforeEach(() => { process.env.YOUEYE_PEER_HEADER = '1'; });
test.after(() => { if (flag === undefined) delete process.env.YOUEYE_PEER_HEADER; else process.env.YOUEYE_PEER_HEADER = flag; });

test('an admin\'s agent with Manage the box, from the home network, through youeye-api: let in', async () => {
  const door = deps();
  const opened = await openAgentDoor(knock(), door);
  assert.ok(!('refusal' in opened));
  assert.equal(opened.caller.subject, ADMIN_ID);
  assert.equal(opened.client, '192.168.1.20');
  assert.deepEqual(door.checked, ['good']);
  // IPv4 in IPv6 form, as a dual-stack socket gives it.
  const mapped = await openAgentDoor(knock({ 'x-youeye-peer': `::ffff:${API}`, 'x-youeye-agent-client': '::ffff:10.1.2.3' }), deps());
  assert.ok(!('refusal' in mapped) && mapped.client === '10.1.2.3');
});

test('a request through Caddy, without the launcher, or from another container is not found', async () => {
  for (const request of [
    knock({ 'x-youeye-forwarded': '1' }),
    knock({ 'x-youeye-peer': '10.0.0.16' }),
    knock({ 'x-youeye-peer': '127.0.0.1' }),
    knock({ 'x-youeye-peer': '' }),
  ]) {
    const door = deps();
    assert.deepEqual(await refusal(request, door), { status: 404, code: 'not_found', error: 'Not found' });
    assert.deepEqual(door.checked, [], 'the agent is never checked');
  }
  process.env.YOUEYE_PEER_HEADER = '0';
  assert.equal((await refusal(knock())).status, 404, 'without the launcher the peer header is a client\'s');
  process.env.YOUEYE_PEER_HEADER = '1';
  assert.equal((await refusal(knock(), deps({ apiAddress: async () => null }))).status, 404, 'youeye-api has no address');
  assert.equal((await refusal(knock(), deps({ apiAddress: async () => { throw new Error('incus down'); } }))).status, 404);
});

test('youeye-api\'s key: missing on the box, wrong or malformed', async () => {
  assert.equal((await refusal(knock(), deps({ token: async () => '' }))).code, 'door_not_ready');
  for (const authorization of [`Bearer ${'b'.repeat(64)}`, `Bearer ${KEY}x`, KEY, `Basic ${KEY}`, '', `Bearer ${KEY.toUpperCase()}`]) {
    const door = deps();
    const refused = await refusal(knock({ authorization }), door);
    assert.equal(refused.status, 401, authorization);
    assert.equal(refused.code, 'door_key');
    assert.deepEqual(door.checked, []);
  }
  // A key on the box that is not 64 hex characters never matches.
  assert.equal((await refusal(knock({ authorization: 'Bearer short' }), deps({ token: async () => 'short' }))).code, 'door_key');
});

test('only agents on the home network', async () => {
  for (const client of ['', 'not an address', '8.8.8.8', '127.0.0.1', '::1', '100.64.1.1', '172.32.0.1', '2001:db8::1', '::ffff:8.8.8.8']) {
    const door = deps();
    const refused = await refusal(knock({ 'x-youeye-agent-client': client }), door);
    assert.deepEqual([refused.status, refused.code], [403, 'not_home_network'], client);
    assert.deepEqual(door.checked, []);
  }
  for (const address of ['10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.0.10', '169.254.1.1', 'fd12:3456::1', 'fe80::1', '::ffff:192.168.1.2']) {
    assert.equal(isHomeNetworkAddress(address), true, address);
  }
  for (const address of [null, undefined, '192.169.0.1', '11.0.0.1', '0.0.0.0', 'fec0::1', '::', '10.0.0.256']) {
    assert.equal(isHomeNetworkAddress(address), false, String(address));
  }
});

test('never from the box itself: an app on one of its bridges, or the host, reaching the box\'s Name', async () => {
  for (const client of ['10.0.0.40', '10.20.7.9', '::ffff:10.20.7.9', 'fd42:1::9', '192.168.1.5']) {
    const door = deps();
    const refused = await refusal(knock({ 'x-youeye-agent-client': client }), door);
    assert.deepEqual([refused.status, refused.code], [403, 'not_home_network'], client);
    assert.deepEqual(door.checked, [], 'the agent is never checked');
  }
  // A device beside the box on the home network is let in; a box whose networks cannot be read lets nobody in.
  assert.ok(!('refusal' in await openAgentDoor(knock({ 'x-youeye-agent-client': '192.168.1.6' }), deps())));
  for (const boxNetworks of [async () => null, async () => { throw new Error('incus down'); }]) {
    const refused = await refusal(knock(), deps({ boxNetworks }));
    assert.deepEqual([refused.status, refused.code], [503, 'unavailable']);
  }
});

test('the agent itself: no credential, an expired or removed grant, no admin, no Manage the box', async () => {
  assert.equal((await refusal(knock({ 'x-youeye-agent-credential': '' }))).code, 'no_credential');
  // YouEye ID answers null for an expired grant, a removed one, a turned-off person or another box's token.
  assert.deepEqual(await refusal(knock({ 'x-youeye-agent-credential': 'expired' })),
    { status: 401, code: 'invalid_credential', error: 'The agent\'s sign-in is no longer valid' });
  const grants = { member: caller({ admin: false }), narrow: caller({ scopes: ['apps:read'] }), key: caller({ kind: 'key', admin: false }) };
  assert.deepEqual(await refusal(knock({ 'x-youeye-agent-credential': 'member' }), deps({}, grants)),
    { status: 403, code: 'admin_required', error: 'Only an admin\'s agent can manage the box' });
  assert.equal((await refusal(knock({ 'x-youeye-agent-credential': 'key' }), deps({}, grants))).code, 'admin_required');
  // An admin's personal key: never, even if it held the scope (it lives for months; an agent's token for an hour).
  assert.equal((await refusal(knock({ 'x-youeye-agent-credential': 'adminKey' }), deps({}, { adminKey: caller({ kind: 'key' }) }))).code, 'agent_required');
  assert.equal((await refusal(knock({ 'x-youeye-agent-credential': 'narrow' }), deps({}, grants))).code, 'scope_required');
  // The check runs at every call: the same credential is refused once YouEye ID stops answering for it.
  const live: Record<string, AgentCaller> = { good: caller() };
  const door = deps({}, live);
  assert.ok(!('refusal' in await openAgentDoor(knock(), door)));
  delete live.good;
  assert.equal((await refusal(knock(), door)).code, 'invalid_credential');
  assert.deepEqual(door.checked, ['good', 'good']);
});

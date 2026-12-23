/**
 * An admin's agent asking for a risky action (lib/agents/requests.ts, request-runner.ts): the request waits for the
 * person, expires after ten minutes, is theirs alone to answer, and an allowed one runs once, as them, only while the
 * grant still holds Manage the box. And the acting session (lib/auth/agent-session.ts) holds only while an action runs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AGENT_REQUEST_MINUTES, AGENT_REQUESTS_WAITING_PER_GRANT, agentRequestView, agentRequestWhat, createAgentRequest, decideAgentRequest,
  endAgentRequest, getAgentRequest, listAgentRequests, openAppAgentRequest, setAgentRequestStorePathForTests, type AgentRequest,
} from '../src/lib/agents/requests';
import { agentRequestPath, agentRequestPersonView, agentRequestTitle, decideAgentRequestAs, type DecideDeps } from '../src/lib/agents/request-runner';
import { actAsAgentAdmin, agentActingSession } from '../src/lib/auth/agent-session';

const MAPLE = '11111111-1111-4111-8111-111111111111';
const OAK = '33333333-3333-4333-8333-333333333333';
const GRANT = '22222222-2222-4222-8222-222222222222';

let root = '';
test.before(async () => {
  root = await mkdtemp(join(tmpdir(), 'agent-requests-'));
  setAgentRequestStorePathForTests(join(root, 'agent-requests.json'));
});
test.after(async () => { await rm(root, { recursive: true, force: true }); });

function ask(changes: Partial<AgentRequest> = {}, now = Date.now()) {
  return createAgentRequest({ grantId: GRANT, userId: MAPLE, username: 'maple', clientName: 'Claude Code', action: 'uninstall_app',
    app: 'jellyfin', appName: 'Jellyfin', deleteData: false, ...changes }, now);
}

function fakeDeps(changes: Partial<DecideDeps> = {}) {
  const lines: string[] = [];
  const runs: string[] = [];
  let finish: (value: string) => void = () => undefined;
  let fail: (error: Error) => void = () => undefined;
  const deps: DecideDeps = {
    grantHolds: async () => true,
    run: (request) => { runs.push(request.id); return new Promise<string>((resolve, reject) => { finish = resolve; fail = reject; }); },
    record: async (_request, outcome, detail) => { lines.push(`${outcome}: ${detail}`); },
    ...changes,
  };
  return { deps, lines, runs, finish: (value: string) => finish(value), fail: (error: Error) => fail(error) };
}

async function settled(id: string, state: AgentRequest['state']): Promise<AgentRequest> {
  for (let i = 0; i < 100; i++) {
    const now = await getAgentRequest(id);
    if (now?.state === state) return now;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`request ${id} never became ${state}`);
}

test('the words the person sees', async () => {
  const request = await ask({ deleteData: true });
  assert.equal(agentRequestTitle(request), 'Your AI agent Claude Code wants to uninstall Jellyfin and delete its data');
  assert.equal(agentRequestWhat({ action: 'uninstall_app', app: 'jellyfin', deleteData: false }), 'uninstall jellyfin');
  assert.equal(agentRequestWhat({ action: 'start_youeye_update', version: '0.11.0' }), 'update YouEye to 0.11.0');
  assert.equal(agentRequestPath(request.id), `/settings/keys/requests/${request.id}`);
  assert.equal(Date.parse(request.expiresAt) - Date.parse(request.createdAt), AGENT_REQUEST_MINUTES * 60_000);
  const view = agentRequestView(request);
  assert.deepEqual(Object.keys(view).sort(), ['action', 'app', 'created_at', 'delete_data', 'expires_at', 'request_id', 'state']);
  assert.equal(agentRequestPersonView(request).what, 'uninstall Jellyfin and delete its data');
  assert.equal('notices' in agentRequestPersonView({ ...request, notices: [{ userId: 'x', id: 'y' }] }), false);
});

test('an install or update the Market would ask about: what the agent and the person see, and the job it queued', async () => {
  const request = await ask({ action: 'install_app', app: 'memo-draft', appName: 'Memo draft', deleteData: undefined, sourceId: 'file:local',
    sourceName: 'Draft', unverified: true, setups: ['init.sh'], manifestDigest: 'a'.repeat(64) });
  assert.equal(agentRequestTitle(request), 'Your AI agent Claude Code wants to install Memo draft (memo-draft)', 'a name an agent wrote goes with the app id');
  assert.equal(agentRequestWhat({ action: 'update_app', app: 'memos', appName: 'Memos', version: '1.2.0' }), 'update Memos to 1.2.0');
  assert.equal(agentRequestWhat({ action: 'update_app', app: 'memos' }), 'update memos');
  const view = agentRequestView(request);
  assert.equal(view.not_from_a_market, true);
  assert.deepEqual(view.setup_files, ['init.sh']);
  assert.equal(view.source, 'file:local');
  assert.equal('manifestDigest' in view || 'manifest_digest' in view, false, 'the pinned digest stays on the box');
  const person = agentRequestPersonView(request);
  assert.equal(person.sourceName, 'Draft');
  assert.equal(person.unverified, true);
  assert.deepEqual(person.setups, ['init.sh']);
  assert.equal((await openAppAgentRequest('memo-draft'))?.id, request.id, 'a draft is not saved again while its install waits');
  assert.equal(await openAppAgentRequest('memos'), null);

  const fake = fakeDeps({ run: async () => ({ outcome: 'The install of Memo draft is queued (job j-1)', job: 'j-1' }) });
  await decideAgentRequestAs({ userId: MAPLE, isAdmin: true }, request.id, 'allow', fake.deps);
  const done = await settled(request.id, 'done');
  assert.equal(done.job, 'j-1');
  assert.equal(agentRequestView(done).job, 'j-1', 'check_request tells the agent the job to follow');
  assert.equal(await openAppAgentRequest('memo-draft'), null, 'an ended request no longer holds the draft');
});

test('an app with very many images and ports never crowds its home network or household folders out of the request', async () => {
  const names = [{ en: 'Photos', ru: 'Photos', es: 'Photos', de: 'Photos', fr: 'Photos' }];
  const request = await ask({ action: 'update_app', app: 'memo-many', appName: 'Memo many', deleteData: undefined, cautions: [
    ...Array.from({ length: 25 }, (_, index) => ({ kind: 'image' as const, value: `example.org/${index}` })),
    { kind: 'home_network', value: 'finds devices' },
    ...Array.from({ length: 25 }, (_, index) => ({ kind: 'port' as const, value: `${index}/tcp (p)` })),
    { kind: 'folders_changes', names },
  ] });
  assert.equal(request.cautions!.length, 30);
  assert.deepEqual(request.cautions!.filter((caution) => caution.kind !== 'image' && caution.kind !== 'port'),
    [{ kind: 'home_network', value: 'finds devices' }, { kind: 'folders_changes', names }]);
  await decideAgentRequestAs({ userId: MAPLE, isAdmin: true }, request.id, 'deny', fakeDeps().deps);
});

test('a request expires unanswered, and only its person can answer it', async () => {
  const start = Date.now();
  const request = await ask({}, start);
  await assert.rejects(decideAgentRequest(request.id, OAK, 'allow'), { code: 'not_found' });
  await assert.rejects(decideAgentRequestAs({ userId: OAK, isAdmin: true }, request.id, 'allow', fakeDeps().deps), { code: 'not_found' });
  await assert.rejects(decideAgentRequest('not-an-id', MAPLE, 'allow'), { code: 'not_found' });
  const late = start + AGENT_REQUEST_MINUTES * 60_000;
  assert.equal((await getAgentRequest(request.id, late))?.state, 'expired');
  await assert.rejects(decideAgentRequest(request.id, MAPLE, 'allow', late), { code: 'not_waiting', message: 'This request expired' });
  assert.equal((await listAgentRequests(OAK)).length, 0);
});

test('an agent may keep only a few requests waiting', async () => {
  const grant = '44444444-4444-4444-8444-444444444444';
  const made = [];
  for (let i = 0; i < AGENT_REQUESTS_WAITING_PER_GRANT; i++) made.push(await ask({ grantId: grant }));
  await assert.rejects(ask({ grantId: grant }), { code: 'too_many_waiting' });
  await decideAgentRequest(made[0].id, MAPLE, 'deny');
  assert.ok(await ask({ grantId: grant }), 'one answered makes room');
});

test('Deny: nothing runs, the agent reads "denied"', async () => {
  const fake = fakeDeps();
  const request = await ask();
  const denied = await decideAgentRequestAs({ userId: MAPLE, isAdmin: true }, request.id, 'deny', fake.deps);
  assert.equal(denied.state, 'denied');
  assert.equal(denied.outcome, 'Denied on the box');
  assert.deepEqual(fake.runs, []);
  assert.deepEqual(fake.lines, ['refused: denied on the box: uninstall Jellyfin']);
  await assert.rejects(decideAgentRequestAs({ userId: MAPLE, isAdmin: true }, request.id, 'allow', fake.deps), { code: 'not_waiting' });
  assert.equal(agentRequestView((await getAgentRequest(request.id))!).state, 'denied');
});

test('Allow: runs once, as the person, and the agent reads the outcome', async () => {
  const fake = fakeDeps();
  const request = await ask();
  const allowed = await decideAgentRequestAs({ userId: MAPLE, isAdmin: true }, request.id, 'allow', fake.deps);
  assert.equal(allowed.state, 'running');
  await assert.rejects(decideAgentRequestAs({ userId: MAPLE, isAdmin: true }, request.id, 'allow', fake.deps), { code: 'not_waiting' });
  assert.deepEqual(fake.runs, [request.id], 'a second Allow runs nothing');
  fake.finish('Jellyfin was removed; its data is kept');
  const done = await settled(request.id, 'done');
  assert.equal(done.outcome, 'Jellyfin was removed; its data is kept');
  assert.deepEqual(fake.lines, ['ok: allowed on the box: uninstall Jellyfin', 'ok: Jellyfin was removed; its data is kept']);
  assert.equal(await endAgentRequest(request.id, false, 'again'), null, 'an ended request stays ended');

  const failing = fakeDeps();
  const second = await ask();
  await decideAgentRequestAs({ userId: MAPLE, isAdmin: true }, second.id, 'allow', failing.deps);
  failing.fail(new Error('Jellyfin is still running a backup'));
  assert.equal((await settled(second.id, 'failed')).outcome, 'Jellyfin is still running a backup');
});

test('Allow is refused for a person who is no longer an admin, or a grant without Manage the box', async () => {
  const request = await ask();
  const fake = fakeDeps();
  await assert.rejects(decideAgentRequestAs({ userId: MAPLE, isAdmin: false }, request.id, 'allow', fake.deps), { code: 'admin_required' });
  const gone = fakeDeps({ grantHolds: async () => false });
  await assert.rejects(decideAgentRequestAs({ userId: MAPLE, isAdmin: true }, request.id, 'allow', gone.deps), { code: 'grant_gone' });
  assert.deepEqual([...fake.runs, ...gone.runs], []);
  assert.equal((await getAgentRequest(request.id))?.state, 'waiting', 'it still waits; Deny still works');
  assert.equal((await decideAgentRequestAs({ userId: MAPLE, isAdmin: false }, request.id, 'deny', fake.deps)).state, 'denied');
});

test('the acting session holds only while the action runs', async () => {
  assert.equal(agentActingSession(), null);
  let later: (() => unknown) | undefined;
  const seen = await actAsAgentAdmin({ userId: MAPLE, username: 'maple' }, async () => {
    const session = agentActingSession();
    later = () => agentActingSession();
    return session;
  });
  assert.equal(seen?.username, 'maple');
  assert.equal(seen?.isAdmin, true);
  assert.equal(seen?.authMethod, 'agent');
  assert.equal(seen?.identityId, MAPLE);
  assert.ok(seen && seen.exp - seen.iat <= 300);
  assert.equal(later?.(), null, 'work left behind no longer passes as the admin');
  await assert.rejects(actAsAgentAdmin({ userId: MAPLE, username: 'maple' }, async () => { throw new Error('boom'); }), /boom/);
  assert.equal(agentActingSession(), null);
});

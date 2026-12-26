// Run: node --test tests/names-after-setup.spec.mjs
// A box set up with another address (a home address with no internet, say) gets a YouEye Name later in Settings →
// Network: the setup's Names job, started by an admin after setup, then the move to the name once its certificate is in.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

const load = (file, name, context) => {
  const source = stripTypeScriptTypes(readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8'))
    .replace(/^import [\s\S]*?;\n/gm, '').replace(/^export (?=async function|function|const)/gm, '');
  return runInNewContext(`${source}\n${name}`, { NextResponse: { json: (body, init) => Response.json(body, init) }, console, ...context });
};
const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const request = (body = {}, csrf = 'token') => ({ headers: new Headers(csrf ? { 'X-CSRF-Token': csrf } : {}), json: async () => body });
class NamesJobError extends Error { constructor(code, message, status = 409) { super(message); this.code = code; this.status = status; } }

function startRoute({ admin = true, setupCompleted = true, fail = null } = {}) {
  const calls = { start: [], follow: 0, followClaimed: 0 };
  const POST = load('app/api/tls/youeye-names/start/route.ts', 'POST', {
    getSession: async () => (admin ? { isAdmin: true } : { isAdmin: false }),
    verifyCSRFToken: async (token) => token === 'token',
    settingsService: { getRaw: async () => ({ setup_completed: setupCompleted }) },
    startNamesJob: async (input) => { calls.start.push(input); if (fail) throw fail; return { name: input.name, fqdn: input.fqdn, stage: 'certificate_waiting' }; },
    followNamesJob: async () => { calls.follow++; },
    followClaimedNamesJob: async () => { calls.followClaimed++; },
    NamesJobError, namesErrorMessage: () => 'broker failed', namesLogReason: () => 'reason',
  });
  return { POST, calls };
}

test('an admin starts the Names job after setup; the box keeps its address', async () => {
  const { POST, calls } = startRoute();
  const body = { name: 'calm-river', fqdn: 'calm-river.ui.bingo', termsVersion: '3', ctAccepted: true, humanVerificationProof: 'p'.repeat(40), attempt: 'a1'.repeat(16) };
  const response = await POST(request(body));
  assert.equal(response.status, 200);
  assert.deepEqual({ ...calls.start[0] }, { ...body, verifiedSetupSession: undefined });
  assert.equal(calls.follow, 1);
  assert.equal((await response.json()).stage, 'certificate_waiting');
});

test('starting a name after setup is refused without an admin, a CSRF token or a finished setup', async () => {
  for (const [options, csrf, status] of [[{ admin: false }, 'token', 403], [{}, null, 403], [{}, 'wrong', 403], [{ setupCompleted: false }, 'token', 409]]) {
    const { POST, calls } = startRoute(options);
    assert.equal((await POST(request({ name: 'calm-river' }, csrf))).status, status);
    assert.equal(calls.start.length, 0);
  }
});

test('a refused start answers with its code, and a claimed name keeps its job going', async () => {
  const { POST, calls } = startRoute({ fail: new NamesJobError('names_lease_held', 'This server already holds x.') });
  const response = await POST(request({ name: 'calm-river' }));
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, 'names_lease_held');
  assert.equal(calls.followClaimed, 1);
});

function moveRoute({ settings = { setup_completed: true, domain: 'youeye.home' }, state = { status: 'healthy', fqdn: 'calm-river.ui.bingo', certificate: {} }, bundle = { fqdn: 'calm-river.ui.bingo' }, kept = true, exportError = null } = {}) {
  const calls = { moved: [] };
  const POST = load('app/api/tls/youeye-names/move/route.ts', 'POST', {
    getSession: async () => ({ isAdmin: true }),
    verifyCSRFToken: async (token) => token === 'token',
    settingsService: { getRaw: async () => settings },
    readNamesLifecycleState: async () => state,
    exportBundle: async () => { if (exportError) throw exportError; return bundle; },
    keptForMove: async () => (kept ? { domains: ['calm-river.ui.bingo'] } : null),
    namesBundleChangeResponse: (moved, prefix) => { calls.moved.push([moved, prefix]); return new Response('stream'); },
  });
  return { POST, calls };
}

test('the box moves to its own name with its own identity and certificate', async () => {
  const { POST, calls } = moveRoute();
  const response = await POST(request());
  assert.equal(await response.text(), 'stream');
  assert.equal(calls.moved[0][0].fqdn, 'calm-river.ui.bingo');
});

test('no move before the certificate is in, to the address in use, or without the stored certificate', async () => {
  for (const options of [
    { state: null },
    { state: { status: 'provisioning', fqdn: 'calm-river.ui.bingo', certificate: null } },
    { state: { status: 'released', fqdn: 'calm-river.ui.bingo', certificate: {} } },
    { settings: { setup_completed: true, domain: 'calm-river.ui.bingo' } },
    { settings: { setup_completed: false, domain: '' } },
    { bundle: null },
    { bundle: { fqdn: 'other.ui.bingo' } },
    // A name the box was set up on and later moved away from: nothing is kept for a move.
    { kept: false },
  ]) {
    const { POST, calls } = moveRoute(options);
    assert.equal((await POST(request())).status, 409, JSON.stringify(options));
    assert.equal(calls.moved.length, 0);
  }
  // A missing certificate never asks for a wait that does not end: it says how to get out.
  const missing = await (await moveRoute({ kept: false }).POST(request())).json();
  assert.equal(missing.code, 'names_certificate_missing');
  assert.match(missing.error, /Release the name/);
  assert.doesNotMatch(missing.error, /Try again in a minute/);
  // A kept certificate that expired (renewals failed) or can't be read: what to do, never a bare error.
  const expired = await moveRoute({ state: { status: 'attention', fqdn: 'calm-river.ui.bingo', certificate: {} }, exportError: new Error('youeye_names_certificate_time_invalid') });
  const unusable = await expired.POST(request());
  assert.equal(unusable.status, 409);
  const body = await unusable.json();
  assert.equal(body.code, 'names_certificate_unusable');
  assert.match(body.error, /Check now[\s\S]*release the name/);
  assert.equal(expired.calls.moved.length, 0);
  // While a renewal runs, the move waits: it would carry the old certificate and lose the new one.
  const renewing = await (await moveRoute({ state: { status: 'renewing', fqdn: 'calm-river.ui.bingo', certificate: {} } }).POST(request())).json();
  assert.equal(renewing.code, 'names_renewing');
  // A name whose renewal is failing can still be moved to while its certificate is valid.
  const { POST, calls } = moveRoute({ state: { status: 'attention', fqdn: 'calm-river.ui.bingo', certificate: {} } });
  assert.equal(await (await POST(request())).text(), 'stream');
  assert.equal(calls.moved.length, 1);
});

test('a name got after setup keeps its certificate apart until the Move; the Move and a release drop it', () => {
  const provision = read('src/lib/youeye-names/provision.ts');
  assert.match(provision, /const keptApart = await io\.keepsApart\(state\.fqdn\);\s*if \(keptApart\) \{\s*await io\.keep\(certificate\);\s*\} else \{\s*await withCaddyMutation\(\(\) => io\.loadIntoCaddy/);
  const kept = read('src/lib/youeye-names/kept.ts');
  assert.match(kept, /settings\.setup_completed === true && settings\.domain !== fqdn/);
  assert.match(read('src/lib/youeye-names/apply.ts'), /writeNamesLifecycleState\([\s\S]*await tlsStorage\.dropKeptNamesCert\(\)/);
  assert.match(read('src/app/api/tls/youeye-names/release/route.ts'), /status: 'released'[\s\S]*await tlsStorage\.dropKeptNamesCert\(\)/);
  assert.match(read('src/lib/youeye-names/bundle.ts'), /await namesCertificateFor\(lifecycle\.fqdn\)/);
  // Not the box's address: never the box certificate switch, even when the kept copy can't be read.
  assert.match(read('src/lib/youeye-names/fallback.ts'), /if \(await keepsNameApart\(lifecycle\.fqdn\)\.catch\(\(\) => false\)\) return null;/);
  assert.match(read('src/lib/copy/platform.ts'), /'\/var\/lib\/youeye\/config\/tls\/names-kept\.json'/);
  assert.match(read('src/components/settings-shell/network-client.tsx'), /names\.state\.certificate && !names\.apart && \(/);
});

test('the move and a saved name share one change (the address change with the name\'s identity)', () => {
  const shared = read('src/lib/youeye-names/change-stream.ts');
  assert.match(shared, /tls: 'names-bundle'/);
  assert.match(shared, /namesBundleBeforeRestart\(bundle, identity/);
  for (const route of ['apply', 'move']) assert.match(read(`src/app/api/tls/youeye-names/${route}/route.ts`), /namesBundleChangeResponse\(/);
});

test('Settings → Network offers a name to a box without one, and the move once it is ready', () => {
  const network = read('src/components/settings-shell/network-client.tsx');
  assert.match(network, /\(!names\.state \|\| names\.state\.status === "released"\)[\s\S]{0,80}<GetYouEyeName/);
  // Only for a name got here (on its way, or its certificate kept): never for a name the box moved away from.
  assert.match(network, /names\.awaitingMove && names\.state\.status !== "released"/);
  assert.match(network, /names\.moveReady \? \([\s\S]{0,400}runSse\("\/api\/tls\/youeye-names\/move"/);
  const card = read('src/components/settings-shell/get-youeye-name.tsx');
  // The same human check as setup's, then the job: the proof goes only to the start.
  assert.match(card, /<SetupNamesVerification/);
  assert.match(card, /fetch\("\/api\/tls\/youeye-names\/start"[\s\S]*humanVerificationProof: proof/);
  assert.match(card, /runNamesEnrollment\("install_register"/);
});

test('the setup address step offers the home address when YouEye Names can\'t be reached', () => {
  const address = read('src/components/setup/SetupServerName.tsx');
  assert.match(address, /unavailable = yenReadiness !== null && \(!yenReadiness\.reachable \|\|/);
  assert.match(address, /\) : unavailable \? \([\s\S]{0,200}selectOwn\('selfsigned'\)[\s\S]{0,120}yenUseHomeAddress/);
  const english = JSON.parse(read('messages/en.json'));
  assert.match(english.setup.yenOfflineNote, /Settings → Network/);
  assert.ok(english.settingsServer.network.getName.title);
});

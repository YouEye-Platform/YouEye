// Run: node --import tsx --test tests/home-network-dns.spec.ts
// The box asks the home network's DNS for its own name (Spine's DNS check, for routers whose DNS rebinding protection
// drops answers that point at private addresses): what the Control Panel keeps, shows and tells the owner.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { spineClient, type SpineDnsCheck } from '../src/lib/spine/client';
import {
  currentDnsCheck,
  DNS_CHECK_FINDING_MAX_AGE_MS,
  dnsCheckNoticeKind,
  forgetDnsCheck,
  peekDnsCheck,
  refreshDnsCheck,
  summarizeDnsCheck,
  wrongAddresses,
} from '../src/lib/setup/dns-check';

const root = process.env.CONTROL_PANEL_ROOT ?? process.cwd();
const source = (file: string) => readFileSync(path.join(root, file), 'utf8');

const report = (result: SpineDnsCheck['result'] = 'private-answer-dropped'): SpineDnsCheck => ({
  schema: 'youeye.dns-check.v1',
  result,
  domain: 'quiet-forest.example.test',
  expected_address: '192.168.1.10',
  resolvers: ['192.168.1.1'],
  names: [{
    name: 'quiet-forest.example.test',
    result,
    public: { source: 'https://resolver.example/dns-query', rcode: 'noerror', addresses: ['192.168.1.10'] },
    resolvers: [{ resolver: '192.168.1.1', rcode: 'nxdomain', addresses: [], result }],
  }],
  checked_at: '2026-11-30T01:02:03Z',
});

function withSpine(answer: () => Promise<SpineDnsCheck>) {
  const original = spineClient.getDnsCheck;
  let calls = 0;
  const fresh: boolean[] = [];
  spineClient.getDnsCheck = async (asked = false) => { calls++; fresh.push(asked); return answer(); };
  forgetDnsCheck();
  return {
    calls: () => calls,
    fresh,
    restore: () => { spineClient.getDnsCheck = original; forgetDnsCheck(); },
  };
}

test('Spine\'s report reaches the browser as a bounded summary; an unknown one is never a finding', () => {
  const summary = summarizeDnsCheck(report());
  assert.deepEqual(summary, {
    result: 'private-answer-dropped', reason: null, domain: 'quiet-forest.example.test', expectedAddress: '192.168.1.10',
    resolvers: ['192.168.1.1'],
    names: [{
      name: 'quiet-forest.example.test', result: 'private-answer-dropped', publicAddresses: ['192.168.1.10'],
      resolvers: [{ resolver: '192.168.1.1', result: 'private-answer-dropped', addresses: [], rcode: 'nxdomain', error: null }],
    }],
    checkedAt: '2026-11-30T01:02:03Z',
  });
  assert.equal(summarizeDnsCheck({ ...report(), schema: 'youeye.dns-check.v2' }).result, 'unavailable');
  assert.equal(summarizeDnsCheck({ ...report(), result: 'something-new' }).result, 'unavailable');
  assert.equal(summarizeDnsCheck(null).result, 'unavailable');
  const crowded = summarizeDnsCheck({ ...report(), resolvers: ['a', 'b', 'c', 'd', 5] });
  assert.deepEqual(crowded.resolvers, ['a', 'b', 'c']);
});

test('one request at a time; a result is reused while young; a failure keeps the last result', async () => {
  let answer: SpineDnsCheck | Error = report();
  const spine = withSpine(async () => { if (answer instanceof Error) throw answer; return answer; });
  try {
    const [first, second] = await Promise.all([refreshDnsCheck(), refreshDnsCheck()]);
    assert.equal(spine.calls(), 1, 'two callers share one Spine request');
    assert.equal(first?.result, 'private-answer-dropped');
    assert.equal(second?.result, 'private-answer-dropped');

    assert.equal((await currentDnsCheck(60_000))?.result, 'private-answer-dropped');
    assert.equal(spine.calls(), 1, 'a young result is reused');

    answer = report('ok');
    assert.equal((await currentDnsCheck(0))?.result, 'ok', 'maxAge 0 asks again');
    assert.equal(spine.calls(), 2);

    // An older Spine has no route (404): the page keeps what it had, never a guess.
    answer = new Error('Spine API error (404): 404 page not found');
    assert.equal((await refreshDnsCheck())?.result, 'ok');
    forgetDnsCheck();
    assert.equal(await refreshDnsCheck(), null);
    // Right after a failure pages do not ask again (each try may wait for Spine's full timeout).
    const failed = spine.calls();
    assert.equal(await currentDnsCheck(0), null);
    assert.equal(peekDnsCheck(0), null);
    assert.equal(spine.calls(), failed, 'no new request during the pause');
    // "Check again" always asks, and asks Spine for a fresh result.
    answer = report('ok');
    assert.equal((await refreshDnsCheck({ fresh: true }))?.result, 'ok');
    assert.deepEqual(spine.fresh.slice(-1), [true]);
  } finally {
    spine.restore();
  }
});

test('a page that must not wait gets the last result at once; a finding is asked again sooner', async () => {
  let answer = report('wrong-address');
  const spine = withSpine(async () => answer);
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    assert.equal(peekDnsCheck(), null, 'nothing yet: null at once');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(spine.calls(), 1, 'and asked in the background');
    assert.equal(peekDnsCheck()?.result, 'wrong-address');
    assert.equal(spine.calls(), 1, 'a young result is not asked again');

    // A finding (here: the record just moved and caches still hold the old address) is asked again after minutes.
    answer = report('ok');
    now += DNS_CHECK_FINDING_MAX_AGE_MS + 1;
    assert.equal((await currentDnsCheck())?.result, 'ok');
    assert.equal(spine.calls(), 2);
    // An ok result keeps until the next heartbeat.
    now += DNS_CHECK_FINDING_MAX_AGE_MS + 1;
    assert.equal((await currentDnsCheck())?.result, 'ok');
    assert.equal(spine.calls(), 2);
  } finally {
    Date.now = realNow;
    spine.restore();
  }
});

test('which message each result shows, and where', () => {
  const at = (result: SpineDnsCheck['result']) => summarizeDnsCheck(report(result));
  // YouEye Names and Settings: every result that says something.
  assert.equal(dnsCheckNoticeKind(at('private-answer-dropped'), { allResults: true }), 'dropped');
  assert.equal(dnsCheckNoticeKind(at('wrong-address'), { allResults: true }), 'wrong-address');
  assert.equal(dnsCheckNoticeKind(at('no-answer'), { allResults: true }), 'no-answer');
  assert.equal(dnsCheckNoticeKind(at('ok'), { allResults: true }), 'ok');
  assert.equal(dnsCheckNoticeKind(at('unavailable'), { allResults: true }), null);
  assert.equal(dnsCheckNoticeKind(null, { allResults: true }), null);
  // An own domain on the setup page already says "use this server as DNS": only the router and a wrong address.
  assert.equal(dnsCheckNoticeKind(at('private-answer-dropped'), { allResults: false }), 'dropped');
  assert.equal(dnsCheckNoticeKind(at('wrong-address'), { allResults: false }), 'wrong-address');
  assert.equal(dnsCheckNoticeKind(at('no-answer'), { allResults: false }), null);
  assert.equal(dnsCheckNoticeKind(at('ok'), { allResults: false }), null);

  const wrong = summarizeDnsCheck({
    ...report('wrong-address'),
    names: [{ ...report().names[0], result: 'wrong-address', resolvers: [{ resolver: '192.168.1.1', rcode: 'noerror', addresses: ['192.168.1.99'], result: 'wrong-address' }] }],
  });
  assert.deepEqual(wrongAddresses(wrong), ['192.168.1.99']);
});

test('the heartbeat, the Names status and the setup pages use the check', () => {
  const maintenance = source('src/lib/youeye-names/maintenance.ts');
  assert.match(maintenance, /finally \{\s*if \(run\.inFlight === current\) run\.inFlight = null;\s*await io\.afterCheck\(\)/, 'every maintenance run ends with a check');
  assert.match(maintenance, /afterCheck: async \(\) => \{ await refreshDnsCheck\(\); \}/, 'the check is the DNS check');

  const status = source('src/app/api/tls/youeye-names/status/route.ts');
  assert.match(status, /const dnsCheck = state && state\.status !== 'released' \? peekDnsCheck\(\) : null;/, 'the status never waits for the check');
  assert.match(status, /body\.action === 'check-dns'[\s\S]*?refreshDnsCheck\(\{ fresh: body\.fresh !== false \}\)/);

  const route = source('src/app/api/setup/home-dns/route.ts');
  const gate = route.indexOf('setupProbeRefusal(request, { afterSetup: true })');
  assert.ok(gate > 0 && gate < route.indexOf('refreshDnsCheck(') && gate < route.indexOf('currentDnsCheck('), 'the gate comes before the check');

  const explainer = source('src/components/setup/SetupDnsExplainer.tsx');
  assert.match(explainer, /\/api\/setup\/home-dns/);
  assert.match(explainer, /<DnsCheckNotice/);
  const settings = source('src/components/settings-shell/network-client.tsx');
  assert.match(settings, /<DnsCheckNotice summary=\{names\.dnsCheck/);
  assert.match(settings, /names\?\.active && !names\.dnsCheck && !dnsAsked\.current/, 'Settings asks when the status has no result yet');
});

test('the messages exist in every language, and the hint no longer names an app that does not exist', () => {
  const english = JSON.parse(source('messages/en.json'));
  const keys = Object.keys(english.dnsCheck).sort();
  for (const key of ['droppedTitle', 'droppedBody', 'recipeFritz', 'recipeOpenwrt', 'recipePfsense', 'recipeOpnsense', 'recipeBoxDns', 'wrongAddress', 'noAnswer', 'ok', 'okButUnreachable']) {
    assert.ok(keys.includes(key), key);
  }
  for (const language of ['en', 'de', 'es', 'fr', 'ru']) {
    const catalogue = JSON.parse(source(`messages/${language}.json`));
    assert.deepEqual(Object.keys(catalogue.dnsCheck).sort(), keys, language);
    assert.doesNotMatch(catalogue.setup.yenRebindNote, /YouEye app/, language);
    if (language !== 'en') assert.notEqual(catalogue.dnsCheck.droppedBody, english.dnsCheck.droppedBody, `${language} is translated`);
  }
});

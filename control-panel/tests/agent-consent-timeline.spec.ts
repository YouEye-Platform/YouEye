// The consent page's timeline entries (lib/identity/agent-consent.ts): under the timeline tick, "Also read the
// entries" with the PIN typed once and how long, the plain words that the agent's AI service sees what it reads, and
// after a refused answer the same choice again with what went wrong (never the PIN).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { agentConsentPage } from '../src/lib/identity/agent-consent';

const root = process.env.CONTROL_PANEL_ROOT || process.cwd();
const base = {
  agentName: 'Claude Code', user: { id: 'not-a-person', username: 'ann', name: 'Ann' }, offered: ['apps:read', 'timeline:read'],
  powerful: [], ticked: ['timeline:read'], action: '/oauth/agent/authorize?x=1', redirectUri: 'http://127.0.0.1:33418/callback',
  siteName: 'Home',
};

async function page(extra: Partial<Parameters<typeof agentConsentPage>[0]>) {
  const response = await agentConsentPage({ ...base, ...extra });
  return { status: response.status, html: await response.text() };
}

test('the entries sit under the timeline tick, unticked, with the PIN, the modes and what the AI service sees', async () => {
  const { html, status } = await page({ timeline: { pinSet: true, current: null } });
  assert.equal(status, 200);
  assert.match(html, /<div class="timeline"><label class="scope">\s*<input type="checkbox" name="scope" value="timeline:read" checked \/>/);
  assert.match(html, /<input type="checkbox" name="timeline-entries" value="1" \/>/);
  assert.match(html, /<input type="password" name="timeline-pin" autocomplete="off" maxlength="1024" \/>/);
  for (const mode of ['once', 'expires', 'always']) assert.match(html, new RegExp(`name="timeline-mode" value="${mode}"`));
  // One read is the default; "for a while" offers an hour, a day, a week and 30 days, a day chosen.
  assert.match(html, /name="timeline-mode" value="once" checked/);
  assert.match(html, /<option value="1">An hour<\/option><option value="24" selected>A day<\/option><option value="168">A week<\/option><option value="720">30 days<\/option>/);
  assert.match(html, /the AI service Claude Code uses sees every entry it reads/);
  assert.match(html, /Every read shows in its activity/);
  // Hidden until the timeline and the entries are ticked.
  assert.match(html, /\.timeline:has\(input\[name="scope"\]:not\(:checked\)\) \.entries \{ display: none; \}/);
  assert.match(html, /\.entries:has\(input\[name="timeline-entries"\]:not\(:checked\)\) \.entries-body \{ display: none; \}/);
});

test('without a timeline PIN it says where to set one, and asks for none', async () => {
  const { html } = await page({ timeline: { pinSet: false, current: null } });
  assert.match(html, /set a timeline PIN in your dashboard first/);
  assert.doesNotMatch(html, /<input type="password" name="timeline-pin"/);
  assert.doesNotMatch(html, /<input type="checkbox" name="timeline-entries"/);
  assert.doesNotMatch(html, /role="alert"/);
});

test('Allow pressed after the PIN went: the page says why nothing was given', async () => {
  const { html } = await page({ timeline: { pinSet: false, current: null, error: 'timeline_no_pin' } });
  assert.match(html, /<p class="problem" role="alert">[^<]+<\/p>/);
  assert.match(html, /set a timeline PIN in your dashboard first/);
});

test('when the dashboard does not say, the PIN is asked anyway', async () => {
  const { html } = await page({});
  assert.match(html, /name="timeline-pin"/);
});

test('a repeat consent says what it can read now and that allowing again without the PIN ends it', async () => {
  const { html } = await page({ timeline: { pinSet: true, current: { mode: 'always', expiresAt: null } } });
  assert.match(html, /It can read your entries now\. Allowing it again without your PIN ends that\./);
});

test('after a wrong PIN: 400, the choice kept, what went wrong, never the PIN', async () => {
  const { html, status } = await page({
    status: 400,
    timeline: { pinSet: true, current: null, entries: true, mode: 'expires', hours: 168, error: 'timeline_pin' },
  });
  assert.equal(status, 400);
  assert.match(html, /<input type="checkbox" name="timeline-entries" value="1" checked \/>/);
  assert.match(html, /name="timeline-mode" value="expires" checked/);
  assert.match(html, /<option value="168" selected>A week<\/option>/);
  assert.match(html, /role="alert">That isn&#39;t your timeline PIN\. Try again\./);
  assert.match(html, /<input type="password" name="timeline-pin" autocomplete="off" maxlength="1024" \/>/);
  // An unknown error code shows nothing made up.
  const other = await page({ timeline: { pinSet: true, current: null, error: '<script>' } });
  assert.doesNotMatch(other.html, /role="alert"/);
});

test('after a wrong PIN an admin keeps "Manage the box" ticked; it is never ticked for them', async () => {
  const box = /<input type="checkbox" name="scope" value="box:manage"( checked)? \/>/;
  const timeline = { pinSet: true, current: null, entries: true, error: 'timeline_pin' };
  const kept = await page({ powerful: ['box:manage'], ticked: ['timeline:read', 'box:manage'], status: 400, timeline });
  assert.equal(box.exec(kept.html)?.[1], ' checked');
  const left = await page({ powerful: ['box:manage'], ticked: ['timeline:read'], status: 400, timeline });
  assert.ok(box.test(left.html));
  assert.equal(box.exec(left.html)?.[1], undefined);
  // The page as it opens, whatever the agent asked for (the route ticks only what everyone is offered).
  const route = readFileSync(path.join(root, 'src/app/oauth/agent/authorize/route.ts'), 'utf8');
  assert.match(route, /const asked = narrowAgentScopes\(requested, false\);/);
  assert.match(route, /const opening = again \?\? openingTicks\(request\.scopes, apps, before, sameName\);/);
  const { narrowAgentScopes } = await import('../src/lib/identity/agents');
  assert.deepEqual(narrowAgentScopes(['timeline:read', 'box:manage'], false), ['timeline:read']);
  // Not offered to someone who is no admin.
  const member = await page({ ticked: ['timeline:read', 'box:manage'], status: 400, timeline });
  assert.doesNotMatch(member.html, /box:manage/);
});

test('without the timeline offered there is no entries part', async () => {
  const { html } = await page({ offered: ['apps:read'], ticked: ['apps:read'], timeline: { pinSet: true, current: null } });
  assert.doesNotMatch(html, /<input type="checkbox" name="timeline-entries"/);
});

test('the answer sends the PIN and the mode only under a ticked timeline, and a refusal asks again on the page', () => {
  const route = readFileSync(path.join(root, 'src/app/oauth/agent/authorize/route.ts'), 'utf8');
  assert.match(route, /const entries = form\.get\('timeline-entries'\) === '1' && chosen\.includes\(AGENT_SCOPE\.timelineRead\);/);
  assert.match(route, /timeline: entries \? \{ pin, mode, hours \} : null,/);
  assert.match(route, /if \(entries && !pin\) return again\('timeline_pin_missing'\);/);
  assert.match(route, /if \(isAgentRefusal\(error\) && Object\.hasOwn\(AGENT_TIMELINE_ERRORS, error\.code\)\) return again\(error\.code\);/);
});

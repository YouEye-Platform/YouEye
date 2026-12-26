// YouEye ID's agent consent page lists the apps the agent may use as the person (lib/identity/agent-consent.ts): a
// card per app with its tick, "Also make changes" only where the app offers it, what the route ticks, names escaped,
// and the words in every language. What the route ticks: identity-agent-apps.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { runInNewContext } from 'node:vm';

import { agentConsentPage } from '../src/lib/identity/agent-consent';

const root = process.env.CONTROL_PANEL_ROOT || process.cwd();
const base = {
  agentName: 'Claude Code', user: { id: 'not-a-person', username: 'ann', name: 'Ann' }, offered: ['apps:read'], powerful: [],
  ticked: ['apps:read'], action: '/oauth/agent/authorize?x=1', redirectUri: 'http://127.0.0.1:33418/callback', siteName: 'Home',
};

async function page(extra: Partial<Parameters<typeof agentConsentPage>[0]>) {
  return (await agentConsentPage({ ...base, ...extra })).text();
}

test('the consent page offers each app, change only where the app has it, ticked as the route says', async () => {
  const html = await page({
    apps: [{ id: 'immich', name: 'Immich', change: false }, { id: 'paperless-ngx', name: 'Paper<less>', change: true }],
    appsTicked: { 'paperless-ngx': 'change' },
  });
  assert.match(html, /may use these apps as you/);
  assert.match(html, /<input type="checkbox" name="app" value="immich" \/>/);
  assert.match(html, /<input type="checkbox" name="app" value="paperless-ngx" checked \/>/);
  // It says which apps it showed: only those change when the person presses Allow.
  assert.match(html, /<input type="hidden" name="shown-app" value="immich" \/>/);
  assert.match(html, /<input type="checkbox" name="app-change" value="paperless-ngx" checked \/>/);
  assert.doesNotMatch(html, /name="app-change" value="immich"/);
  assert.match(html, /Paper&lt;less&gt;/);
  assert.doesNotMatch(html, /Paper<less>/);
});

test('no apps with tools: no apps part', async () => {
  const html = await page({ apps: [] });
  assert.doesNotMatch(html, /<input type="checkbox" name="app"/);
  assert.doesNotMatch(html, /may use these apps as you/);
});

test('the page names the box and says what an app tick means, once', async () => {
  const apps = [{ id: 'immich', name: 'Immich', change: false }, { id: 'paperless-ngx', name: 'Paperless-ngx', change: true }, { id: 'notes', name: 'Notes', change: true }];
  const html = await page({ siteName: 'Ann & <Bob>', apps });
  assert.match(html, /<title>Claude Code wants to use Ann &amp; &lt;Bob&gt;<\/title>/);
  assert.match(html, /<h1>Claude Code wants to use Ann &amp; &lt;Bob&gt;<\/h1>/);
  assert.doesNotMatch(html, /<Bob>|your YouEye/);
  assert.match(html, /The AI service Claude Code uses sees what it reads/);
  assert.doesNotMatch(html, /None is ticked/);
  assert.equal(html.split('it can also delete things in that app').length, 2);
  assert.match(html, /Add, change and delete things in Notes, as you\./);
  // One card per app holds both ticks.
  assert.equal(html.match(/<div class="app">/g)?.length, 3);
  // No app offers changes: nothing about deleting.
  assert.doesNotMatch(await page({ apps: [apps[0]] }), /delete things/);
});

test('"Untick all apps" shows only with a script, and only for more than one app', async () => {
  const apps = [{ id: 'immich', name: 'Immich', change: false }, { id: 'notes', name: 'Notes', change: true }];
  const html = await page({ apps });
  assert.match(html, /<button class="untick" type="button" id="untick-apps" hidden>Untick all apps<\/button>/);
  assert.doesNotMatch(await page({ apps: [apps[0]] }), /<button class="untick"/);
  // The page's own script, on the ticks it finds: shows the button, and a press unticks reading and changing.
  const script = html.match(/<script>(\(\(\) => \{\s+const button = document\.getElementById\('untick-apps'\)[^]*?)<\/script>/)![1];
  let press = () => {};
  const button = { hidden: true, addEventListener: (_: string, run: () => void) => { press = run; } };
  const boxes = [{ checked: true }, { checked: true }, { checked: false }];
  runInNewContext(script, { document: { getElementById: (id: string) => id === 'untick-apps' ? button : id === 'agent-apps' ? { querySelectorAll: () => boxes } : null } });
  assert.equal(button.hidden, false);
  press();
  assert.deepEqual(boxes.map(box => box.checked), [false, false, false]);
});

test('every language names the box, the AI service and deleting', () => {
  for (const locale of ['en', 'ru', 'es', 'de', 'fr']) {
    const messages = JSON.parse(readFileSync(path.join(root, 'messages', `${locale}.json`), 'utf8')).agentAccess as Record<string, string>;
    assert.match(messages.consentTitle, /\{agent\}[^]*\{site\}/, locale);
    assert.match(messages.consentAppsDetail, /\{agent\}/, locale);
    assert.ok(messages.consentAppsDelete.includes(messages.consentAppChange), `${locale}: the sentence quotes the tick`);
    assert.ok(messages.appChange.startsWith(messages.consentAppChange), `${locale}: Settings' tick`);
    assert.doesNotMatch(messages.removeBody + messages.consentTitle, /YouEye/, locale);
  }
});

test('the consent answer reads read and change per app, and only app ids', () => {
  const route = readFileSync(path.join(root, 'src/app/oauth/agent/authorize/route.ts'), 'utf8');
  assert.match(route, /form\.getAll\('app'\)\) if \(\/\^\[a-z0-9\]\[a-z0-9-\]\{0,62\}\$\/\.test/);
  assert.match(route, /form\.getAll\('app-change'\)\) if \(Object\.hasOwn\(apps, String\(app\)\)\) apps\[String\(app\)\] = 'change'/);
  assert.match(route, /allowAgent\(\{\s+userId: user\.id, clientId: client\.client_id, scopes: chosen, apps,/);
});

// YouEye ID's agent consent page lists the apps the agent may use as the person (lib/identity/agent-consent.ts): a
// tick per app, "Also make changes" only where the app offers it, nothing ticked unless given before, names escaped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { agentConsentPage } from '../src/lib/identity/agent-consent';

const root = process.env.CONTROL_PANEL_ROOT || process.cwd();
const base = {
  agentName: 'Claude Code', user: { id: 'not-a-person', username: 'ann', name: 'Ann' }, offered: ['apps:read'], powerful: [],
  ticked: ['apps:read'], action: '/oauth/agent/authorize?x=1', redirectUri: 'http://127.0.0.1:33418/callback', siteName: 'Home',
};

async function page(extra: Partial<Parameters<typeof agentConsentPage>[0]>) {
  return (await agentConsentPage({ ...base, ...extra })).text();
}

test('the consent page offers each app, change only where the app has it, unticked until given', async () => {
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

test('the consent answer reads read and change per app, and only app ids', () => {
  const route = readFileSync(path.join(root, 'src/app/oauth/agent/authorize/route.ts'), 'utf8');
  assert.match(route, /form\.getAll\('app'\)\) if \(\/\^\[a-z0-9\]\[a-z0-9-\]\{0,62\}\$\/\.test/);
  assert.match(route, /form\.getAll\('app-change'\)\) if \(Object\.hasOwn\(apps, String\(app\)\)\) apps\[String\(app\)\] = 'change'/);
  assert.match(route, /allowAgent\(\{\s+userId: user\.id, clientId: client\.client_id, scopes: chosen, apps,/);
});

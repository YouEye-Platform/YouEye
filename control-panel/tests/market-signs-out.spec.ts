// Run: node --import tsx --test tests/market-signs-out.spec.ts
// The Market page's "Signing out" row, from the manifest alone (no new format field: older boxes' strict parser would
// refuse one): a native app and an app that declares `sso.backchannel_logout` sign out with the box's account; any other
// app with YouEye ID sign-in keeps its own session; an app without `sso:` has no row.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { signsOutWithAccount } from '../src/lib/market/signs-out';

const SRC = join(import.meta.dirname, '../src');
const sso = (backchannel_logout_path?: string) => ({ callback_path: '/cb', additional_callbacks: [], admin_group: 'admins', backchannel_logout_path });

test('native apps and apps with a back-channel endpoint sign out with the account; others and apps without sso: do not', () => {
  assert.equal(signsOutWithAccount({ integration: 'native', sso: sso() }), true);
  assert.equal(signsOutWithAccount({ integration: 'basic', sso: sso('/api/oauth/backchannel-logout') }), true);
  assert.equal(signsOutWithAccount({ integration: 'basic', sso: sso() }), false);
  assert.equal(signsOutWithAccount({ integration: 'basic', sso: undefined }), false);
  assert.equal(signsOutWithAccount({ integration: 'native', sso: undefined }), false);
});

test('every place that lists an app says it, and the page shows the row only for apps with YouEye ID sign-in', () => {
  for (const file of ['lib/market/catalog.ts', 'app/api/market/app/[appId]/route.ts', 'app/api/market/validate-url/route.ts']) {
    assert.match(readFileSync(join(SRC, file), 'utf8'), /signsOutWithAccount: signsOutWithAccount\(manifest\)/, file);
  }
  const page = readFileSync(join(SRC, 'app/market/[appId]/page.tsx'), 'utf8');
  assert.match(page, /const signOut = app\.supportsSSO\s+\? market\(app\.signsOutWithAccount \? "facts\.signOutTogether" : "facts\.signOutSeparate"/);
  assert.match(page, /signOut \? \{ label: market\("facts\.signOut"\), value: signOut \} : null/);
  for (const locale of ['en', 'ru', 'es', 'de', 'fr']) {
    const facts = JSON.parse(readFileSync(join(SRC, '../messages', `${locale}.json`), 'utf8')).marketStore.facts;
    for (const key of ['signOut', 'signOutTogether', 'signOutSeparate']) assert.ok(facts[key], `${locale} ${key}`);
    assert.match(facts.signOutTogether, /\{site\}/, locale);
  }
});

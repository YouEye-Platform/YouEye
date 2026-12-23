import { englishInterfaceSource } from "./helpers/localized-source.mjs";
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { appOpenUrl } from '../src/components/settings-shell/app-open-url';

// Source-regression checks for the Settings Apps list (reconcile).
// Run: CONTROL_PANEL_ROOT="$PWD" pnpm exec node --import tsx --test tests/settings-apps.spec.ts
const repoRoot = process.env.CONTROL_PANEL_ROOT || join(import.meta.dirname, '..');
const read = (p: string) => englishInterfaceSource(readFileSync(join(repoRoot, p), 'utf8'));

test('Installed apps: one grouped list with the Open Market link', () => {
  const c = read('src/components/settings-shell/apps-client.tsx');
  assert.match(c, /title="Installed apps"/);
  assert.match(c, /href="\/market"/);
  assert.match(c, /<ul className="settings-group">/);
});

test("each row opens the app's own page and shows a status only when the app is off", () => {
  const c = read('src/components/settings-shell/apps-client.tsx');
  assert.match(c, /href=\{`\/settings\/apps\/\$\{encodeURIComponent\(app\.id\)\}`\}/);
  // No fabricated status: "unknown"/"running" are not rendered as a fake "Running" label.
  assert.match(c, /\{app\.status === "stopped" && /);
});

test('page header matches the mockup copy', () => {
  const c = read('src/components/settings-shell/apps-client.tsx');
  assert.match(c, /Apps installed on this server and how they behave for you/);
  // the redundant inner "Installed Apps" h3 is gone (folded into the card head)
  assert.doesNotMatch(c, />Installed Apps</);
});

test('no raw text inputs introduced on the list view', () => {
  const c = read('src/components/settings-shell/apps-client.tsx');
  // the confirm-dialog checkboxes are allowed; assert no text inputs were added to the list
  assert.doesNotMatch(c, /<input type="text"/);
});

test("Open goes to a running app's web page when it has one", () => {
  const page = { url: 'https://editor.example.test' };
  const instructions = { url: 'https://example.test/connect/ollama', connect: { noWebPage: true } };
  assert.equal(appOpenUrl(instructions), null);
  assert.equal(appOpenUrl(page, false, true), null);
  assert.equal(appOpenUrl(page, true), null);
  assert.equal(appOpenUrl({ url: null }), null);
  assert.equal(appOpenUrl(page), page.url);
  assert.equal(appOpenUrl({ ...page, connect: { noWebPage: false } }), page.url);

  const component = read('src/components/settings-shell/apps-client.tsx');
  assert.match(component, /appOpenUrl\(drawerApp, off, unifiedApp\?\.noWebAddress\)/);
  assert.match(component, /\{openUrl && \(\s*<Button asChild>\s*<a href=\{openUrl\}>/);
});

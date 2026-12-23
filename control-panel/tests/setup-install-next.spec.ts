// Run: node --import tsx --test tests/setup-install-next.spec.ts
// /setup-complete says what installs next (src/components/setup/SetupInstallNext.tsx): the picks installing one at a
// time, a line per pick that wasn't installed, or that none were picked; a box with no picks file shows nothing new.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { SetupInstallNextLines } from '../src/components/setup/SetupInstallNext';
import { installNextLines } from '../src/lib/setup/app-picks-view';

const root = process.env.CONTROL_PANEL_ROOT || process.cwd();
const LANGUAGES = ['en', 'ru', 'es', 'de', 'fr'];
const messages = (locale: string) => JSON.parse(readFileSync(path.join(root, 'messages', `${locale}.json`), 'utf8'));
const NAMES = new Map([['immich', 'Immich'], ['vaultwarden', 'Vaultwarden'], ['kavita', 'Kavita']]);

function render(picks: Parameters<typeof installNextLines>[0], locale = 'en'): string {
  return renderToStaticMarkup(createElement(NextIntlClientProvider, { locale, messages: messages(locale), timeZone: 'UTC' },
    createElement(SetupInstallNextLines, { lines: installNextLines(picks, NAMES) })))
    .replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

const text = (html: string) => html.replace(/<svg.*?<\/svg>/g, '').replace(/<[^>]+>/g, '|').split('|').filter(Boolean);

test('picks passed on: installing next, one at a time, by name', () => {
  const html = render({ exists: true, apps: ['immich', 'vaultwarden'], confirmed: true, outcomes: [
    { appId: 'immich', name: 'Immich', state: 'queued' }, { appId: 'vaultwarden', name: 'Vaultwarden', state: 'queued' },
  ] });
  assert.deepEqual(text(html), ['Installing next, one at a time: Immich and Vaultwarden. They appear on your home screen as each one is ready.']);
});

test('a skipped pick gets its own line with the reason, beside what installs', () => {
  const html = render({ exists: true, apps: ['immich', 'kavita', 'vaultwarden'], confirmed: true, outcomes: [
    { appId: 'immich', name: 'Immich', state: 'queued' },
    { appId: 'kavita', name: 'Kavita', state: 'skipped', code: 'tooNew' },
    { appId: 'vaultwarden', name: 'Vaultwarden', state: 'skipped', code: 'installed' },
  ] });
  assert.deepEqual(text(html), [
    'Installing next, one at a time: Immich. They appear on your home screen as each one is ready.',
    "Kavita wasn't installed: it needs a newer version of YouEye. You can add it from the Market.",
    "Vaultwarden wasn't installed: it is already installed. You can add it from the Market.",
  ]);
  assert.match(html, /data-tone="warning"/);
  // A code this page doesn't know reads as the plain refusal.
  assert.deepEqual(text(render({ exists: true, apps: ['kavita'], confirmed: true, outcomes: [{ appId: 'kavita', name: 'Kavita', state: 'skipped', code: 'later-code' }] })),
    ["Kavita wasn't installed: the server refused it. You can add it from the Market."]);
});

test('no picks: the Market on the home screen; no file: nothing new', () => {
  assert.deepEqual(text(render({ exists: true, apps: [], confirmed: true, outcomes: [] })), ['No apps picked. Add them from the Market on your home screen.']);
  assert.equal(render({ exists: false, apps: [], confirmed: false }), '');
});

test('picks not yet passed on (the hand-off does it) are named from the list', () => {
  assert.deepEqual(installNextLines({ exists: true, apps: ['immich', 'kavita'], confirmed: false }, NAMES), [{ kind: 'installing', names: ['Immich', 'Kavita'] }]);
});

test('every language has the three texts and every reason', () => {
  const english = messages('en').starterApps;
  for (const locale of LANGUAGES) {
    const words = messages(locale).starterApps;
    const html = render({ exists: true, apps: ['immich', 'kavita'], confirmed: true, outcomes: [
      { appId: 'immich', name: 'Immich', state: 'queued' }, { appId: 'kavita', name: 'Kavita', state: 'skipped', code: 'tooNew' },
    ] }, locale);
    assert.match(html, /Immich/, locale);
    assert.ok(html.includes(words.reasons.tooNew), `${locale} reason`);
    assert.ok(render({ exists: true, apps: [], confirmed: true, outcomes: [] }, locale).includes(words.nonePicked), `${locale} none`);
    assert.deepEqual(Object.keys(words.reasons).sort(), Object.keys(english.reasons).sort(), locale);
    if (locale !== 'en') assert.notEqual(words.installingNext, english.installingNext, `${locale} is translated`);
  }
});

test('/setup-complete puts the lines first in its body', () => {
  const page = readFileSync(path.join(root, 'src/app/setup-complete/page.tsx'), 'utf8');
  assert.match(page, /notice=\{<SetupInstallNext \/>\}/);
  const explainer = readFileSync(path.join(root, 'src/components/setup/SetupDnsExplainer.tsx'), 'utf8');
  assert.match(explainer, /<div className="first-run-body">\s*\{notice\}/);
});

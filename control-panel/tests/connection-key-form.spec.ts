/**
 * The person's key for a connection (src/components/connections/connection-key-form.tsx): "Connect ImmichFrame to
 * Immich", why, the key field with where to find it, Skip for now and Connect, in every language; and where the
 * Market and Settings show it.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { ConnectionKeyForm } from '../src/components/connections/connection-key-form';
import { root } from './fixtures/market-world';

const LANGUAGES = ['en', 'ru', 'es', 'de', 'fr'];
const messages = (locale: string) => JSON.parse(readFileSync(path.join(root, 'messages', `${locale}.json`), 'utf8'));
const source = (file: string) => readFileSync(path.join(root, file), 'utf8');

function render(locale: string, hint?: string, extra: { onSkip?: () => void } = {}) {
  const connection = {
    id: 'immichframe-to-immich', from: 'immichframe', to: 'immich',
    lastWiring: { state: 'failed', reason: 'Immich cannot make keys: add one you made in the app' },
    keyNeeded: { app: 'immich', name: 'Immich', mine: true, ...(hint ? { hint } : {}) },
  };
  const form = createElement(ConnectionKeyForm, {
    connection, fromName: 'ImmichFrame', send: async () => new Response('{}'), onDone: () => {}, ...extra,
  });
  return renderToStaticMarkup(createElement(NextIntlClientProvider, { locale, messages: messages(locale), timeZone: 'UTC' }, form))
    .replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

test('the form names both apps, says why, takes the key as a password field and says where to find it', () => {
  const html = render('en', 'Open Immich and click your picture, then Account Settings.\nOpen API Keys and click New API Key.', { onSkip: () => {} });
  assert.match(html, />Connect ImmichFrame to Immich</);
  assert.match(html, /ImmichFrame uses your own Immich key, so it sees what you see in Immich/);
  assert.match(html, />Immich cannot make keys: add one you made in the app</);
  assert.match(html, /<label for="[^"]+-key"[^>]*>Your Immich key<\/label>/);
  assert.match(html, /<input type="password"[^>]*id="[^"]+-key" autoComplete="off" spellCheck="false"/);
  assert.match(html, />Where to find it</);
  assert.match(html, /whitespace-pre-line[^>]*>Open Immich and click your picture, then Account Settings\.\nOpen API Keys/);
  assert.match(html, />Skip for now</);
  assert.match(html, /<button [^>]*type="submit" disabled=""[^>]*>Connect<\/button>/, 'Connect waits for a key');
  // Without the app's hint: the plain one; without a skip, no Skip.
  const plain = render('en');
  assert.match(plain, /Make a key in your Immich settings, copy it and paste it here\./);
  assert.doesNotMatch(plain, /Skip for now/);
});

test('every language has the form\'s words, with the same placeholders', () => {
  const english = messages('en').connectionKey as Record<string, string>;
  for (const locale of LANGUAGES) {
    const block = messages(locale).connectionKey as Record<string, string>;
    assert.deepEqual(Object.keys(block).sort(), Object.keys(english).sort(), locale);
    for (const [key, text] of Object.entries(english)) {
      const holes = (value: string) => [...value.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
      assert.deepEqual(holes(block[key]), holes(text), `${locale}.${key}`);
      if (locale !== 'en' && !['connect'].includes(key)) assert.notEqual(block[key], text, `${locale}.${key} is translated`);
    }
    const html = render(locale);
    assert.ok(html.includes('ImmichFrame') && html.includes('Immich'), locale);
  }
});

test('the Market shows the connections that wait for the person\'s key; Settings offers Add your key on the row', () => {
  const page = source('src/app/market/[appId]/page.tsx');
  assert.match(page, /<ConnectionKeyRequests appId=\{app\.id\}/);
  assert.match(page, /authenticatedFetch\(`\/api\/bridges\/\$\{encodeURIComponent\(bridgeId\)\}\/key`, \{\s*method: 'PUT'/);
  const settings = source('src/components/settings-shell/app-connections.tsx');
  assert.match(settings, /shown\.kind === "setup-failed" && c\.keyNeeded\?\.mine && addingKey !== c\.id/);
  assert.match(settings, /fetch\(`\/api\/bridges\/\$\{encodeURIComponent\(bridgeId\)\}\/key`, \{\s*method: "PUT"/);
  assert.match(settings, /keyText\("notMine", \{ app: c\.keyNeeded\.name \}\)/);
});

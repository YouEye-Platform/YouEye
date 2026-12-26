/**
 * Settings → Keys and access → Personal keys (personal-keys-section.tsx): a key that may read the timeline shows,
 * under it, whether it may read the entries and its last calls (Lately), so every read it makes is listed to the
 * person as under an agent's Details; and the entries a read returned are named in words.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { KeyTimeline } from '../src/components/keys-access/personal-keys-section';
import type { AgentGrantView } from '../src/lib/identity/agents';
import { root } from './fixtures/market-world';

const messages = JSON.parse(readFileSync(path.join(root, 'messages', 'en.json'), 'utf8'));

const key: AgentGrantView = {
  id: '3f1c2b9a-0000-4000-8000-000000000001', kind: 'key', name: 'Home script', clientId: null, software: null,
  scopes: ['timeline:read'], apps: {}, keyHint: 'a1b2', createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z',
  lastUsedAt: null, expiresAt: null, expired: false, signedInAt: null, timeline: { mode: 'always', expiresAt: null }, timelineReady: true,
};

test('a personal key that may read the timeline shows its entries access and its Lately list', () => {
  const html = renderToStaticMarkup(createElement(NextIntlClientProvider, { locale: 'en', messages, timeZone: 'UTC' },
    createElement(KeyTimeline, { grant: key, onChanged: async () => {} })));
  assert.match(html, new RegExp(`>${messages.agentAccess.entriesTitle}</h4>`));
  assert.match(html, new RegExp(`>${messages.agentAccess.lately}</h4>`));
});

test('the section puts that block under every live key that holds timeline:read', () => {
  const source = readFileSync(path.join(root, 'src/components/keys-access/personal-keys-section.tsx'), 'utf8');
  assert.match(source, /key\.scopes\.includes\("timeline:read"\) && !key\.expired && <KeyTimeline grant=\{key\}/);
});

test('the entries of a read are named in words, without a middle dot', () => {
  const shared = readFileSync(path.join(root, 'src/components/keys-access/agent-access-shared.tsx'), 'utf8');
  const entries = shared.slice(shared.indexOf('function EntriesRead'), shared.indexOf('export function Lately'));
  assert.match(entries, /`, \$\{t\("entryAdded"/);
  assert.doesNotMatch(entries, /·/);
});

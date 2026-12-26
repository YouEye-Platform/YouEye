// Settings → Keys and access → Connect an agent (components/keys-access/connect-agent-dialog.tsx): the prompt in every
// language is enough to connect by itself, what counts as "connected" while the dialog waits, and the commands for
// setting an agent up by hand are the ones youeye-api's /agents.md gives. The dialog in a browser:
// agent-connect.browser.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  CLAUDE_CODE_SIGN_IN, ConnectDialog, MCP_REMOTE_PACKAGE, agentInstructions, calledSinceSignIn, claudeCodeCommand, claudeDesktopConfig, codexCommand,
  cursorConfig, newlyConnected,
} from '../src/components/keys-access/connect-agent-dialog';
import type { AgentAccessData, AgentGrantView } from '../src/components/keys-access/agent-access-shared';
import { root } from './fixtures/market-world';

const address = 'https://home.example/mcp';
const agent = (id: string, extra: Partial<AgentGrantView> = {}): AgentGrantView => ({
  id, kind: 'agent', name: `Agent ${id}`, clientId: `client-${id}`, software: null, scopes: ['apps:read'], apps: {}, keyHint: null,
  createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z', lastUsedAt: null, expiresAt: null, expired: false,
  signedInAt: null, timeline: null, timelineReady: true, ...extra,
});

function dialog(locale: string, extra: Partial<AgentAccessData> = {}): string {
  const messages = JSON.parse(readFileSync(path.join(root, 'messages', `${locale}.json`), 'utf8'));
  const data: AgentAccessData = {
    address, siteName: 'Ann & Bob', served: true, admin: false, server: { state: 'running' } as AgentAccessData['server'], scopes: ['apps:read'], keyScopes: ['apps:read'],
    keyDays: [90], agents: [], keys: [], apps: [], ...extra,
  };
  return renderToStaticMarkup(createElement(NextIntlClientProvider, { locale, messages, timeZone: 'UTC' },
    createElement(ConnectDialog, { data, onConnected: () => {}, onDetails: () => {}, onClose: () => {} })));
}

test('the prompt is enough by itself, in every language', () => {
  for (const locale of ['en', 'ru', 'es', 'de', 'fr']) {
    const html = dialog(locale);
    const prompt = html.match(/<p class="[^"]*whitespace-pre-wrap[^"]*">([^<]*)<\/p>/)?.[1] ?? '';
    assert.match(prompt, /Ann &amp; Bob/, `${locale}: the box's name`);
    assert.ok(prompt.includes('https://home.example/agents.md'), `${locale}: the instructions`);
    assert.ok(prompt.includes(address), `${locale}: the address, when the agent can't read them`);
    for (const word of [/curl/, /MCP/, /HTTP/, /OAuth/, /youeye/, /cloud|облак|nube/i]) assert.match(prompt, word, locale);
    assert.doesNotMatch(prompt, /\{|\}/, `${locale}: nothing left to fill in`);
  }
  assert.match(dialog('en'), /Waiting for your agent…/);
  assert.match(dialog('en'), /<details[^>]*><summary[^>]*>Set it up by hand</, 'folded');
});

test('without a YouEye Name there is only the notice', () => {
  for (const admin of [true, false]) {
    const html = dialog('en', { served: false, admin });
    assert.match(html, /This box has none, so agents can&#x27;t connect yet/);
    assert.doesNotMatch(html, /Waiting for your agent|agents\.md|Set it up by hand|home\.example/);
  }
});

test('connected: a finished sign-in since the dialog opened, never an edit or an Allow that did not reach the agent', () => {
  const at = (minute: number) => `2026-12-01T10:${String(minute).padStart(2, '0')}:00.000Z`;
  const before = [agent('a', { signedInAt: at(1) }), agent('b')];
  assert.equal(newlyConnected(before, before), null);
  assert.equal(newlyConnected(before, [agent('a', { signedInAt: at(1), updatedAt: at(9), scopes: [] }), agent('b', { updatedAt: at(9) })]), null, 'edited elsewhere');
  assert.equal(newlyConnected(before, [...before, agent('c')]), null, 'allowed, its answer not taken yet');
  assert.equal(newlyConnected(before, [agent('a'), agent('b')]), null, 'YouEye ID forgot the last sign-in');
  assert.equal(newlyConnected(before, [...before, agent('c', { signedInAt: at(3) })])?.id, 'c', 'a new agent');
  assert.equal(newlyConnected(before, [agent('a', { signedInAt: at(4) }), agent('b')])?.id, 'a', 'allowed again');
  assert.equal(newlyConnected(before, [agent('a', { signedInAt: at(4) }), agent('b', { signedInAt: at(6) }), agent('c', { signedInAt: at(5) })])?.id, 'b', 'the newest');
  assert.equal(calledSinceSignIn(agent('a', { signedInAt: at(4) })), false);
  assert.equal(calledSinceSignIn(agent('a', { signedInAt: at(4), lastUsedAt: at(2) })), false, 'a call from before');
  assert.equal(calledSinceSignIn(agent('a', { signedInAt: at(4), lastUsedAt: at(5) })), true);
});

test('/agents.md gives the same commands as the dialog', () => {
  const guide = readFileSync(path.join(root, '../api/internal/server/agents.md'), 'utf8');
  const there = '{{ADDRESS}}';
  assert.ok(guide.includes(there), 'the placeholder youeye-api fills in');
  for (const command of [claudeCodeCommand(there), CLAUDE_CODE_SIGN_IN, codexCommand(there)]) {
    assert.ok(guide.split('\n').some(line => line.trim() === command || line.includes(`\`${command}\``)), command);
  }
  // The settings, whatever their spacing.
  const blocks = [...guide.matchAll(/```json\n([^]*?)```/g)].map(match => JSON.stringify(JSON.parse(match[1])));
  assert.ok(blocks.includes(JSON.stringify(JSON.parse(cursorConfig(there)))), 'Cursor');
  assert.ok(blocks.includes(JSON.stringify(JSON.parse(claudeDesktopConfig(there)))), 'Claude Desktop');
  assert.deepEqual([...new Set(guide.match(/mcp-remote@[\d.]+\d/g))], [MCP_REMOTE_PACKAGE]);
  assert.equal(agentInstructions(address), 'https://home.example/agents.md');
});

test('the docs name every path an agent may reach', async () => {
  const { AGENT_API_PATHS } = await import('../src/lib/caddy/client');
  const doc = readFileSync(path.join(root, '../docs/youeye-api.md'), 'utf8');
  for (const route of AGENT_API_PATHS) assert.ok(doc.includes(`\`${route}\``), route);
});

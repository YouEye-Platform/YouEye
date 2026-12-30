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
import { CERTIFICATE_DOWNLOAD, FINGERPRINT_COMMANDS, TRUST_COMMANDS, TrustBox, systemOf } from '../src/components/keys-access/trust-box';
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
    address, siteName: 'Ann & Bob', certificate: { kind: 'public' }, admin: false, server: { state: 'running' } as AgentAccessData['server'], scopes: ['apps:read'], keyScopes: ['apps:read'],
    keyDays: [90], agents: [], keys: [], apps: [], ...extra,
  };
  return renderToStaticMarkup(createElement(NextIntlClientProvider, { locale, messages, timeZone: 'UTC' },
    createElement(ConnectDialog, { data, onConnected: () => {}, onDetails: () => {}, onClose: () => {} })));
}

const LOCALES = ['en', 'ru', 'es', 'de', 'fr'];
const promptOf = (html: string) => html.match(/<p class="[^"]*whitespace-pre-wrap[^"]*">([^<]*)<\/p>/)?.[1] ?? '';
const OWN: Extract<AgentAccessData['certificate'], { kind: 'own' }> = { kind: 'own', sha256: 'AB:CD:EF', address: '192.0.2.10' };

test('the prompt is enough by itself, in every language', () => {
  for (const locale of LOCALES) {
    const html = dialog(locale);
    const prompt = promptOf(html);
    assert.match(prompt, /Ann &amp; Bob/, `${locale}: the box's name`);
    assert.ok(prompt.includes('https://home.example/agents.md'), `${locale}: the instructions`);
    assert.ok(prompt.includes(address), `${locale}: the address, when the agent can't read them`);
    for (const word of [/curl/, /MCP/, /HTTP/, /OAuth/, /youeye/, /cloud|облак|nube/i]) assert.match(prompt, word, locale);
    assert.doesNotMatch(prompt, /\{|\}/, `${locale}: nothing left to fill in`);
  }
  assert.match(dialog('en'), /Waiting for your agent…/);
  assert.match(dialog('en'), /<details[^>]*><summary[^>]*>Set it up by hand</, 'folded');
});

test('a YouEye Name or Let\'s Encrypt: nothing about certificates, neither in the dialog nor in the prompt', () => {
  const html = dialog('en');
  assert.doesNotMatch(html, /certificate|NODE_USE_SYSTEM_CA|ca-cert/i);
});

test('the box\'s own certificate: the step to trust it comes before the prompt, in every language', () => {
  for (const locale of LOCALES) {
    const html = dialog(locale, { certificate: OWN });
    const step = html.indexOf(CERTIFICATE_DOWNLOAD);
    assert.ok(step > 0 && step < html.indexOf(promptOf(html)), `${locale}: before the prompt`);
    for (const word of ['AB:CD:EF', '192.0.2.10', 'NODE_USE_SYSTEM_CA=1', 'Claude Code', 'Codex', 'Gemini CLI']) assert.ok(html.includes(word), `${locale}: ${word}`);
    assert.match(html, /<details class="group\/trust" open="">/, `${locale}: open for a first agent`);
    // The agent can't read /agents.md before the computer trusts the box, so the prompt says what to do.
    const prompt = promptOf(html);
    assert.ok(prompt.startsWith(promptOf(dialog(locale))), `${locale}: the same prompt first`);
    assert.match(prompt.slice(promptOf(dialog(locale)).length), /NODE_USE_SYSTEM_CA=1/, locale);
    assert.doesNotMatch(html, /\{\w+\}/, `${locale}: nothing left to fill in`);
  }
  assert.match(promptOf(dialog('en', { certificate: OWN })), /certificate error[^]*stop and ask me[^]*Never turn certificate checking off/);
  // Folded for someone who has connected an agent already; no fingerprint and no address when they are not known.
  const later = dialog('en', { certificate: { kind: 'own', sha256: null, address: null }, agents: [agent('a')] });
  assert.match(later, /<details class="group\/trust">/);
  assert.doesNotMatch(later, /fingerprint|DNS server/);
  assert.match(later, /ca-cert/);
});

test('an uploaded certificate: one sentence, and the prompt stops at a certificate error', () => {
  for (const locale of LOCALES) {
    const html = dialog(locale, { certificate: { kind: 'uploaded' } });
    assert.doesNotMatch(html, /ca-cert|group\/trust/, locale);
    assert.ok(html.replaceAll('&quot;', '').includes('NODE_USE_SYSTEM_CA=1'), `${locale}: what Node.js needs once the computer trusts it`);
    assert.ok(promptOf(html).length > promptOf(dialog(locale)).length, locale);
  }
  const html = dialog('en', { certificate: { kind: 'uploaded' } });
  assert.match(html, /Ann &amp; Bob uses a certificate its admin uploaded/);
  assert.match(promptOf(html), /because of the certificate, stop and tell me\. Never turn certificate checking off\./);
});

test('nothing YouEye tells an agent or its person switches certificate checking off', () => {
  const texts = LOCALES.map(locale => JSON.stringify(JSON.parse(readFileSync(path.join(root, 'messages', `${locale}.json`), 'utf8')).agentAccess));
  const off = /NODE_TLS_REJECT_UNAUTHORIZED|--insecure|curl -k\b|sslVerify|strict-ssl/i;
  for (const text of [...texts, ...Object.values(TRUST_COMMANDS), ...Object.values(FINGERPRINT_COMMANDS), claudeDesktopConfig(address, true), readFileSync(path.join(root, '../api/internal/server/agents.md'), 'utf8')]) {
    assert.doesNotMatch(text, off);
  }
});

test('the step opens on the system the page is open on, and its command names the downloaded file', () => {
  assert.equal(systemOf('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36'), 'mac');
  assert.equal(systemOf('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36'), 'linux');
  assert.equal(systemOf('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'), 'windows');
  assert.equal(systemOf('Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36'), 'windows', 'a phone: agents run on a computer');
  assert.equal(systemOf('Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)'), 'windows');
  assert.doesNotMatch(TRUST_COMMANDS.linux, /Downloads/, 'the folder has another name on a desktop in another language');
  const route = readFileSync(path.join(root, 'src/app/api/setup/ca-cert/route.ts'), 'utf8');
  for (const command of [...Object.values(TRUST_COMMANDS), ...Object.values(FINGERPRINT_COMMANDS)]) {
    assert.ok(command.includes('youeye-ca.crt'), command);
    assert.ok(route.includes('filename="youeye-ca.crt"'));
  }
  for (const command of [TRUST_COMMANDS.windows, FINGERPRINT_COMMANDS.windows]) assert.ok(command.includes('$env:USERPROFILE\\Downloads\\youeye-ca.crt'), 'one backslash each');
  assert.doesNotMatch(FINGERPRINT_COMMANDS.linux, /Downloads/);
  const messages = JSON.parse(readFileSync(path.join(root, 'messages/en.json'), 'utf8'));
  const beside = renderToStaticMarkup(createElement(NextIntlClientProvider, { locale: 'en', messages, timeZone: 'UTC' },
    createElement(TrustBox, { certificate: OWN, siteName: 'Ann & Bob', address, startOpen: false })));
  assert.doesNotMatch(beside, /open=""/, 'folded beside a new key');
});

test('Claude Desktop\'s bridge reads the computer\'s certificates on a box with its own', () => {
  assert.deepEqual(JSON.parse(claudeDesktopConfig(address)).mcpServers.youeye, { command: 'npx', args: ['-y', MCP_REMOTE_PACKAGE, address] });
  assert.deepEqual(JSON.parse(claudeDesktopConfig(address, true)).mcpServers.youeye,
    { command: 'npx', args: ['-y', MCP_REMOTE_PACKAGE, address], env: { NODE_USE_SYSTEM_CA: '1' } });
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

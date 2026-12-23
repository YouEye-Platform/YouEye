/**
 * The rules of AI agents' sign-in in YouEye ID (lib/identity/agents.ts) that need no database: which return
 * addresses an agent may register and use, what scopes a person can grant, and the labels shown on the consent page
 * and in Settings.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ADMIN_ONLY_AGENT_SCOPES, OFFERED_AGENT_SCOPES, agentAuthorizationError, agentRedirectAllowed, agentRegistrationSource, agentRedirectMatches, agentReturnAddress, cleanLabel,
  grantableAgentScopes, isAgentClientId, narrowAgentScopes,
} from '../src/lib/identity/agents';

test('an agent registers only addresses on this computer or its own app scheme', () => {
  for (const uri of ['http://127.0.0.1:33418/callback', 'http://localhost/cb', 'http://[::1]:8080/', 'cursor://anysphere.cursor-retrieval/oauth/user-youeye/callback',
    'com.example.app:/oauth2redirect', 'vscode://vscode.github-authentication/did-authenticate']) {
    assert.equal(agentRedirectAllowed(uri), true, uri);
  }
  for (const uri of ['https://evil.example/cb', 'http://evil.example/cb', 'http://127.0.0.1.evil.example/cb', 'javascript:alert(1)',
    'data:text/html,x', 'file:///etc/passwd', 'http://127.0.0.1/cb#frag', 'http://user:pw@127.0.0.1/cb', 'not a url',
    `http://127.0.0.1/${'a'.repeat(2001)}`, 'wss://127.0.0.1/']) {
    assert.equal(agentRedirectAllowed(uri), false, uri);
  }
  // Browsers' own schemes open a web site with the code: someone else's registration would get the person's tokens.
  for (const uri of ['microsoft-edge:https://evil.example/cb', 'microsoft-edge-https://evil.example/cb', 'googlechrome://evil.example/cb',
    'googlechromes://evil.example/cb', 'x-safari-https://evil.example/cb', 'view-source:https://evil.example/cb', 'firefox:https://evil.example/cb',
    'intent://evil.example/cb#Intent;scheme=https;end', 'myagent://cb', 'com.example.app+x:/cb', 'com..app:/cb']) {
    assert.equal(agentRedirectAllowed(uri), false, uri);
  }
});

test('the consent page names where the answer goes', () => {
  assert.deepEqual(agentReturnAddress('http://127.0.0.1:33418/callback'), { kind: 'computer', address: '127.0.0.1:33418' });
  assert.deepEqual(agentReturnAddress('cursor://anysphere.cursor-retrieval/oauth/x/callback'), { kind: 'app', address: 'cursor://anysphere.cursor-retrieval' });
  assert.deepEqual(agentReturnAddress('com.example.app:/oauth2redirect'), { kind: 'app', address: 'com.example.app:' });
});

test('a loopback return address may differ only in its port', () => {
  const registered = ['http://127.0.0.1/callback', 'cursor://x/cb'];
  assert.equal(agentRedirectMatches(registered, 'http://127.0.0.1:50123/callback'), true);
  assert.equal(agentRedirectMatches(registered, 'cursor://x/cb'), true);
  assert.equal(agentRedirectMatches(registered, 'http://127.0.0.1:50123/other'), false);
  assert.equal(agentRedirectMatches(registered, 'http://localhost:50123/callback'), false, 'another loopback name');
  assert.equal(agentRedirectMatches(registered, 'http://127.0.0.1:50123/callback?x=1'), false);
  assert.equal(agentRedirectMatches(registered, 'cursor://y/cb'), false);
  assert.equal(agentRedirectMatches(registered, 'https://127.0.0.1/callback'), false);
});

test('scopes: what is offered, narrowed, and never an admin scope to someone else', () => {
  assert.deepEqual(narrowAgentScopes(['notifications:read', 'apps:read', 'apps:read', 'nonsense'], false), ['apps:read', 'notifications:read']);
  for (const scope of ADMIN_ONLY_AGENT_SCOPES) {
    assert.equal(grantableAgentScopes(false).includes(scope), false);
    assert.deepEqual(narrowAgentScopes([scope], false), []);
  }
  assert.deepEqual(grantableAgentScopes(false), [...OFFERED_AGENT_SCOPES]);
  assert.deepEqual(grantableAgentScopes(true), [...OFFERED_AGENT_SCOPES, 'box:manage'], 'an admin\'s agent is offered Manage the box');
  assert.deepEqual(grantableAgentScopes(true, 'key'), [...OFFERED_AGENT_SCOPES], 'a personal key never is');
  assert.deepEqual(narrowAgentScopes(['box:manage', 'apps:read'], true, 'key'), ['apps:read']);
});

test('labels are one printable line, and client ids have one shape', () => {
  assert.equal(cleanLabel('  Claude\u202e\nCode\u0000 ', 80), 'Claude Code');
  assert.equal(cleanLabel('x'.repeat(100), 60).length, 60);
  assert.equal(cleanLabel(42, 60), '');
  assert.equal(isAgentClientId('youeye-agent-123e4567-e89b-42d3-a456-426614174000'), true);
  assert.equal(isAgentClientId('youeye-control'), false);
  assert.equal(isAgentClientId('youeye-agent-../../x'), false);
});

test('registrations are counted by an IPv4 address or an IPv6 address\'s /64', () => {
  assert.equal(agentRegistrationSource('192.0.2.7'), '192.0.2.7');
  for (const address of ['2001:db8:1:2::5', '2001:0db8:0001:0002:aaaa:bbbb:cccc:dddd', '2001:DB8:1:2:ffff::1']) {
    assert.equal(agentRegistrationSource(address), '2001:db8:1:2::/64', address);
  }
  assert.equal(agentRegistrationSource('fe80::1'), 'fe80:0:0:0::/64');
  assert.equal(agentRegistrationSource('::1'), '0:0:0:0::/64');
  for (const bad of [null, undefined, '', 'host.example', '1::2::3', '1:2:3', '12345::1', '1:2:3:4:5:6:7:8:9']) {
    assert.equal(agentRegistrationSource(bad), null, String(bad));
  }
});

test('a refusal goes back to the agent with its own authorization error code', () => {
  assert.equal(agentAuthorizationError('invalid_target'), 'invalid_target');
  assert.equal(agentAuthorizationError('access_denied'), 'access_denied');
  assert.equal(agentAuthorizationError('invalid_scope'), 'invalid_scope');
  assert.equal(agentAuthorizationError('invalid_client'), 'unauthorized_client');
  assert.equal(agentAuthorizationError('anything else'), 'invalid_request');
});

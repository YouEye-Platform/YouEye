import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

const repoRoot = process.env.CONTROL_PANEL_ROOT || join(import.meta.dirname, '..');

function read(path: string): string {
  return readFileSync(join(repoRoot, path), 'utf8');
}

test('Settings login redirects to SSO on the server when subdomain auth is active', () => {
  const settingsLoginPage = read('src/app/settings/login/page.tsx');

  assert.match(settingsLoginPage, /getAuthModeForRequest\(headerStore\) === 'sso'/);
  assert.match(settingsLoginPage, /redirect\(`\/settings\/api\/auth\/sso\?redirect=\$\{encodeURIComponent\(returnTo\)\}`\)/);
  assert.doesNotMatch(settingsLoginPage, /useEffect/);
  assert.doesNotMatch(settingsLoginPage, /window\.location/);
  assert.doesNotMatch(settingsLoginPage, /redirectingToSSO/);
});

test('Control login shares the server-side SSO auth mode helper', () => {
  const loginPage = read('src/app/login/page.tsx');
  const authModeRoute = read('src/app/api/auth/mode/route.ts');
  const authModeHelper = read('src/lib/auth/mode.ts');

  assert.match(loginPage, /getAuthModeForRequest\(headerStore\) === 'sso'/);
  assert.match(loginPage, /redirect\(`\/api\/auth\/sso\?redirect=\$\{encodeURIComponent\(returnTo\)\}`\)/);
  assert.match(authModeRoute, /getAuthModeForRequest\(request\.headers\)/);
  assert.match(authModeHelper, /isPasswordSignInRequest\(headers\) \|\| !isSSOConfigured\(\)/);
  assert.match(authModeHelper, /isSSOConfigured\(\)/);
});

test('PAM login form no longer performs client-side SSO detection', () => {
  const loginForm = read('src/components/auth/login-form.tsx');

  assert.doesNotMatch(loginForm, /\/mode/);
  assert.doesNotMatch(loginForm, /Redirecting to SSO/);
  assert.doesNotMatch(loginForm, /window\.location\.href/);
  assert.match(loginForm, /settingsFlow \? '\/settings\/api\/auth' : '\/api\/auth'/);
});

test('Control SSO client registers the control-host settings callback (fixes invalid_redirect_uri)', () => {
  const coreClients = read('src/lib/identity/core-clients.ts');

  // The Control Panel host must register BOTH callbacks. The /settings one is
  // what the signed-out control.<domain>/ -> silent settings SSO flow requests;
  // registering only /api/auth/callback caused {"error":"invalid_redirect_uri"}.
  assert.match(coreClients, /\$\{controlExternalUrl\}\/api\/auth\/callback/);
  assert.match(coreClients, /\$\{controlExternalUrl\}\/settings\/api\/auth\/callback/);
  // settingsExternalUrl already points at the /settings base, so it only appends
  // /api/auth/callback — guard against the double-/settings regression.
  assert.match(coreClients, /\$\{settingsExternalUrl\}\/api\/auth\/callback/);
  assert.doesNotMatch(coreClients, /\$\{settingsExternalUrl\}\/settings\/api\/auth\/callback/);
});

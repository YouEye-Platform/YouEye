// Run: node --import tsx --test tests/identity-consent-origin.spec.ts
// YouEye ID's consent answer (POST /application/o/authorize) is taken only from the consent page's own origin.
// The ID cookie is SameSite=lax and every app is same-site with id.<domain>, so an app page could otherwise post
// `decision=approve` with runtime permissions and grant itself consent in the signed-in user's name.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { isSameOriginFormPost } from '../src/lib/identity/same-origin';

const root = process.env.CONTROL_PANEL_ROOT || process.cwd();

function post(headers: Record<string, string>, url = 'http://127.0.0.1:3001/application/o/authorize') {
  return { headers: new Headers(headers), nextUrl: new URL(url) };
}

test('the consent page\'s own origin passes', () => {
  assert.equal(isSameOriginFormPost(post({ origin: 'https://id.example.test', host: 'id.example.test', 'x-forwarded-proto': 'https' })), true);
  assert.equal(isSameOriginFormPost(post({ origin: 'http://127.0.0.1:3001', host: '127.0.0.1:3001' })), true);
});

test('an app\'s page, a missing or null Origin, and a scheme mismatch are refused', () => {
  const id = { host: 'id.example.test', 'x-forwarded-proto': 'https' };
  assert.equal(isSameOriginFormPost(post({ ...id, origin: 'https://notes.example.test' })), false);
  assert.equal(isSameOriginFormPost(post({ ...id, origin: 'https://example.test' })), false);
  assert.equal(isSameOriginFormPost(post({ ...id, origin: 'https://id.example.test.evil.test' })), false);
  assert.equal(isSameOriginFormPost(post({ ...id, origin: 'http://id.example.test' })), false);
  assert.equal(isSameOriginFormPost(post({ ...id, origin: 'null' })), false);
  assert.equal(isSameOriginFormPost(post(id)), false);
  assert.equal(isSameOriginFormPost(post({ origin: 'https://id.example.test', 'x-forwarded-proto': 'https' })), false);
});

test('the consent POST checks the origin before it reads the session, the form or grants anything', () => {
  const source = readFileSync(path.join(root, 'src/app/application/o/authorize/route.ts'), 'utf8');
  const handler = source.slice(source.indexOf('export async function POST('));
  const check = handler.indexOf('isSameOriginFormPost(request)');
  assert.ok(check > 0, 'POST checks the origin');
  for (const later of ['getIdentitySession(request)', 'request.formData()', 'grantPermissions', 'upsertAppConsent(']) {
    assert.ok(handler.indexOf(later) > check, later);
  }
  assert.match(handler.slice(check, check + 200), /status: 403/);
});

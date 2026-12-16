// Run: node --import tsx --test tests/sign-in-long-link.spec.ts
// A signed-out page link longer than sign-in keeps answers 414 with a short page that says so, instead of a sign-in
// that comes back to the home page. 2048 characters of path and query are still kept; API requests keep their 401.
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { MAX_OAUTH_RETURN_LENGTH, safeOAuthReturn } from '../../shared/oauth-transaction';
import { PEER_HEADER, PEER_HEADER_FLAG } from '../src/lib/auth/peer';
import { MAX_SIGN_IN_RETURN_PATH } from '../src/components/market/sign-in-location';

const env = process.env as Record<string, string | undefined>;
const saved = { flag: env[PEER_HEADER_FLAG], url: env.IDENTITY_URL, secret: env.IDENTITY_CLIENT_SECRET };
env[PEER_HEADER_FLAG] = '1';
env.IDENTITY_URL = 'https://id.box.example.test';
env.IDENTITY_CLIENT_SECRET = 'test-secret';
after(() => {
  for (const [key, value] of [[PEER_HEADER_FLAG, saved.flag], ['IDENTITY_URL', saved.url], ['IDENTITY_CLIENT_SECRET', saved.secret]] as const) {
    if (value === undefined) delete env[key]; else env[key] = value;
  }
});

async function signedOut(url: string) {
  const { NextRequest } = await import('next/server');
  const { proxy } = await import('../src/proxy');
  return proxy(new NextRequest(url, { headers: { host: 'control.box.example.test', [PEER_HEADER]: '10.23.221.13' } }));
}

/** A Market "Add to YouEye" link whose path and query are exactly `length` characters. */
function linkOf(length: number): string {
  const base = '/settings/market/add?source=';
  return `https://control.box.example.test${base}${'a'.repeat(length - base.length)}`;
}

test('one limit: the proxy, the sign-in route and the Market shell share 2048', () => {
  assert.equal(MAX_OAUTH_RETURN_LENGTH, 2048);
  assert.equal(MAX_SIGN_IN_RETURN_PATH, MAX_OAUTH_RETURN_LENGTH);
  const kept = new URL(linkOf(2048));
  assert.equal(safeOAuthReturn(`${kept.pathname}${kept.search}`), `${kept.pathname}${kept.search}`);
});

test('2048 characters: sign-in keeps the link as its return path', async () => {
  const answer = await signedOut(linkOf(2048));
  assert.equal(answer.status, 307);
  const location = new URL(answer.headers.get('location')!);
  assert.equal(location.pathname, '/settings/api/auth/sso');
  assert.equal(location.searchParams.get('redirect')!.length, 2048);
});

test('2049 characters: 414 with the short page, no sign-in that would lose the link', async () => {
  const answer = await signedOut(linkOf(2049));
  assert.equal(answer.status, 414);
  assert.equal(answer.headers.get('location'), null);
  assert.match(answer.headers.get('content-type') || '', /text\/html/);
  const page = await answer.text();
  assert.match(page, /This link is too long to keep through sign-in\. Sign in, then open the link again\./);
  // "Try again" signs in (without the link); the page never echoes the link.
  assert.match(page, /href="\/settings\/api\/auth\/sso"/);
  assert.doesNotMatch(page, /aaaaaaaaaaaaaaaa/);
  // A dashboard page too.
  const home = await signedOut(`https://control.box.example.test/${'b'.repeat(2049)}`);
  assert.equal(home.status, 414);
});

test('an API request without a session keeps its 401, whatever its length', async () => {
  const answer = await signedOut(`https://control.box.example.test/api/market/catalog?q=${'c'.repeat(2100)}`);
  assert.equal(answer.status, 401);
});

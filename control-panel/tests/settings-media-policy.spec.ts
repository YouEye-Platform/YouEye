// Run: node --import tsx --test tests/settings-media-policy.spec.ts
// YouEye AI's Test model page, shown in Settings, records a clip and plays the sound or video a model made: the pages
// may use the microphone and play blob: media. The camera, the location and every other source stay off.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { SignJWT } from 'jose';
import { NextRequest } from 'next/server';
import { PEER_HEADER, PEER_HEADER_FLAG } from '../src/lib/auth/peer';

process.env[PEER_HEADER_FLAG] = '1';
process.env.IDENTITY_URL = 'https://id.box.example.test';
process.env.IDENTITY_CLIENT_SECRET = 'test-secret';
process.env.JWT_SECRET = 'test-only-secret-with-at-least-32-characters';

const directives = async (pathname: string) => {
  const { proxy } = await import('../src/proxy');
  const session = await new SignJWT({ sub: 'person' }).setProtectedHeader({ alg: 'HS256' }).setExpirationTime('5m').sign(new TextEncoder().encode(process.env.JWT_SECRET));
  const answer = await proxy(new NextRequest(`https://control.box.example.test${pathname}`, { headers: { host: 'control.box.example.test', cookie: `ye-session=${session}`, [PEER_HEADER]: '10.23.221.13' } }));
  return new Map((answer.headers.get('content-security-policy') ?? '').split(';').map((part) => part.trim().split(' ')).map(([name, ...values]) => [name, values.join(' ')]));
};

test('pages may record from the microphone, and use neither the camera nor the location', () => {
  const config = readFileSync(path.join(import.meta.dirname, '../next.config.ts'), 'utf8');
  assert.deepEqual([...config.matchAll(/'Permissions-Policy', value: '([^']*)'/g)].map((match) => match[1]), ['camera=(), microphone=(self), geolocation=()']);
});

test('Settings plays sound and video a page holds, and loads none from elsewhere', async () => {
  const settings = await directives('/settings/ai/test-model');
  assert.equal(settings.get('media-src'), "'self' blob:");
  assert.equal(settings.get('default-src'), "'self'");
  assert.equal(settings.get('connect-src'), "'self'");
  assert.equal((await directives('/embed/anything')).get('media-src'), undefined, 'embeds keep their own policy');
});

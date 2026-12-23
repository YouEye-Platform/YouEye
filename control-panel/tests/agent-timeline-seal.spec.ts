// The seal keys of AI agents' sign-ins and the timeline key wrapped to them (shared/agent-timeline-seal.ts; YouEye ID
// and the dashboard both use it): a seal key opens only with its agent's secret, a wrapped key only with its seal
// key's private half and for the person and key it was wrapped for, and the mode choices are the ones offered.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import {
  agentTimelineChoice, isSealPublicKey, newSealKey, openSealKey, sealKeyFromPrivate, sealKeyId, sealUnder, storeSealKey,
  timelinePinEpoch, timelineWrapContext, unsealUnder, unwrapWithSealKey, wrapToSealKey,
} from '../../shared/agent-timeline-seal';

test('a seal key is named by its public half and opens only with its secret', () => {
  const key = newSealKey();
  assert.match(key.publicKey, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(key.id, sealKeyId(key.publicKey));
  assert.deepEqual(sealKeyFromPrivate(key.privateKey), key);
  assert.equal(sealKeyFromPrivate('not a key'), null);
  assert.ok(isSealPublicKey(key.publicKey));
  assert.ok(!isSealPublicKey(key.publicKey.slice(1)));
  assert.ok(!isSealPublicKey(42));

  const secret = randomBytes(32).toString('base64url');
  const stored = storeSealKey(key, secret);
  assert.ok(!JSON.stringify(stored).includes(key.privateKey), 'the private half is never stored in clear');
  assert.deepEqual(openSealKey(stored, secret), key);
  assert.equal(openSealKey(stored, randomBytes(32).toString('base64url')), null, 'another secret');
  assert.equal(openSealKey({ ...stored, id: newSealKey().id }, secret), null, 'a stored id that is not its key');
  const swapped = newSealKey();
  assert.equal(openSealKey({ ...stored, sealed: storeSealKey(swapped, secret).sealed }, secret), null, 'another key under the same id');
  assert.equal(openSealKey(null, secret), null);
  assert.equal(unsealUnder(secret, sealUnder(secret, 'hello')), 'hello');
  const sealed = Buffer.from(sealUnder(secret, 'hello'), 'base64url');
  sealed[14] ^= 1;
  assert.equal(unsealUnder(secret, sealed.toString('base64url')), null, 'damaged');
});

test('a wrapped timeline key opens only with its seal key, for its person and key id', () => {
  const key = newSealKey();
  const person = '0b6a4f0e-5a7e-4a55-9f0e-1f2d3c4b5a69';
  const timelineKey = randomBytes(32);
  const context = timelineWrapContext(person, key.id);
  const wrapped = wrapToSealKey(key.publicKey, timelineKey, context);
  assert.match(wrapped, /^[A-Za-z0-9_-]{60,300}$/);
  assert.notEqual(wrapToSealKey(key.publicKey, timelineKey, context), wrapped, 'a new ephemeral key each time');
  const opened = unwrapWithSealKey(key.privateKey, wrapped, context);
  assert.ok(opened && opened.equals(timelineKey));
  // Its own memory, of its own length: Web Crypto reads `.buffer`.
  assert.equal(opened.buffer.byteLength, 32);
  assert.equal(unwrapWithSealKey(newSealKey().privateKey, wrapped, context), null, 'another seal key');
  assert.equal(unwrapWithSealKey(key.privateKey, wrapped, timelineWrapContext('another-person', key.id)), null, 'another person');
  assert.equal(unwrapWithSealKey(key.privateKey, wrapped, timelineWrapContext(person, newSealKey().id)), null, 'another key id');
  const damaged = Buffer.from(wrapped, 'base64url');
  damaged[50] ^= 1;
  assert.equal(unwrapWithSealKey(key.privateKey, damaged.toString('base64url'), context), null, 'damaged');
  assert.equal(unwrapWithSealKey(key.privateKey, 'short', context), null);
  assert.equal(unwrapWithSealKey('not a key', wrapped, context), null);
});

test('the PIN epoch changes with the salt and does not show it', () => {
  const salt = randomBytes(32).toString('base64');
  assert.equal(timelinePinEpoch(salt), timelinePinEpoch(salt));
  assert.notEqual(timelinePinEpoch(salt), timelinePinEpoch(randomBytes(32).toString('base64')));
  assert.ok(!timelinePinEpoch(salt).includes(salt.slice(0, 8)));
});

test('only the offered modes and lifetimes are a choice', () => {
  assert.deepEqual(agentTimelineChoice('once', '5'), { mode: 'once', hours: null });
  assert.deepEqual(agentTimelineChoice('always', undefined), { mode: 'always', hours: null });
  for (const hours of [1, 24, 168, 720]) assert.deepEqual(agentTimelineChoice('expires', String(hours)), { mode: 'expires', hours });
  assert.equal(agentTimelineChoice('expires', '5'), null);
  assert.equal(agentTimelineChoice('expires', undefined), null);
  assert.equal(agentTimelineChoice('expires', '24.0x'), null);
  assert.equal(agentTimelineChoice('forever', 24), null);
});

/**
 * Compare a secret a request carries with the stored one in constant time: the deploy secret, the UI bridge
 * token, any shared service token. `===` returns at the first differing character, so the time it takes tells a
 * caller how much of its guess was right.
 *
 * Both sides are hashed first, so the comparison runs over equal-length buffers whatever the lengths and leaks no
 * length either. A missing or empty stored secret never matches (fails closed), nor does a missing provided one.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();

export function secretEquals(provided: string | null | undefined, expected: string | null | undefined): boolean {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !provided || !expected) return false;
  return timingSafeEqual(digest(provided), digest(expected));
}

// Run: node --import tsx --test tests/identity-grant-invalidated-name.spec.ts
// A grant whose session or admission changed while it was issued is refused as invalid_grant (the token route) or
// with a redirect (the authorize route). The error is thrown in YouEye ID; a call that crosses its internal API keeps
// only the error's name, so the routes know it by name, not by its class.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { IdentityGrantInvalidated, isIdentityGrantInvalidated } from '../src/lib/identity/store';
import { errorFromWire, errorToWire } from '../src/lib/identity/internal-api';

test('IdentityGrantInvalidated is known by its name, also after the internal API', () => {
  const thrown = new IdentityGrantInvalidated('Session or application admission changed during grant issuance');
  assert.equal(thrown.name, 'IdentityGrantInvalidated');
  assert.equal(isIdentityGrantInvalidated(thrown), true);
  const arrived = errorFromWire(JSON.parse(JSON.stringify(errorToWire(thrown))));
  assert.equal(arrived instanceof IdentityGrantInvalidated, false, 'the class does not cross');
  assert.equal(isIdentityGrantInvalidated(arrived), true);
  assert.equal(isIdentityGrantInvalidated(new Error('another')), false);
  assert.equal(isIdentityGrantInvalidated({ name: 'IdentityGrantInvalidated' }), false, 'only an error');
});

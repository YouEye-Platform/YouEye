import assert from 'node:assert/strict';
import test from 'node:test';
import { uninstallRemovals } from '../src/lib/market/uninstall-removals';

// The uninstall dialog's "Will be removed" lists only what this uninstall touches.
test('an app without YouEye sign-in never lists a sign-in, whatever is removed', () => {
  assert.deepEqual(uninstallRemovals({ supportsSSO: false }, 'keep'), ['services', 'link', 'homeName']);
  assert.deepEqual(uninstallRemovals({ supportsSSO: false }, 'delete'), ['services', 'link', 'homeName', 'database', 'files']);
  assert.deepEqual(uninstallRemovals({}, 'delete'), ['services', 'link', 'homeName', 'database', 'files']);
});

test('an app with YouEye sign-in lists it; its database and files only when its data goes too', () => {
  assert.deepEqual(uninstallRemovals({ supportsSSO: true }, 'keep'), ['services', 'link', 'signIn', 'homeName']);
  assert.deepEqual(uninstallRemovals({ supportsSSO: true }, 'delete'), ['services', 'link', 'signIn', 'homeName', 'database', 'files']);
});

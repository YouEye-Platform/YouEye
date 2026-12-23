// Run: node --import tsx --test tests/names-csrf-path.spec.ts
// The Names steps get their CSRF token from the Control Panel wherever they run: in setup at /api/auth/csrf, in
// Settings (the main address, where the dashboard answers /api/auth/*) at /settings/api/auth/csrf.
import assert from 'node:assert/strict';
import test from 'node:test';
import { namesCsrfPath } from '../src/lib/youeye-names/csrf-path';

test('the Names CSRF token comes from the Control Panel in setup and in Settings', () => {
  assert.equal(namesCsrfPath('/setup'), '/api/auth/csrf');
  assert.equal(namesCsrfPath('/'), '/api/auth/csrf');
  assert.equal(namesCsrfPath(''), '/api/auth/csrf');
  assert.equal(namesCsrfPath('/settings'), '/settings/api/auth/csrf');
  assert.equal(namesCsrfPath('/settings/network'), '/settings/api/auth/csrf');
  assert.equal(namesCsrfPath('/settingsx'), '/api/auth/csrf');
  assert.equal(namesCsrfPath(), '/api/auth/csrf', 'no window: the setup address');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { safeLoginReturnTo, selectLoginReturnTo } from '../src/lib/identity/login-return';

const fallback = 'https://auth.example.test/';
const allowed = ['https://auth.example.test', 'https://example.test', 'https://notes.example.test'];

test('login resumes at registered appliance origins', () => {
  assert.equal(safeLoginReturnTo('https://auth.example.test/application/o/authorize?client_id=youeye-ui', fallback, allowed),
    'https://auth.example.test/application/o/authorize?client_id=youeye-ui');
  assert.equal(safeLoginReturnTo('https://notes.example.test/private', fallback, allowed), 'https://notes.example.test/private');
});

test('login preserves a valid query when the submitted return is missing or rejected', () => {
  const dashboard = 'https://example.test/';
  const authorize = 'https://auth.example.test/application/o/authorize?client_id=youeye-ui&state=example';
  for (const value of [null, '', 'https://evil.test/', '//evil.test/', 'https://auth.example.test/#fragment']) {
    assert.equal(selectLoginReturnTo(value, authorize, dashboard, allowed), authorize);
  }
  assert.equal(selectLoginReturnTo('https://notes.example.test/private', authorize, dashboard, allowed), 'https://notes.example.test/private');
});

test('missing or rejected form and query destinations fall back to the dashboard', () => {
  const dashboard = 'https://example.test/';
  const rejected = [null, '', 'https://evil.test/', 'https://example.test.evil.test/',
    'https://evil.test@example.test/', 'http://example.test/', '//example.test/',
    '/application/o/authorize', 'javascript:alert(1)', 'https://example.test/#fragment'];
  for (const form of rejected) for (const query of rejected) {
    assert.equal(selectLoginReturnTo(form, query, dashboard, allowed), dashboard);
  }
});

test('login rejects outside, deceptive, insecure and malformed returns', () => {
  for (const value of [
    'https://example.com/collect', 'https://auth.example.test.example.com/',
    'https://auth.example.test@evil.test/', 'http://auth.example.test/',
    '//example.com/', 'javascript:alert(1)', 'https://auth.example.test/#fragment',
    'https://user:pass@auth.example.test/',
  ]) assert.equal(safeLoginReturnTo(value, fallback, allowed), fallback, value);
});

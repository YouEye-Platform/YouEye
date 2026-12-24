/**
 * Settings → Keys and access → Drive passwords (src/components/keys-access/drive-passwords-section.tsx): a refused
 * change says why, a removal the list no longer matches reloads it, and the Remove dialog is in the page's language.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createTranslator } from 'next-intl';
import { driveRequest, makeFailedText, revokeFailure } from '../src/components/keys-access/drive-passwords-section';

const ROOT = join(import.meta.dirname, '..');
const LANGUAGES = ['en', 'de', 'es', 'fr', 'ru'];
const messages = (locale: string) => JSON.parse(readFileSync(join(ROOT, 'messages', `${locale}.json`), 'utf8'));
const t = createTranslator({ locale: 'en', messages: messages('en'), namespace: 'driveAccess' }) as
  unknown as (key: string, values?: Record<string, string>) => string;
const why = createTranslator({ locale: 'en', messages: messages('en'), namespace: 'driveRefusals' }) as
  unknown as (key: string) => string;
const source = readFileSync(join(ROOT, 'src/components/keys-access/drive-passwords-section.tsx'), 'utf8');

/** The failure driveRequest throws when the Control Panel answers `status` with `body`. */
async function failureOf(method: 'POST' | 'DELETE', status: number, body: unknown): Promise<unknown> {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input) === '/settings/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    return typeof body === 'string' ? new Response(body, { status }) : Response.json(body, { status });
  }) as typeof fetch;
  try {
    await driveRequest(method === 'POST' ? '' : '/d1', method, method === 'POST' ? { name: 'Laptop' } : undefined);
  } catch (error) {
    return error;
  } finally {
    globalThis.fetch = original;
  }
  assert.fail('the refusal was not thrown');
}

test('a new password Drive refuses says why: the 51st device is told to remove one, not to try again', async () => {
  const full = await failureOf('POST', 409, { code: 'password_limit', error: 'remove a device password before you make another' });
  assert.equal(makeFailedText(full, t, why), `Couldn't make the password. ${why('password_limit')}`);
  assert.doesNotMatch(makeFailedText(full, t, why), /Try again/);
  assert.equal(makeFailedText(await failureOf('POST', 503, { code: 'not_running', error: 'Drive is not running' }), t, why), t('starting'));
  assert.equal(makeFailedText(await failureOf('POST', 502, '<html>Bad gateway</html>'), t, why), t('makeFailed'));
  assert.equal(makeFailedText(new TypeError('Failed to fetch'), t, why), t('makeFailed'));
  // A reason in English alone (an older Drive, or one no page has words for) is not shown.
  assert.equal(makeFailedText(await failureOf('POST', 409, { error: 'remove a device password' }), t, why), t('makeFailed'));
  assert.equal(makeFailedText(await failureOf('POST', 409, { code: 'new_one', error: 'something new' }), t, why), t('makeFailed'));
});

test('a Remove answering 404 (removed in another tab) or 500 (out of use but not saved) reloads the list', async () => {
  const after = async (status: number, body: object) => revokeFailure(await failureOf('DELETE', status, body), t, why);
  assert.deepEqual(await after(404, { code: 'no_such_password', error: 'no such device password' }), { reload: true, error: '' });
  // Out of use, but not saved: never "couldn't remove".
  assert.deepEqual(await after(502, { code: 'not_saved', error: 'the device store could not be saved' }), { reload: true, error: why('not_saved') });
  assert.deepEqual(await after(502, { error: 'smbpasswd is read-only' }), { reload: true, error: t('revokeFailed') });
  assert.deepEqual(await after(503, { code: 'not_running', error: 'Drive is not running' }),
    { reload: false, error: `Couldn't remove the password. ${why('not_running')}` });
  assert.deepEqual(revokeFailure(new TypeError('Failed to fetch'), t, why), { reload: false, error: t('revokeFailed') });
  // The page does what it says: the reload, and the message.
  assert.match(source, /catch \(failure\) \{\s*const outcome = revokeFailure\(failure, t, why\);\s*setRevoking\(null\);\s*setError\(outcome\.error\);\s*if \(outcome\.reload\) await load\(\);/);
  assert.match(source, /catch \(failure\) \{\s*setError\(makeFailedText\(failure, t, why\)\);/);
});

test('the Remove dialog\'s Cancel is in the page\'s language', () => {
  const dialog = source.slice(source.indexOf('<ConfirmDialog'), source.indexOf('/>', source.indexOf('<ConfirmDialog')));
  assert.match(dialog, /cancelLabel=\{t\("cancel"\)\}/);
  for (const locale of LANGUAGES) assert.equal(typeof messages(locale).driveAccess.cancel, 'string', locale);
});

test('every language words the failures with the same placeholders', () => {
  const holes = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();
  const english = messages('en').driveAccess as Record<string, string>;
  for (const key of ['makeFailed', 'makeFailedReason', 'revokeFailed', 'revokeFailedReason']) {
    for (const locale of LANGUAGES) {
      const text = messages(locale).driveAccess[key];
      assert.equal(typeof text, 'string', `${locale}.${key}`);
      assert.deepEqual(holes(text), holes(english[key]), `${locale}.${key}`);
      if (locale !== 'en') assert.notEqual(text, english[key], `${locale}.${key} is translated`);
    }
  }
});

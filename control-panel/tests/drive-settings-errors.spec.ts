/**
 * Settings → Drive (src/components/settings-shell/drive-client.tsx): a change the server refuses says why, in the
 * words of what was being done, never only "That couldn't be saved".
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createTranslator } from 'next-intl';
import { changeFailedText, driveChange } from '../src/components/settings-shell/drive-client';

const ROOT = join(import.meta.dirname, '..');
const LANGUAGES = ['en', 'de', 'es', 'fr', 'ru'];
const messages = (locale: string) => JSON.parse(readFileSync(join(ROOT, 'messages', `${locale}.json`), 'utf8'));
const translator = (locale: string, namespace = 'driveAdmin') => createTranslator({ locale, messages: messages(locale), namespace }) as
  unknown as (key: string, values?: Record<string, string>) => string;

/** fetch as the Control Panel answers: the CSRF token, then `answer` for the change. */
function answering(status: number, body: unknown) {
  const original = globalThis.fetch;
  const asked: Array<{ url: string; method: string }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    asked.push({ url, method: init?.method ?? 'GET' });
    if (url === '/settings/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    return typeof body === 'string' ? new Response(body, { status }) : Response.json(body, { status });
  }) as typeof fetch;
  return { asked, restore: () => { globalThis.fetch = original; } };
}

test('a refused delete of a kept Home says why, worded for a delete', async () => {
  const server = answering(409, { code: 'still_in_use', error: 'Drive still serves this Home. Try again in a minute' });
  let failure: unknown;
  try {
    await driveChange('/homes/p1', 'DELETE');
  } catch (error) {
    failure = error;
  } finally {
    server.restore();
  }
  assert.ok(failure, 'the refusal is thrown');
  assert.deepEqual(server.asked.at(-1), { url: '/settings/api/drive/homes/p1', method: 'DELETE' });
  const [t, why] = [translator('en'), translator('en', 'driveRefusals')];
  const text = changeFailedText({ kind: 'deleteHome', person: 'p1', name: 'Ann' }, failure, t, why);
  assert.equal(text, `Ann's Home couldn't be deleted. ${why('still_in_use')}`);
  assert.doesNotMatch(text, /couldn't be saved/);
  // Without a reason (a proxy's page, a dropped connection): still worded for the delete.
  const plain = answering(502, '<html>Bad gateway</html>');
  let bare: unknown;
  try { await driveChange('/homes/p1', 'DELETE'); } catch (error) { bare = error; } finally { plain.restore(); }
  assert.equal(changeFailedText({ kind: 'deleteHome', person: 'p1', name: 'Ann' }, bare, t, why), "Ann's Home couldn't be deleted. Try again.");
  assert.equal(changeFailedText({ kind: 'deleteHome', person: 'p1', name: 'Ann' }, new TypeError('Failed to fetch'), t, why),
    "Ann's Home couldn't be deleted. Try again.");
});

test('a refused save says why too', async () => {
  const server = answering(409, { code: 'limit_refused', error: 'quota below usage' });
  let failure: unknown;
  try { await driveChange('/homes/p1', 'PATCH', { limitBytes: 1 }); } catch (error) { failure = error; } finally { server.restore(); }
  const [t, why] = [translator('en'), translator('en', 'driveRefusals')];
  assert.equal(changeFailedText({ kind: 'limit', person: 'p1', name: 'Ann', value: 1, used: 5 }, failure, t, why),
    `That couldn't be saved. ${why('limit_refused')}`);
  assert.equal(changeFailedText({ kind: 'deleteBackup', person: 'p1', name: 'Ann' }, failure, t, why),
    `Ann's Time Machine backups couldn't be deleted. ${why('limit_refused')}`);
  assert.equal(changeFailedText({ kind: 'default', value: null }, new Error('network'), t, why), "That couldn't be saved. Try again.");
});

test('the page shows that text for every failed change', () => {
  const source = readFileSync(join(ROOT, 'src/components/settings-shell/drive-client.tsx'), 'utf8');
  assert.match(source, /catch \(failure\) \{\s*setError\(changeFailedText\(editing, failure, t, why\)\);/);
});

test('every language words the failures with the same placeholders', () => {
  const holes = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();
  const english = messages('en').driveAdmin as Record<string, string>;
  for (const key of ['saveFailed', 'saveFailedReason', 'deleteFailed', 'deleteFailedReason', 'backupDeleteFailed', 'backupDeleteFailedReason']) {
    for (const locale of LANGUAGES) {
      const text = messages(locale).driveAdmin[key];
      assert.equal(typeof text, 'string', `${locale}.${key}`);
      assert.deepEqual(holes(text), holes(english[key]), `${locale}.${key}`);
      if (locale !== 'en') assert.notEqual(text, english[key], `${locale}.${key} is translated`);
    }
  }
});

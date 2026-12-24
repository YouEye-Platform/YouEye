// Run: node --import tsx --test tests/drive-refusals.spec.ts
// Drive's refusals in the person's language: Drive and the Control Panel send a code beside the English reason, and
// the pages say it from the message files; a code nobody has words for never shows its English.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createTranslator } from 'next-intl';
import { makeFailedText, revokeFailure } from '../src/components/keys-access/drive-passwords-section';
import { changeFailedText } from '../src/components/settings-shell/drive-client';
import { DRIVE_REFUSALS, driveChangeFailed } from '../src/lib/drive/refusals';
import { DriveRefusedError, DriveUnavailableError } from '../src/lib/drive/client';
import { HomeRefusedError } from '../src/lib/drive/homes';
import { driveErrorResponse } from '../src/lib/drive/http';
import { DriveRequestError, withLibraryFolder } from '../src/lib/drive/service';

const ROOT = join(import.meta.dirname, '..');
const messages = (locale: string) => JSON.parse(readFileSync(join(ROOT, 'messages', `${locale}.json`), 'utf8'));
type Words = (key: string, values?: Record<string, string>) => string;
const words = (locale: string, namespace: string) => createTranslator({ locale, messages: messages(locale), namespace }) as unknown as Words;
/** Names that stay as they are in every language. */
const latin = (text: string) => text.replace(/\bDrive\b|\bHome\b|Time Machine|Anna/g, '').match(/[A-Za-z]+/g) ?? [];

test('every refusal is said in Russian, on every page that can show it, with no English in it', async () => {
  const [access, admin, versions, why] = ['driveAccess', 'driveAdmin', 'driveAdmin.versions', 'driveRefusals'].map(name => words('ru', name));
  for (const code of [...DRIVE_REFUSALS, 'a_later_one']) {
    const failure = await driveChangeFailed(Response.json({ code, error: 'the English reason' }, { status: 409 }));
    const texts = [
      makeFailedText(failure, access, why), revokeFailure(failure, access, why).error,
      changeFailedText({ kind: 'default', value: null }, failure, admin, why),
      changeFailedText({ kind: 'deleteHome', person: 'p1', name: 'Anna' }, failure, admin, why),
      changeFailedText({ kind: 'deleteBackup', person: 'p1', name: 'Anna' }, failure, admin, why),
    ];
    for (const text of texts) assert.deepEqual(latin(text), [], `${code}: ${text}`);
    const known = (DRIVE_REFUSALS as readonly string[]).includes(code);
    if (known) assert.ok(texts.every(text => text.includes(why(code))), code);
    else assert.deepEqual(texts, [access('makeFailed'), access('revokeFailed'), admin('saveFailed'),
      admin('deleteFailed', { name: 'Anna' }), admin('backupDeleteFailed', { name: 'Anna' })]);
  }
  assert.deepEqual(latin(versions('failedReason', { name: '', reason: why('storage_refused') })), []);
});

test('every language has its own sentence for each code, and no others', () => {
  const english = messages('en').driveRefusals as Record<string, string>;
  for (const locale of ['en', 'ru', 'es', 'de', 'fr']) {
    const own = messages(locale).driveRefusals as Record<string, string>;
    assert.deepEqual(Object.keys(own).sort(), [...DRIVE_REFUSALS].sort(), locale);
    for (const code of DRIVE_REFUSALS) {
      assert.match(own[code], /^\p{Lu}.*\.$/su, `${locale}.${code} is a sentence`);
      if (locale !== 'en') assert.notEqual(own[code], english[code], `${locale}.${code} is translated`);
    }
  }
});

test('the Control Panel passes the code on beside the reason', async () => {
  const answer = async (error: Error) => {
    const response = driveErrorResponse(error);
    return { status: response.status, ...await response.json() };
  };
  assert.deepEqual(await answer(new DriveRefusedError('remove one', 409, 'password_limit')), { status: 409, error: 'remove one', code: 'password_limit' });
  assert.deepEqual(await answer(new DriveRefusedError('not saved', 500, 'not_saved')), { status: 502, error: 'not saved', code: 'not_saved' });
  assert.deepEqual(await answer(new DriveRequestError('Send members or level', 400)), { status: 400, error: 'Send members or level' });
  assert.deepEqual(await answer(new DriveUnavailableError()), { status: 503, error: 'Drive is not running yet. Try again in a minute', code: 'not_running' });
  assert.equal(new HomeRefusedError('busy', 'still_in_use').code, 'still_in_use');
});

test('what the Control Panel refuses itself has a code too', async () => {
  const code = async (work: () => unknown) => {
    try { await work(); } catch (error) { return (error as DriveRequestError).code; }
    assert.fail('not refused');
  };
  const settings = { shared: {}, folders: {}, time_machine: { enabled: true, limit_bytes: 10e9 } } as never;
  assert.equal(await code(() => withLibraryFolder(settings, 'gone', { level: 'view' }, { folders: {}, people: [] })), 'no_such_folder');
  assert.equal(await code(() => withLibraryFolder(settings, 'music', { members: ['a0000000-0000-4000-8000-000000000001'] },
    { folders: { music: { space: 'media' } }, people: [] })), 'no_such_person');
});

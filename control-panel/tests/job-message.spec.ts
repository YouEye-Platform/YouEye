/** The one line a failed job may show a person (`youeye-message: `). */
import assert from 'node:assert/strict';
import test from 'node:test';
import { jobFailedMessage, jobMessage, jobSecrets } from '../src/lib/market/job-message';

const say = (stdout: string, stderr = '', secrets: string[] = []) => jobMessage({ stdout, stderr }, secrets);

test('the last line with the mark counts, on either stream; everything else is not shown', () => {
  assert.equal(say('youeye-message: first\nnoise\nyoueye-message: The disk is full\nmore'), 'The disk is full');
  assert.equal(say('x', 'youeye-message: From the error stream\r\n'), 'From the error stream');
  assert.equal(say('nothing here'), undefined);
  assert.equal(say('  youeye-message: not at the start'), undefined);
  assert.equal(say('youeye-message:   '), undefined);
});

test('at most 200 characters, without control characters or colours', () => {
  assert.equal(say(`youeye-message: ${'é'.repeat(300)}`), 'é'.repeat(200));
  assert.equal(say('youeye-message: \u001b[31mRed\u001b[0m\u0007 and\t\u202eback'), 'Red and back');
});

test('a line with a secret is dropped as a whole, also when characters are hidden in it', () => {
  assert.equal(say('youeye-message: pw hunter2-hunter2', '', ['hunter2-hunter2']), undefined);
  assert.equal(say('youeye-message: pw \u001b[1mhunter2-hunter2', '', ['hunter2-hunter2']), undefined);
  assert.equal(say('youeye-message: The page is full', '', ['page']), 'The page is full');
});

test('the secrets of a job are the values it gets from secrets and credentials', () => {
  const ctx = { secret: { admin: 'generated-admin-value', pin: '1234' }, input: { token: 'typed-token-value', region: 'eu-central-one' },
    database: { url: 'postgresql://demo:p%40ssword-value@db/demo', password: 'p@ssword-value' } } as never;
  const inputs = [{ name: 'token', secret: true }, { name: 'region' }] as never;
  const found = jobSecrets({ inputs }, { environment: { A: '${secret.admin}', B: '${secret.pin}', C: 'x-${input.token}', D: '${input.region}' },
    command: ['run', '${database.url}'] }, ctx);
  assert.deepEqual(new Set(found), new Set(['generated-admin-value', 'typed-token-value', 'postgresql://demo:p%40ssword-value@db/demo',
    'p%40ssword-value', 'p@ssword-value']));
});

test('the sentence', () => {
  assert.equal(jobFailedMessage('page', 'It is full'), 'The job page failed: It is full');
  assert.equal(jobFailedMessage('page'), 'The job page failed');
});

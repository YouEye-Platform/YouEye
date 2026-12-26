/**
 * New in Drive: which kinds of file it offers (those an app of the box saves; plain text is Drive's own), the name it
 * suggests, what opens the new file, and what someone is told where no office app is. The menu and the keyboard are in
 * drive-new-sidebar.browser.mjs.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { Me, Opener, Openers } from '../drive-web/src/api';
import { freeName, KINDS, newChoice, newChoices } from '../drive-web/src/documents';
import { catalogs } from '../drive-web/src/i18n';

const app = (id: string, types: Record<string, boolean>, ready = true): Opener =>
  ({ app: id, name: id, ready, types: Object.fromEntries(Object.entries(types).map(([type, write]) => [type, { write }])) });
const box = (apps: Opener[], defaults: Record<string, string> = {}): Openers => ({ apps, defaults });
const who = (admin: boolean) => ({ person: { id: 'p1', username: 'anna', name: 'Anna', admin } }) as Pick<Me, 'person'>;
const office = app('office', { docx: true, xlsx: true, pptx: true, pdf: true });
const writer = app('writer', { docx: true, odt: true });
const reader = app('reader', { docx: false, svg: false });
const draw = app('draw', { drawio: true });

test('a kind is offered where an app saves it, in the order of the menu; text always', () => {
  assert.deepEqual(newChoices(box([office]), who(true)), { kinds: ['txt', 'docx', 'xlsx', 'pptx'], starting: undefined, market: false });
  assert.deepEqual(newChoices(box([draw, writer]), who(true)).kinds, ['txt', 'docx', 'drawio']);
  // An app that only shows a type can't make one.
  assert.deepEqual(newChoices(box([reader]), who(false)).kinds, ['txt']);
  assert.deepEqual(newChoices(null, who(true)), { kinds: ['txt'], starting: undefined, market: false }, 'not known yet: nothing is claimed');
});

test('no office app: an admin is told where they are, nobody else; not while an app is still starting', () => {
  for (const apps of [[], [draw], [reader]]) {
    assert.equal(newChoices(box(apps), who(true)).market, true);
    assert.equal(newChoices(box(apps), who(false)).market, false);
  }
  const starting = app('office', {}, false);
  const said = newChoices(box([starting, draw]), who(true));
  assert.deepEqual([said.starting?.app, said.market, said.kinds], ['office', false, ['txt', 'drawio']]);
});

test('a new file opens in the person\'s app when that saves it, in the only one that does, else after a question', () => {
  assert.deepEqual(newChoice(box([office, reader]), 'Document.docx'), { app: 'office' });
  assert.deepEqual(newChoice(box([office, writer]), 'Document.docx'), { ask: [office, writer] });
  assert.deepEqual(newChoice(box([office, writer], { docx: 'writer' }), 'Document.docx'), { app: 'writer' });
  // Their app for the type only shows it, or is gone, or they want to be asked.
  assert.deepEqual(newChoice(box([office, reader], { docx: 'reader' }), 'Document.docx'), { app: 'office' });
  assert.deepEqual(newChoice(box([office, writer], { docx: 'gone' }), 'Document.docx'), { ask: [office, writer] });
  assert.deepEqual(newChoice(box([office, writer], { docx: 'ask' }), 'Document.docx'), { ask: [office, writer] });
  assert.equal(newChoice(box([reader]), 'Document.docx'), null);
});

test('the suggested name is the next free one, as a computer compares names', () => {
  assert.equal(freeName('Document', 'docx', []), 'Document.docx');
  assert.equal(freeName('Document', 'docx', ['document.DOCX', 'Document 3.docx']), 'Document 2.docx');
  assert.equal(freeName('Document', 'docx', ['Document.docx', 'Document 2.docx']), 'Document 3.docx');
  assert.equal(freeName('Présentation', 'pptx', ['Pre\u0301sentation.pptx']), 'Présentation 2.pptx');
  assert.equal(freeName('New folder', '', ['New folder', 'New folder.txt']), 'New folder 2');
});

test('every kind has its name in each language, the ones Drive\'s server makes', () => {
  for (const [language, words] of Object.entries(catalogs)) {
    const names = words.newKinds as unknown as Record<string, string>;
    assert.deepEqual(Object.keys(names).sort(), [...KINDS].sort(), language);
    // Two alike would suggest the same name for different kinds.
    assert.equal(new Set(Object.values(names)).size, KINDS.length, language);
  }
  const server = readFileSync(join(import.meta.dirname, '../../api/internal/blank/blank.go'), 'utf8');
  const made = server.match(/func Types\(\) \[\]string \{ return \[\]string\{(.*?)\}/)![1];
  assert.deepEqual(made.match(/\w+/g), [...KINDS]);
});

/**
 * Drive's own text editor writes a file the way it was: its letters' encoding, the mark at its start and the ends of its
 * lines stay, a letter the old encoding lacks is found before anything is written, and a save never lands over someone
 * else's version (textfile.ts; api/internal/drive/open_save.go refuses that too).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { DriveError } from '../drive-web/src/api';
import {
  editable, encoded, encodingChoices, fieldText, missingLetter, readText, TextSaver, withLineEnds, type SaverIO, type TextFile,
} from '../drive-web/src/textfile';

const bytes = (...list: number[]) => Uint8Array.from(list);
const utf8 = (text: string) => new TextEncoder().encode(text);
const write = (file: TextFile, field: string) => encoded(withLineEnds(field, file.text), file.encoding, file.mark);
/** A file opened, one word added at its end, and saved. */
const edited = (content: Uint8Array, language = 'en', added = '!') => {
  const file = readText(content, language);
  assert.ok(editable(content, file.encoding));
  assert.deepEqual(write(file, fieldText(file.text)), Uint8Array.from(content), 'unchanged text is the same bytes');
  return { file, bytes: write(file, fieldText(file.text) + added) };
};

test('UTF-8 without a mark stays without one, with a mark keeps it', () => {
  assert.deepEqual(edited(utf8('Größe\n')).bytes, utf8('Größe\n!'));
  const marked = bytes(0xef, 0xbb, 0xbf, ...utf8('Größe'));
  const { file, bytes: saved } = edited(marked);
  assert.deepEqual([file.text, file.encoding, file.mark], ['Größe', 'utf-8', true]);
  assert.deepEqual(saved, bytes(0xef, 0xbb, 0xbf, ...utf8('Größe!')));
  assert.deepEqual(edited(bytes()).bytes, utf8('!'));
});

test('UTF-16 keeps its mark and the order of its bytes, letters beyond the first plane too', () => {
  assert.deepEqual(edited(bytes(0xff, 0xfe, 0x41, 0x00, 0x3d, 0xd8, 0x00, 0xde)).bytes, bytes(0xff, 0xfe, 0x41, 0x00, 0x3d, 0xd8, 0x00, 0xde, 0x21, 0x00));
  assert.deepEqual(edited(bytes(0xfe, 0xff, 0x04, 0x16)).bytes, bytes(0xfe, 0xff, 0x04, 0x16, 0x00, 0x21));
});

test('old Windows letters stay those: Russian in windows-1251, others in windows-1252', () => {
  const privet = bytes(0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2);
  const { file, bytes: saved } = edited(privet, 'ru', ' ё');
  assert.deepEqual([file.text, file.encoding, file.mark], ['Привет', 'windows-1251', false]);
  assert.deepEqual(saved, bytes(...privet, 0x20, 0xb8));
  assert.deepEqual(edited(bytes(0x47, 0x72, 0xf6, 0xdf, 0x65), 'de', ' 5 €').bytes, bytes(0x47, 0x72, 0xf6, 0xdf, 0x65, 0x20, 0x35, 0x20, 0x80));
});

test('a letter the file\'s encoding lacks is named before anything is written; UTF-8 has them all', () => {
  assert.equal(missingLetter('Привет 😀, 你', 'windows-1251'), '😀');
  assert.equal(missingLetter('Привет', 'windows-1251'), '');
  assert.equal(missingLetter('Привет', 'windows-1252'), 'П');
  for (const encoding of ['utf-8', 'utf-16le', 'utf-16be'] as const) assert.equal(missingLetter('Привет 😀', encoding), '');
});

test('line ends stay: Windows\', Unix\'s, and each line\'s own in a file that mixes them', () => {
  assert.equal(fieldText('a\r\nb\rc\n'), 'a\nb\nc\n');
  assert.equal(withLineEnds('a\nb\nc\n', 'a\r\nb\r\n'), 'a\r\nb\r\nc\r\n');
  assert.equal(withLineEnds('a\nx\nb', 'a\nb'), 'a\nx\nb');
  assert.equal(withLineEnds('a\nb', 'a'), 'a\nb');
  assert.equal(withLineEnds('a\nb\n', 'a\rb'), 'a\rb\r');
  // Mixed: only the changed line gets the usual end.
  assert.equal(withLineEnds('one\ntwo!\nthree\nfour\n', 'one\r\ntwo\nthree\r\nfour\r\n'), 'one\r\ntwo!\r\nthree\r\nfour\r\n');
  assert.equal(withLineEnds('zero\none\ntwo\nthree', 'one\r\ntwo\nthree'), 'zero\none\r\ntwo\nthree');
  assert.equal(withLineEnds('one\nthree', 'one\r\ntwo\nthree'), 'one\r\nthree');
  // A lone \r before an empty line that ends in \n: they don't become one end.
  assert.equal(withLineEnds('\na\n\n', '\na\r'), '\na\r\n\n');
  // Whatever is typed over whatever mix: the file opens again as the text that was saved.
  const texts = (parts: string[], length: number): string[] => length ? texts(parts, length - 1).flatMap(text => ['', ...parts].map(part => text + part)) : [''];
  const fields = [...new Set(texts(['a', '\n'], 4))];
  for (const original of new Set(texts(['a', '\n', '\r', '\r\n'], 4))) {
    for (const field of fields) assert.equal(fieldText(withLineEnds(field, original)), field, JSON.stringify([field, original]));
  }
});

test('what is no text in its encoding can\'t be edited, and how to read it is asked only where it matters', () => {
  assert.equal(editable(bytes(0xff, 0xfe, 0x41, 0x00, 0x42), 'utf-16le'), false, 'half a letter at the end');
  assert.equal(editable(bytes(0xff, 0xfe, 0x00, 0xd8), 'utf-16le'), false, 'half of a pair');
  assert.equal(editable(bytes(0xcf, 0xf0), 'utf-8'), false);
  assert.deepEqual(encodingChoices(bytes(0xcf, 0xf0)), ['windows-1252', 'windows-1251']);
  assert.deepEqual(encodingChoices(utf8('Größe')), ['utf-8', 'windows-1252', 'windows-1251']);
  assert.deepEqual(encodingChoices(utf8('plain')), ['utf-8']);
  assert.deepEqual(encodingChoices(bytes()), ['utf-8']);
  assert.deepEqual(encodingChoices(bytes(0xff, 0xfe, 0x41, 0x00)), ['utf-16le']);
});

/** A file on the box: a write lands only over the version it names. */
function box(fail: (attempt: number) => DriveError | 'lost' | undefined = () => undefined) {
  let version = 1;
  const file = { text: 'first', writes: 0, revived: 0, get version() { return String(version); }, other(text: string) { file.text = text; version++; } };
  const io: SaverIO = {
    read: async () => ({ content: utf8(file.text), version: String(version) }),
    write: async (content, over) => {
      const failure = fail(++file.writes);
      if (failure instanceof DriveError) throw failure;
      if (over !== String(version)) throw new DriveError('changed', 412);
      file.text = new TextDecoder().decode(content);
      version++;
      if (failure === 'lost') throw new DriveError('offline', 0);
      return String(version);
    },
    revive: async () => { file.revived++; return true; },
  };
  return { file, saver: new TextSaver('1', io) };
}
const code = (want: string) => (error: unknown) => error instanceof DriveError && error.code === want;

test('each save goes over the one before; never over someone else\'s', async () => {
  const { file, saver } = box();
  await saver.save(utf8('second'));
  await saver.save(utf8('third'));
  assert.equal(file.text, 'third');
  file.other('theirs');
  await assert.rejects(saver.save(utf8('fourth')), code('changed'));
  await assert.rejects(saver.save(utf8('fourth')), code('changed'));
  assert.equal(file.text, 'theirs');
});

test('a save whose answer was lost is not taken for someone else\'s change', async () => {
  const { file, saver } = box(attempt => attempt === 1 ? 'lost' : undefined);
  await assert.rejects(saver.save(utf8('second')), code('offline'));
  // What the file holds isn't known until a save is answered: the text as it was opened isn't "saved".
  assert.equal(saver.inDoubt, true);
  await saver.save(utf8('second and more'));
  assert.equal(saver.inDoubt, false);
  assert.equal(file.text, 'second and more');
  // Lost, and then someone else wrote: that is one.
  const theirs = box(attempt => attempt === 1 ? 'lost' : undefined);
  await assert.rejects(theirs.saver.save(utf8('second')), code('offline'));
  theirs.file.other('theirs');
  await assert.rejects(theirs.saver.save(utf8('second and more')), code('changed'));
  assert.equal(theirs.file.text, 'theirs');
});

test('a save the browser sent twice by itself is saved, not somebody else\'s change', async () => {
  const { file, saver } = box(attempt => {
    if (attempt === 1) file.other('second');
    return undefined;
  });
  await saver.save(utf8('second'));
  await saver.save(utf8('third'));
  assert.equal(file.text, 'third');
});

test('a file Drive had closed is opened again once; other failures are told, and the next save works', async () => {
  const closed = box(attempt => attempt === 1 ? new DriveError('not_found', 404) : undefined);
  await closed.saver.save(utf8('second'));
  assert.deepEqual([closed.file.text, closed.file.revived], ['second', 1]);
  const gone = box(() => new DriveError('not_found', 404));
  await assert.rejects(gone.saver.save(utf8('second')), code('not_found'));
  assert.equal(gone.file.writes, 2);
  const full = box(attempt => attempt === 1 ? new DriveError('full', 507) : undefined);
  await assert.rejects(full.saver.save(utf8('second')), code('full'));
  await full.saver.save(utf8('second'));
  assert.equal(full.file.text, 'second');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import {
  installedLineNotes, linesForHistory, linesForUpdate, markReleaseNotesSeen, parseReleaseNotes, parseReleaseNotesLines,
  readSeenVersion, readSpineReleaseNotes, releaseNotesUnread, showLine, type ReleaseNotesLine,
} from '../src/lib/releases/release-notes';
import { parseReleaseVersion } from '../src/lib/version';

const sample = JSON.parse(readFileSync(new URL('../../releasecache/testdata/release-notes.json', import.meta.url), 'utf8'));

function line(name: string, languages: Record<string, string> = { en: `Notes of ${name}.` }, version = name): ReleaseNotesLine {
  return {
    line: name, version, sequence: 1796000000, published_at: '2026-12-01T00:00:00Z', internal_count: 0,
    notes: Object.fromEntries(Object.entries(languages).map(([code, summary]) => [code, { summary, new: [], improved: [], fixed: [] }])),
  };
}
const lines = [line('0.6.22', { en: 'en 22', de: 'de 22' }), line('0.6.21', { en: 'en 21', pt: 'pt 21' }), line('0.6.20'), line('0.6.19'), line('0.6.18')];

test('the shared sample reads as in Go: two lines newest first, the invalid lines and languages skipped', () => {
  const document = parseReleaseNotes(sample);
  assert.equal(document.channel, 'stable');
  assert.deepEqual(document.lines.map(entry => entry.line), ['0.6.22', '0.6.21']);
  assert.equal(document.lines[1].internal_count, 4);
  assert.deepEqual(Object.keys(document.lines[0].notes).sort(), ['de', 'en', 'ru']);
  assert.deepEqual(document.lines[0].notes.en.improved, []);
  assert.match(document.lines[1].notes.de.fixed[0], /^Eine umbenannte Box/);
  // A null language is no language (0.6.21's fr); a null English fails its line (0.6.20).
  assert.deepEqual(Object.keys(document.lines[1].notes).sort(), ['de', 'en', 'ru']);
  assert.equal(document.skipped.length, 2);
  assert.match(document.skipped[0], /0\.6\.24-dev\.1/);
  assert.match(document.skipped[1], /0\.6\.20: English notes are not valid/);
});

test('the reading rules match the Go reader', () => {
  const base = { line: '0.6.22', version: '0.6.22-dev.3', sequence: 5, published_at: '2026-12-01T00:00:00Z' };
  const keeps = (value: unknown) => parseReleaseNotesLines([value]).lines.length === 1;
  assert.ok(keeps({ ...base, notes: { en: { summary: 'x' } } }));
  assert.ok(keeps({ ...base, internal_count: null, notes: { en: { summary: '' } } }));
  assert.ok(keeps({ ...base, notes: { en: { summary: 'ä'.repeat(400), new: ['ä'.repeat(300)], fixed: Array(50).fill('x') } } }));
  assert.ok(!keeps({ ...base, notes: { en: { summary: 'ä'.repeat(401) } } }));
  assert.ok(!keeps({ ...base, notes: { en: { summary: '', new: ['ä'.repeat(301)] } } }));
  assert.ok(!keeps({ ...base, notes: { en: { summary: '', fixed: Array(51).fill('x') } } }));
  assert.ok(!keeps({ ...base, notes: { en: { summary: 'one\ntwo' } } }));
  assert.ok(!keeps({ ...base, notes: { en: { summary: '', fixed: [' '] } } }));
  // As Go's TrimSpace: U+FEFF is not a space.
  assert.ok(keeps({ ...base, notes: { en: { summary: '', fixed: ['\uFEFF'] } } }));
  // Spine hands times on in UTC with a dot fraction.
  assert.ok(keeps({ ...base, published_at: '2026-12-01T08:00:00.5Z', notes: { en: { summary: 'x' } } }));
  assert.ok(!keeps({ ...base, notes: { de: { summary: 'x' } } }));
  assert.ok(!keeps({ ...base, version: '0.6.21', notes: { en: { summary: 'x' } } }));
  assert.ok(!keeps({ ...base, line: '0.6.22-dev.3', notes: { en: { summary: 'x' } } }));
  assert.ok(!keeps({ ...base, sequence: 0, notes: { en: { summary: 'x' } } }));
  assert.ok(!keeps({ ...base, published_at: 'yesterday', notes: { en: { summary: 'x' } } }));
  assert.ok(!keeps({ ...base, internal_count: -1, notes: { en: { summary: 'x' } } }));
  // A bad language is dropped, the line stays.
  const kept = parseReleaseNotesLines([{ ...base, notes: { en: { summary: 'x' }, EN: { summary: 'y' }, de: { summary: 'a\u0000' } } }]).lines[0];
  assert.deepEqual(Object.keys(kept.notes), ['en']);
  // null is not a language's notes: dropped, and for English the line fails (as Go).
  assert.deepEqual(Object.keys(parseReleaseNotesLines([{ ...base, notes: { en: { summary: 'x' }, de: null } }]).lines[0].notes), ['en']);
  assert.ok(!keeps({ ...base, notes: { en: null } }));
  assert.ok(!keeps({ ...base, notes: { en: [] } }));
  // A repeated line: the first stays.
  assert.equal(parseReleaseNotesLines([{ ...base, notes: { en: { summary: 'first' } } }, { ...base, notes: { en: { summary: 'second' } } }]).lines[0].notes.en.summary, 'first');
  assert.throws(() => parseReleaseNotes({ ...sample, schema: 'youeye.release-notes.v2' }));
  assert.throws(() => parseReleaseNotes({ ...sample, channel: 'nightly' }));
});

test('Spine answers are read leniently; no answer is "unavailable"', () => {
  assert.deepEqual(readSpineReleaseNotes({ lines: [], unavailable: true }), { lines: [], unavailable: true });
  assert.deepEqual(readSpineReleaseNotes(null), { lines: [], unavailable: true });
  const read = readSpineReleaseNotes({ channel: 'stable', lines: sample.lines });
  assert.deepEqual(read.lines.map(entry => entry.line), ['0.6.22', '0.6.21']);
  assert.equal(read.unavailable, false);
});

test('an update shows the skipped lines after the installed one up to the candidate, newest first', () => {
  assert.deepEqual(linesForUpdate(lines, '0.6.18', '0.6.21-dev.11', 'en').map(entry => entry.line), ['0.6.21', '0.6.20', '0.6.19']);
  assert.deepEqual(linesForUpdate(lines, '0.6.19-beta.1', '0.6.22', 'en').map(entry => entry.line), ['0.6.22', '0.6.21', '0.6.20']);
  // A line without notes is left out; nothing at all when no line has notes.
  assert.deepEqual(linesForUpdate([line('0.6.22')], '0.6.20', '0.6.22', 'en').map(entry => entry.line), ['0.6.22']);
  assert.deepEqual(linesForUpdate([], '0.6.20', '0.6.22', 'en'), []);
});

test('an update within the installed line (dev, alpha, beta) shows that line', () => {
  assert.deepEqual(linesForUpdate(lines, '0.6.21-alpha.2', '0.6.21-alpha.3', 'en').map(entry => entry.line), ['0.6.21']);
  assert.deepEqual(linesForUpdate(lines, '0.6.21-dev.4', '0.6.21', 'en').map(entry => entry.version), ['0.6.21']);
});

test('a candidate behind the installed line shows nothing', () => {
  assert.deepEqual(linesForUpdate(lines, '0.6.22-dev.1', '0.6.21', 'en'), []);
  assert.deepEqual(linesForUpdate(lines, 'unknown', '0.6.21', 'en'), []);
});

test('the history lists every line up to the installed one; the installed line is "current"', () => {
  assert.deepEqual(linesForHistory(lines, '0.6.21-dev.11', 'en').map(entry => entry.line), ['0.6.21', '0.6.20', '0.6.19', '0.6.18']);
  assert.equal(installedLineNotes(lines, '0.6.21-dev.11', 'en')?.summary, 'en 21');
  assert.equal(installedLineNotes(lines, '0.6.23', 'en'), null);
});

test('each line is in the person language: exact, then the base language, then English', () => {
  const de = showLine(lines[0], 'de');
  assert.equal(de.summary, 'de 22');
  assert.equal(de.language, 'de');
  assert.equal(de.fallback, false);
  // pt-BR reads the pt notes, and that is the person's language.
  const ptBR = showLine(lines[1], 'pt-BR');
  assert.deepEqual([ptBR.summary, ptBR.language, ptBR.fallback], ['pt 21', 'pt', false]);
  // Missing: English, marked as a fallback.
  const ru = showLine(lines[0], 'ru');
  assert.deepEqual([ru.summary, ru.language, ru.fallback], ['en 22', 'en', true]);
  // English for an English reader is no fallback, also for a regional English.
  assert.equal(showLine(lines[0], 'en').fallback, false);
  assert.equal(showLine(lines[0], 'en-GB').fallback, false);
  // The sample's German.
  const sampleDe = linesForUpdate(parseReleaseNotes(sample).lines, '0.6.20', '0.6.22', 'de');
  assert.deepEqual(sampleDe.map(entry => [entry.line, entry.language]), [['0.6.22', 'de'], ['0.6.21', 'de']]);
});

const committed = (installed: string, target = installed, phase = 'committed', complete = true) => ({
  installed: { release: { version: installed } }, transaction: { phase, complete, target_version: target },
});

test('unread only after an update committed to the installed version whose line has notes, until seen', () => {
  assert.equal(releaseNotesUnread(committed('0.6.21-dev.11'), lines, null), true);
  assert.equal(releaseNotesUnread(committed('0.6.21-dev.11'), lines, '0.6.21-dev.10'), true);
  assert.equal(releaseNotesUnread(committed('0.6.21-dev.11'), lines, '0.6.21-dev.11'), false);
  // A fresh install, or a box that never updated: no request.
  assert.equal(releaseNotesUnread({ installed: { release: { version: '0.6.21' } } }, lines, null), false);
  // An update that did not install this version, or is not finished.
  assert.equal(releaseNotesUnread(committed('0.6.21', '0.6.22'), lines, null), false);
  assert.equal(releaseNotesUnread(committed('0.6.21', '0.6.21', 'rolled-back'), lines, null), false);
  assert.equal(releaseNotesUnread(committed('0.6.21', '0.6.21', 'committed', false), lines, null), false);
  // No notes for the installed line.
  assert.equal(releaseNotesUnread(committed('0.6.23'), lines, null), false);
  assert.equal(releaseNotesUnread(committed('0.6.21'), [], null), false);
});

test('seen is kept per person, atomically, and survives concurrent marks', async () => {
  process.env.RELEASE_NOTES_DATA_DIR = mkdtempSync(join(tmpdir(), 'release-notes-'));
  assert.equal(await readSeenVersion('anna'), null);
  await Promise.all([markReleaseNotesSeen('anna', '0.6.21'), markReleaseNotesSeen('ben', '0.6.20')]);
  assert.equal(await readSeenVersion('anna'), '0.6.21');
  assert.equal(await readSeenVersion('ben'), '0.6.20');
  assert.equal(await readSeenVersion('constructor'), null);
  await markReleaseNotesSeen('anna', '0.6.22');
  assert.equal(await readSeenVersion('anna'), '0.6.22');
  assert.equal(await readSeenVersion('ben'), '0.6.20');
  assert.equal(statSync(join(process.env.RELEASE_NOTES_DATA_DIR, 'seen.json')).mode & 0o777, 0o600);
});

// The routes, with their imports stubbed.
function loadRoute(path: string, stubs: Record<string, unknown>) {
  const code = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports: Record<string, (request: unknown) => Promise<Response>> = {};
  runInNewContext(code, {
    exports, Promise, URL,
    require(id: string) {
      if (id === 'next/server') return { NextResponse: { json: Response.json } };
      if (id in stubs) return stubs[id];
      throw new Error(`unexpected import ${id}`);
    },
  });
  return exports;
}

function routes(options: { session: Record<string, unknown> | null; csrf?: boolean; seen?: Record<string, string> }) {
  const seen: Record<string, string> = { ...options.seen };
  const marks: string[] = [];
  const library = {
    installedLineNotes, linesForHistory, linesForUpdate, readSpineReleaseNotes, releaseNotesUnread,
    readSeenVersion: async (user: string) => seen[user] ?? null,
    markReleaseNotesSeen: async (user: string, version: string) => { marks.push(`${user}=${version}`); seen[user] = version; },
  };
  const stubs = {
    '@/lib/auth': { getSession: async () => options.session, verifyCSRFToken: async () => options.csrf !== false },
    'next-intl/server': { getLocale: async () => 'de' },
    '@/lib/spine/client': { spineClient: {
      getReleaseNotes: async () => ({ channel: 'dev', lines: sample.lines }),
      getCoreUpdateStatus: async () => committed('0.6.21-dev.11'),
    } },
    '@/lib/identity/store': { getUserByUsername: async (name: string) => ({ id: `id-${name}` }) },
    '@/lib/version': { parseReleaseVersion },
    '@/lib/releases/release-notes': library,
  };
  const notes = loadRoute('../src/app/api/appliance/release-notes/route.ts', stubs);
  const mark = loadRoute('../src/app/api/appliance/release-notes/seen/route.ts', stubs);
  const get = (query = '') => notes.GET({ nextUrl: new URL(`http://box/settings/api/appliance/release-notes${query}`) });
  const post = () => mark.POST({ headers: new Headers({ 'X-CSRF-Token': 'token' }) });
  return { get, post, marks };
}

test('a member gets 403 from both routes; a missing CSRF token is refused', async () => {
  const member = routes({ session: { isAdmin: false, username: 'mia', identityId: 'mia' } });
  assert.equal((await member.get()).status, 403);
  assert.equal((await member.post()).status, 403);
  assert.deepEqual(member.marks, []);
  const noToken = routes({ session: { isAdmin: true, username: 'anna', identityId: 'anna' }, csrf: false });
  assert.equal((await noToken.post()).status, 403);
  assert.deepEqual(noToken.marks, []);
});

test('the route answers in the person language, and seen is per person', async () => {
  const anna = routes({ session: { isAdmin: true, username: 'anna', identityId: 'anna' }, seen: { ben: '0.6.21-dev.11' } });
  const response = await anna.get('?candidate=0.6.22-dev.1');
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.language, 'de');
  assert.equal(body.installed, '0.6.21-dev.11');
  assert.deepEqual(body.update.map((entry: { line: string }) => entry.line), ['0.6.22']);
  assert.equal(body.update[0].language, 'de');
  assert.equal(body.current.line, '0.6.21');
  assert.deepEqual(body.history.map((entry: { line: string }) => entry.line), ['0.6.21']);
  assert.equal(body.unread, true);
  // Without a candidate there is no update list.
  assert.equal((await (await anna.get()).json()).update, undefined);
  assert.equal((await anna.get('?candidate=latest')).status, 400);
  // Marking: the installed version, for Anna only.
  assert.equal((await anna.post()).status, 200);
  assert.deepEqual(anna.marks, ['anna=0.6.21-dev.11']);
  assert.equal((await (await anna.get()).json()).unread, false);
  // Ben saw it before; a local admin account resolves through its user record.
  const ben = routes({ session: { isAdmin: true, username: 'ben' }, seen: { 'id-ben': '0.6.21-dev.11' } });
  assert.equal((await (await ben.get()).json()).unread, false);
  const carla = routes({ session: { isAdmin: true, username: 'carla' }, seen: { 'id-ben': '0.6.21-dev.11' } });
  assert.equal((await (await carla.get()).json()).unread, true);
});

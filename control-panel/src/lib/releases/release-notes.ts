import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeJsonAtomically } from '../bridges/atomic-json-store';
import { compareLines, parseReleaseVersion, releaseLine } from '../version';

/**
 * Release notes on the box (docs/release-notes.md). Spine fetches the channel's
 * `notes.json` (`youeye.release-notes.v1`, one entry per line) and answers
 * `GET /api/releases/notes`; this module reads that answer with the same lenient
 * rules as Go's `releasecache.ParseReleaseNotes` (the shared sample
 * releasecache/testdata/release-notes.json checks both), picks the lines an
 * update or the history shows, each in the person's language (exact, then the
 * base language, then English), and keeps per person which release's notes
 * they have seen.
 */

export const RELEASE_NOTES_SCHEMA = 'youeye.release-notes.v1';
const CHANNELS = ['dev', 'alpha', 'beta', 'stable'];
const SUMMARY_LIMIT = 400;
const ENTRY_LIMIT = 300;
const ENTRIES_PER_KIND = 50;
const INTERNAL_LIMIT = 100000;
const KINDS = ['new', 'improved', 'fixed'] as const;

export type LineNotes = { summary: string; new: string[]; improved: string[]; fixed: string[] };
export type ReleaseNotesLine = {
  line: string; version: string; sequence: number; published_at: string; internal_count: number;
  /** Keyed by language code; always holds `en`. */
  notes: Record<string, LineNotes>;
};
export type ReleaseNotesDocument = { schema: string; channel: string; published_at: string; lines: ReleaseNotesLine[]; skipped: string[] };

/** One line as a screen shows it: the notes in one language, and whether that is not the person's language. */
export type ShownReleaseNotes = {
  line: string; version: string; internalCount: number;
  /** The language the notes are in. */
  language: string;
  /** The notes are not in the person's language (nor its base language): the screen says which language they are in. */
  fallback: boolean;
} & LineNotes;

const LANGUAGE = /^[a-z]{2,3}(-[A-Z][a-z]{3})?(-([A-Z]{2}|[0-9]{3}))?$/;
export const validReleaseNotesLanguage = (code: string) => LANGUAGE.test(code);

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const validTime = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(value) && !Number.isNaN(Date.parse(value));

/** One paragraph of plain text: no control characters, not only spaces, at most limit characters. */
function validText(value: unknown, limit: number, mayBeEmpty: boolean): value is string {
  if (typeof value !== 'string') return false;
  if (value === '') return mayBeEmpty;
  // Lone surrogates are not text (Go reads them as invalid UTF-8); encodeURIComponent refuses them.
  try { encodeURIComponent(value); } catch { return false; }
  // Only spaces: as Go's strings.TrimSpace, which (unlike trim()) keeps U+FEFF.
  if (Array.from(value).length > limit || value.replace(/\uFEFF/g, 'x').trim() === '') return false;
  // Control characters (Unicode Cc, as Go's unicode.IsControl): no line breaks.
  return !/[\u0000-\u001f\u007f-\u009f]/.test(value);
}

function parseLineNotes(value: unknown): LineNotes | null {
  if (!isRecord(value)) return null;
  const summary = value.summary ?? '';
  if (!validText(summary, SUMMARY_LIMIT, true)) return null;
  const notes: LineNotes = { summary, new: [], improved: [], fixed: [] };
  for (const kind of KINDS) {
    const entries = value[kind] ?? [];
    if (!Array.isArray(entries) || entries.length > ENTRIES_PER_KIND || !entries.every(entry => validText(entry, ENTRY_LIMIT, false))) return null;
    notes[kind] = [...entries];
  }
  return notes;
}

function parseLine(value: unknown): ReleaseNotesLine | string {
  if (!isRecord(value)) return 'not readable';
  const { line, version, sequence, published_at: publishedAt, notes } = value;
  const internal = value.internal_count ?? 0;
  if (typeof line !== 'string' || typeof version !== 'string' || !parseReleaseVersion(version) || releaseLine(version) !== line) {
    return `line ${JSON.stringify(line)} and version ${JSON.stringify(version)} do not match`;
  }
  if (!Number.isSafeInteger(sequence) || (sequence as number) <= 0) return `line ${line} has no valid sequence`;
  if (!validTime(publishedAt)) return `line ${line} has no valid published_at`;
  if (!Number.isSafeInteger(internal) || (internal as number) < 0 || (internal as number) > INTERNAL_LIMIT) return `line ${line} has an invalid internal_count`;
  const languages: Record<string, LineNotes> = {};
  for (const [code, raw] of Object.entries(isRecord(notes) ? notes : {})) {
    const parsed = parseLineNotes(raw);
    if (parsed && validReleaseNotesLanguage(code)) languages[code] = parsed;
    else if (code === 'en') return `line ${line}: English notes are not valid`;
  }
  if (!languages.en) return `line ${line} has no English notes`;
  return { line, version, sequence: sequence as number, published_at: publishedAt, internal_count: internal as number, notes: languages };
}

/** Read a list of lines leniently: an invalid or repeated line is skipped. Newest line first. */
export function parseReleaseNotesLines(values: unknown): { lines: ReleaseNotesLine[]; skipped: string[] } {
  const lines: ReleaseNotesLine[] = [];
  const skipped: string[] = [];
  const seen = new Set<string>();
  (Array.isArray(values) ? values : []).forEach((value, index) => {
    const line = parseLine(value);
    if (typeof line === 'string') skipped.push(`entry ${index + 1}: ${line}`);
    else if (seen.has(line.line)) skipped.push(`entry ${index + 1}: line ${line.line} is listed twice`);
    else { seen.add(line.line); lines.push(line); }
  });
  lines.sort((a, b) => compareLines(b.line, a.line));
  return { lines, skipped };
}

/** Read a whole release notes file; throws when the file cannot be read at all. */
export function parseReleaseNotes(raw: unknown): ReleaseNotesDocument {
  if (!isRecord(raw)) throw new Error('release notes are not a JSON object');
  if (raw.schema !== RELEASE_NOTES_SCHEMA) throw new Error('unsupported release notes schema');
  if (typeof raw.channel !== 'string' || !CHANNELS.includes(raw.channel)) throw new Error('release notes name no known channel');
  if (!validTime(raw.published_at)) throw new Error('release notes have no valid published_at');
  if (raw.lines !== undefined && raw.lines !== null && !Array.isArray(raw.lines)) throw new Error('release notes lines are not a list');
  return { schema: raw.schema, channel: raw.channel, published_at: raw.published_at, ...parseReleaseNotesLines(raw.lines) };
}

/** Spine's answer (`GET /api/releases/notes`): its lines, and whether Spine had none to give because the host failed. */
export function readSpineReleaseNotes(answer: unknown): { lines: ReleaseNotesLine[]; unavailable: boolean } {
  if (!isRecord(answer)) return { lines: [], unavailable: true };
  return { lines: parseReleaseNotesLines(answer.lines).lines, unavailable: answer.unavailable === true };
}

const baseLanguage = (code: string) => code.split('-')[0];

/** A line in the person's language: the exact language, else its base language, else English. */
export function showLine(line: ReleaseNotesLine, locale: string): ShownReleaseNotes {
  const language = line.notes[locale] ? locale : line.notes[baseLanguage(locale)] ? baseLanguage(locale) : 'en';
  return {
    line: line.line, version: line.version, internalCount: line.internal_count, language,
    fallback: baseLanguage(language) !== baseLanguage(locale), ...line.notes[language],
  };
}

/**
 * The lines an update from installed to candidate brings, newest first: the lines after the installed line up to the
 * candidate's line; the candidate's own line when it is on the installed line (dev, alpha or beta within a line);
 * nothing for a candidate behind the installed line.
 */
export function linesForUpdate(lines: ReleaseNotesLine[], installed: string, candidate: string, locale: string): ShownReleaseNotes[] {
  const from = releaseLine(installed), to = releaseLine(candidate);
  if (!from || !to) return [];
  const order = compareLines(to, from);
  const chosen = order < 0 ? [] : order === 0
    ? lines.filter(line => line.line === to)
    : lines.filter(line => compareLines(line.line, from) > 0 && compareLines(line.line, to) <= 0);
  return [...chosen].sort((a, b) => compareLines(b.line, a.line)).map(line => showLine(line, locale));
}

/** The history: every line up to the installed one, newest first. */
export function linesForHistory(lines: ReleaseNotesLine[], installed: string, locale: string): ShownReleaseNotes[] {
  const to = releaseLine(installed);
  if (!to) return [];
  return lines.filter(line => compareLines(line.line, to) <= 0).sort((a, b) => compareLines(b.line, a.line)).map(line => showLine(line, locale));
}

/** The installed line's notes, if the channel has any. */
export function installedLineNotes(lines: ReleaseNotesLine[], installed: string, locale: string): ShownReleaseNotes | null {
  const line = releaseLine(installed);
  const found = line ? lines.find(entry => entry.line === line) : undefined;
  return found ? showLine(found, locale) : null;
}

/** What the update status says about the last update: its request committed and installed the version shown. */
export type LastUpdate = {
  installed?: { release: { version: string } };
  transaction?: { phase: string; complete: boolean; target_version: string };
};

/**
 * Unread: the box was updated to the installed version (the retained request committed with that target), the
 * installed line has notes, and the person has not seen that version's notes. A fresh install, or a box that never
 * updated, has nothing unread.
 */
export function releaseNotesUnread(status: LastUpdate, lines: ReleaseNotesLine[], seen: string | null): boolean {
  const installed = status.installed?.release.version;
  const transaction = status.transaction;
  if (!installed || !transaction?.complete || transaction.phase !== 'committed' || transaction.target_version !== installed) return false;
  const line = releaseLine(installed);
  return !!line && lines.some(entry => entry.line === line) && seen !== installed;
}

/** Per person: the version whose notes they have seen, `{<YouEye ID user id>: <version>}`. */
export function releaseNotesDataDir(): string {
  return process.env.RELEASE_NOTES_DATA_DIR || '/opt/youeye-control-data/release-notes';
}

async function readSeenFile(): Promise<Record<string, string>> {
  try {
    const value = JSON.parse(await readFile(join(releaseNotesDataDir(), 'seen.json'), 'utf8'));
    if (!isRecord(value)) return {};
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  } catch {
    return {};
  }
}

export async function readSeenVersion(userId: string): Promise<string | null> {
  const seen = await readSeenFile();
  return Object.hasOwn(seen, userId) ? seen[userId] : null;
}

// Writes are serialised in this process, so two people marking at once both land.
const seenWrites = globalThis as typeof globalThis & { __releaseNotesSeenWrites?: Promise<void> };

export function markReleaseNotesSeen(userId: string, version: string): Promise<void> {
  const write = (seenWrites.__releaseNotesSeenWrites ?? Promise.resolve()).catch(() => undefined).then(async () => {
    const seen = await readSeenFile();
    seen[userId] = version;
    await writeJsonAtomically(join(releaseNotesDataDir(), 'seen.json'), seen);
  });
  seenWrites.__releaseNotesSeenWrites = write;
  return write;
}

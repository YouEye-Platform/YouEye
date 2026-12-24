// What an admin reads about an app's household folders (src/lib/market/household-lines.ts), in every language.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import { HouseholdFolderLines } from '../src/components/market/household-folder-lines';
import { englishFolderLine, folderLines, folderView, hasFolderLines, namesIn, plainNames } from '../src/lib/market/household-lines';

const root = process.env.CONTROL_PANEL_ROOT || path.join(import.meta.dirname, '..');
const { createTranslator } = createRequire(import.meta.url)('next-intl');
const named = (en: string, ru: string, es: string, de: string, fr: string) => ({ names: { en, ru, es, de, fr } });
const NAMES = {
  spaces: { media: named('Media', 'Медиа', 'Multimedia', 'Medien', 'Médias'),
    personal: { ...named('Personal', 'Личное', 'Personal', 'Persönliches', 'Personnel'), private: true } },
  folders: { movies: named('Movies', 'Фильмы', 'Películas', 'Filme', 'Films'), tv: named('TV shows', 'Сериалы', 'Series', 'Serien', 'Séries'),
    photos: named('Photos', 'Фотографии', 'Fotos', 'Fotos', 'Photos') },
};
type Use = Parameters<typeof folderView>[0][number];
const use = (kind: string, access: Use['access'], space = 'media'): Use => ({ kind, access, space });
const english = (uses: Use[], whole: string[] = [], internet = false) =>
  folderLines(folderView(uses, whole, NAMES), { internet }).map((line) => englishFolderLine(line, 'App', 'install'));

test('read-only, write and whole each have their line', () => {
  assert.deepEqual(english([use('movies', 'read'), use('tv', 'read')]), ["App will see Movies and TV shows (can't change them)"]);
  assert.deepEqual(english([use('movies', 'read')]), ["App will see Movies (can't change it)"]);
  assert.deepEqual(english([use('movies', 'write'), use('tv', 'read')]), ["App will see TV shows (can't change it)", 'App can change Movies']);
  // The folders of a whole space are said by the space.
  assert.deepEqual(english([use('movies', 'whole')], ['media']), ['App can change everything in Media']);
  // Two containers of one app: its strongest use.
  assert.deepEqual(english([use('movies', 'read'), use('movies', 'write')]), ['App can change Movies']);
});

test('a private folder and the internet: a warning, only with both', () => {
  assert.deepEqual(english([use('photos', 'write', 'personal')], [], true), ['App can change Photos', 'App can see Photos and can reach the internet']);
  assert.deepEqual(english([use('photos', 'write', 'personal')]), ['App can change Photos']);
  assert.deepEqual(english([use('movies', 'read')], [], true), ["App will see Movies (can't change it)"]);
});

test('a shared folder no dictionary names has no line on the app\'s page, which names it apart', () => {
  assert.deepEqual(english([], ['comics'], true), []);
});

test('the install dialog names a shared folder no dictionary names, in every language', () => {
  const named = folderView([use('movies', 'read')], [], NAMES);
  const papers = { space: 'papers', names: plainNames('papers') };
  const shown = (locale: string, view: Parameters<typeof hasFolderLines>[0]) => {
    const messages = JSON.parse(readFileSync(path.join(root, `messages/${locale}.json`), 'utf8'));
    const html = renderToStaticMarkup(createElement(NextIntlClientProvider, { locale, messages, timeZone: 'UTC' },
      createElement(HouseholdFolderLines, { app: 'Paperless', view, internet: true, tense: 'install' })));
    return [...html.matchAll(/<li[^>]*>(.*?)<\/li>/g)].map((line) => line[1].replace(/<[^>]+>/g, '').replace(/&#x27;/g, "'"));
  };
  const alone = { folders: [], whole: [], plain: [{ ...papers, readOnly: false }] };
  assert.deepEqual(shown('en', alone), ['Paperless can change everything in papers']);
  assert.deepEqual(shown('en', { ...alone, plain: [{ ...papers, readOnly: true }] }), ["Paperless will see papers (can't change it)"]);
  assert.deepEqual(shown('en', { ...named, plain: [{ ...papers, readOnly: true }] }), ["Paperless will see Movies and papers (can't change them)"]);
  for (const locale of ['ru', 'es', 'de', 'fr']) assert.match(shown(locale, alone).join(), /Paperless.*papers/, locale);
  // The dialog has the section for that folder alone too, and none when there is nothing to say.
  assert.deepEqual([hasFolderLines(alone), hasFolderLines(named), hasFolderLines({ folders: [], whole: [] })], [true, true, false]);
  assert.match(readFileSync(path.join(root, 'src/components/market/install-dialog.tsx'), 'utf8'),
    /\) : hasFolderLines\(connections\.householdFolders\.view\) && \(\s*<section aria-labelledby="install-household"/);
});

test('every language says each line with its own names', () => {
  const view = folderView([use('movies', 'read'), use('tv', 'read'), use('photos', 'write', 'personal')], [], NAMES);
  for (const locale of ['en', 'ru', 'es', 'de', 'fr'] as const) {
    const messages = JSON.parse(readFileSync(path.join(root, `messages/${locale}.json`), 'utf8'));
    const t = createTranslator({ locale, messages, namespace: 'householdFolders', onError(error: Error) { throw error; } });
    const [sees] = folderLines(view, { internet: true });
    for (const key of ['installSees', 'sees']) {
      for (const lineNames of [sees.names, sees.names.slice(0, 1)]) {
        const text = t(key, { app: 'Jellyfin', folders: namesIn(lineNames, locale), count: lineNames.length });
        assert.ok(text.includes('Jellyfin') && text.includes(NAMES.folders.movies.names[locale]), `${locale}: ${text}`);
      }
    }
    for (const key of ['changes', 'whole', 'internet']) assert.match(t(key, { app: 'Immich', folders: 'X' }), /Immich.*X/, `${locale} ${key}`);
  }
});

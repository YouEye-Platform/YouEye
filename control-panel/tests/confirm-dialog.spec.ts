// A confirm dialog whose caller names no labels says Cancel and Confirm in the box's language.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import { ConfirmDialog } from '../src/components/ui/confirm-dialog';

const root = process.env.CONTROL_PANEL_ROOT || path.join(import.meta.dirname, '..');

function buttons(locale: string, labels: { confirmLabel?: string; cancelLabel?: string } = {}): string[] {
  const messages = JSON.parse(readFileSync(path.join(root, `messages/${locale}.json`), 'utf8'));
  const dialog = createElement(ConfirmDialog, { open: true, title: 'Memos', onConfirm: () => {}, onCancel: () => {}, ...labels });
  const html = renderToStaticMarkup(createElement(NextIntlClientProvider, { locale, messages, timeZone: 'UTC' }, dialog));
  return [...html.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((button) => button[1]);
}

test('without labels, a confirm dialog says Cancel and Confirm in every language', () => {
  assert.deepEqual(buttons('de'), ['Abbrechen', 'Bestätigen']);
  assert.deepEqual(buttons('en'), ['Cancel', 'Confirm']);
  assert.deepEqual(buttons('es'), ['Cancelar', 'Confirmar']);
  assert.deepEqual(buttons('fr'), ['Annuler', 'Confirmer']);
  assert.deepEqual(buttons('ru'), ['Отмена', 'Подтвердить']);
});

test('a caller\'s own labels stay', () => {
  assert.deepEqual(buttons('de', { confirmLabel: 'Stoppen' }), ['Abbrechen', 'Stoppen']);
  assert.deepEqual(buttons('de', { confirmLabel: 'Stoppen', cancelLabel: 'Zurück' }), ['Zurück', 'Stoppen']);
});

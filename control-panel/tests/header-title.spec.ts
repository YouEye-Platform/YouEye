// Run: node --import tsx --test tests/header-title.spec.ts
// The title a page of Settings or the Market is made with: the dashboard's answer when it comes in time, else the last
// one, else none; a late answer serves the next page.
import assert from 'node:assert/strict';
import test from 'node:test';
import { titleReader, type HeaderBranding } from '../src/lib/ui/header-title';

const title = (site_name: string): HeaderBranding => ({ site_name, site_name_style: null, logo_url: null });
const after = (ms: number, answer: HeaderBranding) => new Promise<HeaderBranding>((resolve) => setTimeout(resolve, ms, answer));
const fails = () => Promise.reject(new Error('down'));

test('an answer in time is the title, and stands in when the next one is late or fails', async () => {
  const read = titleReader(40);
  assert.deepEqual(await read('anna', async () => title('Kitchen')), title('Kitchen'));
  assert.deepEqual(await read('anna', fails), title('Kitchen'));
  assert.deepEqual(await read('anna', () => after(120, title('Garden'))), title('Kitchen'));
  await after(160, title(''));
  assert.deepEqual(await read('anna', fails), title('Garden'), 'the late answer');
});

test('a page never waits longer than its limit, and nobody gets another person\'s title', async () => {
  const read = titleReader(40);
  await read('anna', async () => title('Kitchen'));
  const start = performance.now();
  assert.equal(await read('ben', () => new Promise(() => {})), null);
  assert.ok(performance.now() - start < 1000);
  assert.equal(await read('ben', fails), null);
});

test('the titles kept stay few', async () => {
  const read = titleReader(1000);
  for (let i = 0; i < 101; i++) await read(`person ${i}`, async () => title(String(i)));
  assert.equal(await read('person 0', fails), null);
  assert.deepEqual(await read('person 100', fails), title('100'));
});

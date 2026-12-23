/**
 * Drive's pages' upload queue (drive-web/src/upload.ts): Try again after a failure asks Drive where the upload stands,
 * and a status or listing that fails once never throws away the part Drive holds or makes a second copy.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { DriveError } from '../drive-web/src/api';
import { droppedFlat, enqueue, landedAlready, lookup, sameUpload, uploadJobs, type Job } from '../drive-web/src/upload';

const MODIFIED = Date.UTC(2026, 11, 1, 9, 12, 30, 400);
const file = { name: 'Video.mp4', size: 3, lastModified: MODIFIED } as File;
const job = (): Job => ({ key: 1, file, dir: '/home/Films', dirName: 'Films', sent: 0, state: 'sending', id: 'home.abc' });

function answers(routes: Record<string, [number, unknown]>) {
  const seen: string[] = [];
  globalThis.fetch = (async (url: string) => {
    seen.push(url);
    const route = Object.keys(routes).find(prefix => url.startsWith(prefix));
    if (!route) throw new TypeError('network');
    const [status, body] = routes[route];
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return seen;
}

test('an entry is the upload put in place: its name or a free name of it, its size and its date to the second', () => {
  const at = new Date(MODIFIED - 400).toISOString();
  assert.equal(sameUpload({ name: 'Video.mp4', size: 3, modified: at }, file), true);
  assert.equal(sameUpload({ name: 'Video (2).mp4', size: 3, modified: at }, file), true);
  assert.equal(sameUpload({ name: 'Video (x).mp4', size: 3, modified: at }, file), false);
  assert.equal(sameUpload({ name: 'Video (2).mov', size: 3, modified: at }, file), false);
  assert.equal(sameUpload({ name: 'Video.mp4', size: 4, modified: at }, file), false);
  // A Mac's accents, a letter and its mark, in an app that keeps the letter as one character; and the other way round.
  const [marked, composed] = ['Re\u0301sume\u0301.pdf', 'R\u00e9sum\u00e9.pdf'];
  for (const [there, sent] of [[composed, marked], [marked, composed], ['R\u00e9sum\u00e9 (2).pdf', marked]]) {
    assert.equal(sameUpload({ name: there, size: 3, modified: at }, { ...file, name: sent }), true, JSON.stringify([there, sent]));
  }
  assert.equal(sameUpload({ name: 'Video.mp4', size: 3, modified: new Date(MODIFIED + 1000).toISOString() }, file), false);
});

test('a status that fails keeps the upload: it counts as a break, never as a refusal', async () => {
  const offsets: unknown[] = [];
  answers({ '/api/uploads/': [500, { error: 'other' }] });
  const kept = job();
  await assert.rejects(lookup(kept, offset => offsets.push(offset)), (error: unknown) => error instanceof DriveError && error.code === 'network');
  assert.equal(kept.id, 'home.abc');
  assert.equal(kept.state, 'sending');
});

test('Drive no longer knows the upload: the file in its folder is taken; a listing that fails keeps the id', async () => {
  const at = new Date(MODIFIED).toISOString();
  answers({ '/api/uploads/': [404, { error: 'not_found' }], '/api/files': [200, { path: '/home/Films', entries: [{ name: 'Video (2).mp4', dir: false, size: 3, modified: at }] }] });
  const landed = job();
  assert.equal(await lookup(landed, () => {}), 'done');
  assert.equal(landed.state, 'done');
  assert.equal(landed.path, '/home/Films/Video (2).mp4');

  answers({ '/api/uploads/': [404, { error: 'not_found' }], '/api/files': [503, {}] });
  const unsure = job();
  await assert.rejects(lookup(unsure, () => {}), (error: unknown) => error instanceof DriveError && error.code === 'network');
  assert.equal(unsure.id, 'home.abc', 'asked again at the next try, not started afresh');

  answers({ '/api/uploads/': [404, { error: 'not_found' }], '/api/files': [200, { path: '/home/Films', entries: [] }] });
  const gone = job();
  const offsets: unknown[] = [];
  assert.equal(await lookup(gone, offset => offsets.push(offset)), 'on');
  assert.equal(gone.id, undefined, 'started again');
  assert.deepEqual(offsets, [0]);

  answers({ '/api/uploads/': [200, { offset: 2, size: 3 }] });
  const on = job();
  const at2: unknown[] = [];
  assert.equal(await lookup(on, offset => at2.push(offset)), 'on');
  assert.deepEqual(at2, [2]);
});

test('an upload Drive is still sending on to an app is waited for, however long; the page hears how it ended', async () => {
  const realTimeout = globalThis.setTimeout;
  // The pauses between two questions pass at once.
  globalThis.setTimeout = ((run: () => void, ms?: number) => realTimeout(run, ms && ms >= 1000 && ms <= 30000 ? 0 : ms)) as typeof setTimeout;
  const empty = { name: 'Film.mp4', size: 0, lastModified: MODIFIED } as File;
  const upload = async (sendingFor: number, sending: boolean, last: [number, unknown]) => {
    let finishes = 0;
    globalThis.fetch = (async (url: string) => {
      if (!url.endsWith('/finish')) return new Response(JSON.stringify({ id: 'home.f1', offset: 0, size: 0 }), { status: 200 });
      const [status, body] = finishes++ < sendingFor ? [409, { error: 'busy', ...(sending ? { sending: true } : {}) }] : last;
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch;
    enqueue([{ file: empty, dir: '/apps/Cloud', dirName: 'Cloud' }]);
    const job = uploadJobs().at(-1);
    for (let turns = 0; turns < 5000 && !['done', 'failed'].includes(job?.state ?? ''); turns++) await new Promise(resolve => realTimeout(resolve, 1));
    return { state: job?.state, error: job?.error, finishes };
  };
  try {
    // Longer than the waits for a piece that is still arriving.
    assert.deepEqual(await upload(400, true, [200, { path: '/apps/Cloud/Film.mp4' }]), { state: 'done', error: undefined, finishes: 401 });
    // One whose every send ends in a failure after a while is not sent forever.
    let asked = 0;
    globalThis.fetch = (async (url: string) => {
      if (!url.endsWith('/finish')) return new Response(JSON.stringify({ id: 'home.f1', offset: 0, size: 0 }), { status: 200 });
      return asked++ % 2 ? new Response(JSON.stringify({ error: 'app_failed' }), { status: 502 })
        : new Response(JSON.stringify({ error: 'busy', sending: true }), { status: 409 });
    }) as typeof fetch;
    enqueue([{ file: empty, dir: '/apps/Cloud', dirName: 'Cloud' }]);
    const failing = uploadJobs().at(-1);
    for (let turns = 0; turns < 5000 && failing?.state !== 'failed'; turns++) await new Promise(resolve => realTimeout(resolve, 1));
    assert.deepEqual([failing?.state, asked], ['failed', 26]);
    // The app gave no answer: said once, never sent again by itself.
    const unsure = await upload(1, true, [409, { error: 'app_unsure' }]);
    assert.deepEqual([unsure.state, unsure.error, unsure.finishes], ['failed', 'app_unsure', 2]);
  } finally {
    globalThis.setTimeout = realTimeout;
  }
});

test('a drop where only files can go: the files, and the names of the folders left out', () => {
  const item = (name: string, dir: boolean) => ({ kind: 'file', webkitGetAsEntry: () => ({ name, isDirectory: dir }), getAsFile: () => ({ name }) });
  const items = [item('a.jpg', false), item('Holiday', true), { kind: 'string' }, { kind: 'file', getAsFile: () => ({ name: 'b.jpg' }) }];
  const { files, folders } = droppedFlat(items as unknown as DataTransferItemList);
  assert.deepEqual(files.map(entry => entry.name), ['a.jpg', 'b.jpg']);
  assert.deepEqual(folders, ['Holiday']);
});

test('a new version of a shared file: sent to the file itself, saying so; sent again, never taken for one already there', async () => {
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (url === '/api/uploads') bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(url.endsWith('/finish') ? { path: '/with-me/s1/List.txt' } : { id: 'x.1', offset: 0, size: 0 }), { status: 200 });
  }) as typeof fetch;
  const empty = { name: 'List new.txt', size: 0, lastModified: MODIFIED } as File;
  const sent = async (entry: Parameters<typeof enqueue>[0][number]) => {
    enqueue([entry]);
    const made = uploadJobs().at(-1);
    for (let turns = 0; turns < 2000 && !['done', 'failed'].includes(made?.state ?? ''); turns++) await new Promise(resolve => setTimeout(resolve, 1));
    return made?.state;
  };
  assert.equal(await sent({ file: empty, dir: '/with-me/s1/List.txt', dirName: 'List.txt', replace: true }), 'done');
  assert.equal(await sent({ file: empty, dir: '/home', dirName: 'Home' }), 'done');
  assert.deepEqual(bodies, [
    { path: '/with-me/s1/List.txt', name: 'List new.txt', size: 0, modified: MODIFIED, replace: true },
    { path: '/home', name: 'List new.txt', size: 0, modified: MODIFIED },
  ]);
  answers({});
  assert.equal(await landedAlready({ dir: '/with-me/s1/List.txt', file: empty, replace: true }), null);
});

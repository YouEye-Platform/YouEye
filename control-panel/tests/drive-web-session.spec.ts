/**
 * Drive's pages and a session YouEye ID can't be asked about (drive-web/src/api.ts, upload.ts, errors.ts): Drive
 * answers 503 `identity_down`, and the page stays where it is, says so and can be asked to try again. Only an ended
 * session (401) goes to the sign-in.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { api, DriveError } from '../drive-web/src/api';
import { errorText } from '../drive-web/src/errors';
import { catalogs, setLanguage, t } from '../drive-web/src/i18n';
import { enqueue, uploadJobs } from '../drive-web/src/upload';

const went: string[] = [];
Object.assign(globalThis, { window: { location: { pathname: '/files/home', search: '', assign: (to: string) => { went.push(to); } } },
  document: { documentElement: {} } });

const DOWN: [number, unknown] = [503, { error: 'identity_down' }];
const ENDED: [number, unknown] = [401, { error: 'sign_in' }];
const answer = ([status, body]: [number, unknown]) => new Response(JSON.stringify(body), { status });

test("the minute's refresh and an open file's call stay on the page while YouEye ID can't be asked", async () => {
  for (const ask of [() => api.header(), () => api.openAlive('abc'), () => api.me(), () => api.list('/home')]) {
    went.length = 0;
    globalThis.fetch = (async () => answer(DOWN)) as typeof fetch;
    await assert.rejects(ask(), (error: unknown) => error instanceof DriveError && error.status === 503 && error.code === 'identity_down');
    assert.deepEqual(went, []);
    globalThis.fetch = (async () => answer(ENDED)) as typeof fetch;
    await assert.rejects(ask());
    assert.deepEqual(went, ['/auth/sign-in?next=%2Ffiles%2Fhome'], 'an ended session goes to the sign-in');
  }
});

test('an upload goes on where it was once YouEye ID answers again', async () => {
  const realTimeout = globalThis.setTimeout;
  // The pauses between two tries pass at once.
  globalThis.setTimeout = ((run: () => void, ms?: number) => realTimeout(run, ms && ms >= 1000 && ms <= 30000 ? 0 : ms)) as typeof setTimeout;
  const pieces: string[] = [];
  // The next four answers, whatever is asked: a piece, where the upload stands, and so on.
  let down = 4;
  class Request {
    upload = {}; status = 0; responseText = ''; offset = '';
    onload?: () => void; onloadend?: () => void;
    open() {}
    setRequestHeader(name: string, value: string) { if (name === 'Upload-Offset') this.offset = value; }
    send() {
      pieces.push(this.offset);
      const [status, body] = down-- > 0 ? DOWN : [200, { offset: 3 }] as [number, unknown];
      this.status = status;
      this.responseText = JSON.stringify(body);
      realTimeout(() => { this.onload?.(); this.onloadend?.(); }, 0);
    }
  }
  Object.assign(globalThis, { XMLHttpRequest: Request });
  went.length = 0;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (url.endsWith('/finish')) return answer([200, { path: '/home/Video.mp4' }]);
    if (init?.method === 'POST') return answer([200, { id: 'home.abc' }]);
    return answer(down-- > 0 ? DOWN : [200, { offset: 0, size: 3 }]);
  }) as typeof fetch;
  try {
    const file = { name: 'Video.mp4', size: 3, lastModified: 0, slice: () => ({}) } as unknown as File;
    enqueue([{ file, dir: '/home', dirName: 'Home' }]);
    const job = uploadJobs().at(-1);
    for (let turns = 0; turns < 5000 && !['done', 'failed'].includes(job?.state ?? ''); turns++) await new Promise(resolve => realTimeout(resolve, 1));
    assert.deepEqual([job?.state, job?.path, went], ['done', '/home/Video.mp4', []]);
    assert.deepEqual(pieces, ['0', '0'], 'the piece was sent again');
  } finally {
    globalThis.setTimeout = realTimeout;
  }
});

test('the page says what is wrong in every language', () => {
  for (const language of Object.keys(catalogs)) {
    setLanguage(language);
    const said = errorText(new DriveError('identity_down', 503));
    assert.notEqual(said, t('errors.other'), language);
    assert.match(said, /YouEye ID/, language);
  }
  setLanguage('en');
});

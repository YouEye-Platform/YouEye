/**
 * Drive's pages and a session YouEye ID can't be asked about (drive-web/src/api.ts, upload.ts, errors.ts): Drive
 * answers 503 `identity_down`, and the page stays where it is, says so and can be asked to try again. Only an ended
 * session (401) goes to the sign-in, and not even that while the page has something that would be lost (stillopen.ts).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { api, DriveError, setCsrf, someoneElse, stayWhen, writeOpened } from '../drive-web/src/api';
import { errorText } from '../drive-web/src/errors';
import { catalogs, setLanguage, t } from '../drive-web/src/i18n';
import { Reopening } from '../drive-web/src/reopen';
import { StillOpen } from '../drive-web/src/stillopen';
import { TextSaver } from '../drive-web/src/textfile';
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

/** Drive with one open file, `t1` of Anna's, and whoever is signed in; and a page with a clock of its own that has it open. */
function openFile(keeps: () => boolean) {
  const drive = { signedIn: 'anna' as string | null, csrf: 'one', tokenWorks: true, written: [] as string[], calls: [] as string[] };
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    drive.calls.push(url);
    if (url.startsWith('/open/')) {
      if (!drive.tokenWorks) return answer([404, { error: 'not_found' }]);
      drive.written.push(new TextDecoder().decode(init!.body as Uint8Array));
      return new Response(null, { status: 204, headers: { ETag: `"${drive.written.length}"` } });
    }
    if (!drive.signedIn) return answer(ENDED);
    if (url.startsWith('/api/me')) return answer([200, { person: { id: drive.signedIn }, csrf: drive.csrf }]);
    if (init?.method === 'POST' && headers.get('X-Drive-CSRF') !== drive.csrf) return answer([403, { error: 'csrf' }]);
    if (url === '/api/open/t1/alive') {
      if (drive.signedIn !== 'anna') return answer([404, { error: 'not_found' }]);
      drive.tokenWorks = true;
      return new Response(null, { status: 204, headers: { 'X-Drive-Run': 'run-1' } });
    }
    return answer([200, {}]);
  }) as typeof fetch;
  setCsrf('one', 'anna');
  went.length = 0;
  const did: string[] = [];
  let line = false;
  let timer: { run: () => void; ms: number } | undefined;
  const still = new StillOpen('t1', {
    keeps, signedOut: out => { if (out !== line) did.push(out ? 'line' : 'no line'); line = out; },
    open: () => did.push('open'), ended: () => did.push('ended'),
    later: (run, ms) => (timer = { run, ms }), forget: () => { timer = undefined; },
  });
  const settled = async () => { for (let i = 0; i < 5; i++) await new Promise(done => setImmediate(done)); };
  /** The minute's calls: the open file's and the header's. */
  const minute = async () => {
    assert.equal(timer?.ms, 60_000);
    timer!.run();
    await api.header().catch(() => {});
    await settled();
  };
  const saver = new TextSaver('"0"', {
    read: async () => ({ content: new Uint8Array(), version: '' }),
    write: (bytes, over) => writeOpened('/open/x/file', bytes, over),
    revive: () => api.openAlive('t1').then(() => true, err => { if (err.status === 404) return false; throw err; }),
  });
  /** As the text editor saves. */
  const save = async (text: string) => { if (await still.mayWrite()) await saver.save(new TextEncoder().encode(text)); };
  return { drive, did, still, settled, minute, save };
}

test('text that is not saved keeps the page when the sign-in ends, and the next save after a new one writes it', async () => {
  const { drive, did, still, settled, minute, save } = openFile(() => true);
  await minute();
  drive.signedIn = null;
  for (let i = 0; i < 5; i++) await minute();
  await assert.rejects(api.list('/home'), (error: unknown) => error instanceof DriveError && error.code === 'sign_in');
  assert.deepEqual([went, did], [[], ['open', 'line']]);
  // The file's own token works a little longer.
  await save('one');
  assert.deepEqual([drive.written, went], [['one'], []]);
  drive.tokenWorks = false;
  await assert.rejects(save('two'), (error: unknown) => error instanceof DriveError && error.code === 'sign_in');
  assert.deepEqual([drive.written, went], [['one'], []]);

  // Signed in again in another tab: the new session's token is taken first.
  Object.assign(drive, { signedIn: 'anna', csrf: 'two' });
  drive.calls.length = 0;
  await save('two');
  assert.deepEqual(drive.calls.map(url => url.split('?')[0]), ['/api/me', '/api/open/t1/alive', '/open/x/file']);
  assert.deepEqual([drive.written, did.slice(2)], [['one', 'two'], ['no line', 'open']]);

  // The same when the page is looked at again, and when nobody had noticed that the sign-in had ended.
  drive.signedIn = null;
  await minute();
  Object.assign(drive, { signedIn: 'anna', csrf: 'three' });
  still.back(false);
  await settled();
  assert.deepEqual(did.slice(4), ['line', 'no line', 'open']);
  drive.csrf = 'four';
  still.back(true);
  await settled();
  assert.equal(did.at(-1), 'open');
  assert.deepEqual(went, []);
  still.stop();
});

test('someone else signs in: the file is not open to them, and nothing is written', async () => {
  const { drive, did, still, minute, save } = openFile(() => true);
  drive.signedIn = null;
  await minute();
  Object.assign(drive, { signedIn: 'ben', csrf: 'two' });
  await save('mine');
  assert.deepEqual([did, drive.written, went, someoneElse()], [['line', 'no line', 'ended'], [], [], true]);
  // Without a call in between, the look at the page finds out.
  const quick = openFile(() => true);
  Object.assign(quick.drive, { signedIn: 'ben', csrf: 'two' });
  quick.still.back(true);
  await quick.settled();
  assert.deepEqual([quick.did, went], [['ended'], []]);
  // Anna is back.
  Object.assign(quick.drive, { signedIn: 'anna', csrf: 'three' });
  await api.openAlive('t1');
  assert.equal(someoneElse(), false);
  still.stop();
  quick.still.stop();
});

test('with nothing to lose, or once the file is closed, an ended sign-in goes to the sign-in as ever', async () => {
  let unsaved = false;
  const { drive, did, still, minute } = openFile(() => unsaved);
  drive.signedIn = null;
  await minute();
  assert.ok(went.length > 0);
  assert.deepEqual(did, []);
  went.length = 0;
  unsaved = true;
  await minute();
  assert.deepEqual(went, []);
  still.stop();
  await assert.rejects(api.list('/home'));
  assert.equal(went.length, 1);
  // One page's end does not let go for the next one.
  const first = stayWhen(() => false);
  const second = stayWhen(() => true);
  first();
  went.length = 0;
  await assert.rejects(api.list('/home'));
  assert.deepEqual(went, []);
  second();
});

test('an office app whose sign-in ended keeps its frame, and is asked about again once someone is signed in', async () => {
  const did: string[] = [];
  const timers: number[] = [];
  let status = 401;
  const office = new Reopening('run-1', {
    alive: async () => {
      did.push('ask');
      if (status) throw new DriveError('sign_in', status);
      return { run: 'run-1', asked: false };
    },
    frame: () => did.push('frame'), fresh: () => did.push('fresh'), note: note => did.push(`note:${note}`),
    later: (_run, ms) => timers.push(ms), forget: () => {},
  });
  const settled = () => new Promise(done => setImmediate(done));
  office.take('loaded');
  office.take('gave_up'); // (its token ended)
  await settled();
  assert.deepEqual([did, timers], [['note:', 'ask', 'note:waiting'], []]);
  status = 0;
  office.answered('run-1');
  await settled();
  assert.deepEqual(did.slice(3), ['ask', 'frame']);
});

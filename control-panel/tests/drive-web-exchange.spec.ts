/**
 * The message exchange with an app that takes its file by messages (drive-web/src/exchange.ts), with the contract an
 * embedded diagram editor declares: the file goes out when the app is ready, what it saves is written over the version
 * it was read as, at most every five seconds and the newest first, and saving stops when the file changed elsewhere.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { DriveError } from '../drive-web/src/api';
import { Exchange, fillMessage, savedContent, WRITE_EVERY_MS, type MessageContract, type SaveState } from '../drive-web/src/exchange';

const contract: MessageContract = {
  ready: { event: 'init' },
  load: { action: 'load', xml: '${open.text}', title: '${open.name}', autosave: 1, readOnly: '${open.readonly}' },
  save: [{ match: { event: 'save' }, field: 'xml' }, { match: { event: 'autosave' }, field: 'xml' }],
  saved: { action: 'status', modified: false },
  close: { event: 'exit' },
  encoding: 'json-text',
};
const bytes = (text: string) => new TextEncoder().encode(text);
const text = (content: Uint8Array) => new TextDecoder().decode(content);

/** An app and a file: the messages sent, the writes, and a clock the test moves. */
function box(options: { write?: boolean; contract?: MessageContract; content?: string; mime?: string } = {}) {
  let clock = 1_000_000;
  const timers = new Map<number, { at: number; run: () => void }>();
  let timerId = 0;
  const file = { content: bytes(options.content ?? '<a/>'), version: 1 };
  const seen = { sent: [] as unknown[], writes: [] as string[], states: [] as SaveState[], failed: [] as unknown[], closed: 0 };
  /** What the next writes do before they answer: an error thrown, or the write done and then an error. */
  const trouble: Array<{ error: Error; lands?: boolean }> = [];
  /** What saying that the file is still open answers: true, false, or an error. */
  const revivals: Array<boolean | Error> = [];
  let gate: Promise<void> | null = null;
  const exchange = new Exchange(options.contract ?? contract, { name: 'plan.drawio', type: 'drawio', write: options.write ?? true, mime: options.mime ?? 'text/xml' }, {
    post: message => seen.sent.push(typeof message === 'string' ? JSON.parse(message) : { object: message }),
    read: async () => ({ content: file.content, version: `"${file.version}"` }),
    revive: async () => {
      const next = revivals.shift();
      if (next === undefined) assert.fail('nothing to open again');
      if (next instanceof Error) throw next;
      return next;
    },
    write: async (content, version, last) => {
      seen.writes.push(text(content) + (last ? ` (last${version ? '' : ', over any'})` : ''));
      if (gate && !last) await gate;
      const next = trouble.shift();
      if (next && !next.lands) throw next.error;
      if (version && version !== `"${file.version}"`) throw new DriveError('changed', 412);
      file.content = content;
      file.version++;
      if (next) throw next.error;
      return `"${file.version}"`;
    },
    close: () => { seen.closed++; }, state: state => seen.states.push(state), failed: error => seen.failed.push(error),
    later: (run, ms) => { timers.set(++timerId, { at: clock + ms, run }); return timerId; },
    forget: timer => timers.delete(timer as number), now: () => clock,
  });
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  return {
    exchange, file, seen, trouble, revivals, settle, timers,
    hold() { let free = () => {}; const mine = new Promise<void>(done => { free = () => { if (gate === mine) gate = null; done(); }; }); gate = mine; return free; },
    say: async (message: unknown) => { await exchange.take(typeof message === 'string' ? message : JSON.stringify(message)); await settle(); },
    pass: async (ms: number) => {
      clock += ms;
      for (const [id, timer] of [...timers]) if (timer.at <= clock) { timers.delete(id); timer.run(); }
      await settle();
    },
  };
}

test('ready sends the file with its name; a second ready sends what was saved since', async () => {
  const b = box();
  await b.say({ event: 'init' });
  assert.deepEqual(b.seen.sent, [{ action: 'load', xml: '<a/>', title: 'plan.drawio', autosave: 1, readOnly: false }]);
  await b.say({ event: 'save', xml: '<b/>' });
  await b.say({ event: 'init' });
  assert.equal((b.seen.sent.at(-1) as { xml: string }).xml, '<b/>');
});

test('a save is written over the version it was read as, then the app is told', async () => {
  const b = box();
  await b.say({ event: 'init' });
  await b.say({ event: 'save', xml: '<b/>', exit: false });
  assert.equal(text(b.file.content), '<b/>');
  assert.deepEqual(b.seen.states, ['saving', 'saved']);
  assert.deepEqual(b.seen.sent.at(-1), { action: 'status', modified: false });
  assert.equal(b.exchange.unsaved, false);
  // The same again is not another version.
  await b.pass(WRITE_EVERY_MS);
  await b.say({ event: 'autosave', xml: '<b/>' });
  assert.deepEqual(b.seen.writes, ['<b/>']);
});

test('at most one write in five seconds, and the newest is the one written', async () => {
  const b = box();
  await b.say({ event: 'init' });
  for (const xml of ['1', '2', '3', '4']) await b.say({ event: 'autosave', xml });
  assert.deepEqual(b.seen.writes, ['1']);
  assert.equal(b.exchange.unsaved, true);
  await b.pass(WRITE_EVERY_MS - 1);
  assert.deepEqual(b.seen.writes, ['1']);
  await b.pass(1);
  assert.deepEqual(b.seen.writes, ['1', '4']);
  assert.equal(b.exchange.unsaved, false);
  // What comes while a write is under way waits for its turn too, and nothing is said to be saved before it is.
  await b.pass(WRITE_EVERY_MS);
  const free = b.hold();
  const told = b.seen.sent.length;
  await b.say({ event: 'autosave', xml: '5' });
  await b.say({ event: 'autosave', xml: '6' });
  free();
  await b.settle();
  assert.deepEqual(b.seen.writes, ['1', '4', '5']);
  assert.equal(b.seen.sent.length, told);
  await b.pass(WRITE_EVERY_MS);
  assert.equal(text(b.file.content), '6');
  assert.equal(b.seen.sent.length, told + 1);
});

test('leaving writes what waits at once', async () => {
  const b = box();
  await b.say({ event: 'init' });
  await b.say({ event: 'autosave', xml: '1' });
  await b.say({ event: 'autosave', xml: '2' });
  await b.exchange.flush();
  assert.equal(text(b.file.content), '2');
  assert.equal(b.exchange.unsaved, false);
  // Also what came while a write was under way.
  const free = b.hold();
  await b.pass(WRITE_EVERY_MS);
  await b.say({ event: 'autosave', xml: '3' });
  await b.say({ event: 'autosave', xml: '4' });
  const flushed = b.exchange.flush();
  free();
  await flushed;
  assert.equal(text(b.file.content), '4');
  assert.equal(b.exchange.unsaved, false);
});

test('a file that changed elsewhere is never written over, and saving stops', async () => {
  const b = box();
  await b.say({ event: 'init' });
  b.file.content = bytes('theirs');
  b.file.version = 7;
  await b.say({ event: 'save', xml: 'mine' });
  assert.equal(b.seen.states.at(-1), 'changed');
  await b.pass(WRITE_EVERY_MS);
  await b.say({ event: 'save', xml: 'mine 2' });
  await b.exchange.flush();
  assert.equal(text(b.file.content), 'theirs');
  assert.equal(b.seen.writes.length, 1);
  assert.equal(b.exchange.unsaved, true);
  assert.equal(b.seen.sent.length, 1);
});

test('without a connection the write is tried again; one that landed unheard is not taken for someone else\'s', async () => {
  const b = box();
  await b.say({ event: 'init' });
  b.trouble.push({ error: new DriveError('network', 0) }, { error: new DriveError('network', 0), lands: true });
  await b.say({ event: 'save', xml: '1' });
  assert.equal(b.seen.states.at(-1), 'retrying');
  assert.equal(b.exchange.unsaved, true);
  await b.pass(WRITE_EVERY_MS);
  assert.equal(text(b.file.content), '1');
  await b.say({ event: 'autosave', xml: '2' });
  await b.pass(WRITE_EVERY_MS);
  await b.pass(WRITE_EVERY_MS);
  assert.equal(text(b.file.content), '2');
  assert.equal(b.seen.states.at(-1), 'saved');
  assert.equal(b.seen.states.includes('changed'), false);
});

test('a refused write (no space, no right) stops with its reason', async () => {
  const b = box();
  await b.say({ event: 'init' });
  b.trouble.push({ error: new DriveError('too_large', 413) });
  await b.say({ event: 'save', xml: '1' });
  assert.equal(b.seen.states.at(-1), 'failed');
  await b.pass(WRITE_EVERY_MS);
  assert.equal(b.seen.writes.length, 1);
  assert.equal(text(b.exchange.latest), '1');
});

test('read only: the app is told so, and what it saves is left out', async () => {
  const b = box({ write: false });
  await b.say({ event: 'init' });
  assert.equal((b.seen.sent[0] as { readOnly: boolean }).readOnly, true);
  await b.say({ event: 'save', xml: '1' });
  assert.deepEqual(b.seen.writes, []);
});

test('nothing is written before the file was sent, nor from a message without the file', async () => {
  const b = box();
  await b.say({ event: 'save', xml: '' });
  await b.say({ event: 'init' });
  await b.say({ event: 'save' });
  await b.say({ event: 'save', xml: { not: 'text' } });
  await b.say({ event: 'other', xml: '1' });
  await b.say('not json');
  await b.say('[1]');
  await b.exchange.take({ event: 'save', xml: '1' });
  assert.deepEqual(b.seen.writes, []);
});

test('the app\'s close goes back, after what the same message saved', async () => {
  const b = box({ contract: { ...contract, save: [{ match: { event: 'exit' }, field: 'xml' }] } });
  await b.say({ event: 'init' });
  await b.say({ event: 'exit', xml: '9' });
  assert.equal(b.seen.closed, 1);
  assert.equal(text(b.file.content), '9');
});

test('plain objects, data addresses, and values that are not text', async () => {
  const b = box({ mime: 'image/png', content: 'PNG', contract: { ready: { is: { ready: true } }, load: { data: ['${open.dataurl}'], type: '${open.type}', keep: 'a ${open.text}' },
    save: [{ match: { did: 'save', part: 1 }, field: 'data' }], encoding: 'object' } });
  await b.exchange.take({ is: { ready: true } });
  assert.deepEqual(b.seen.sent, [{ object: { data: ['data:image/png;base64,UE5H'], type: 'drawio', keep: 'a ${open.text}' } }]);
  await b.exchange.take({ did: 'save', part: 1, data: 'data:image/png;base64,/wAB' });
  await b.settle();
  assert.deepEqual([...b.file.content], [255, 0, 1]);
  assert.equal(b.seen.sent.length, 1);
});

test('saved values: text stays text, data addresses are decoded, a broken one is refused', () => {
  assert.equal(text(savedContent('data: 5 apples, 3 pears')!), 'data: 5 apples, 3 pears');
  assert.equal(text(savedContent('data:text/plain;charset=utf-8,a%20b')!), 'a b');
  assert.equal(savedContent('data:image/png;base64,***'), null);
  assert.equal(savedContent(5), null);
  assert.deepEqual(fillMessage({ a: [1, null, '${x}'] }, { '${x}': () => true }), { a: [1, null, true] });
});

test('a file that can\'t be read is said, and a view that is gone says nothing more', async () => {
  const failed: unknown[] = [];
  const io = { post: () => assert.fail('nothing to send'), read: async () => { throw new DriveError('not_found', 404); }, write: async () => '', revive: async () => false, close: () => {}, state: () => {},
    failed: (error: unknown) => failed.push(error), later: () => 0, forget: () => {}, now: () => 0 };
  await new Exchange(contract, { name: 'a', type: 'a', write: true, mime: '' }, io).take('{"event":"init"}');
  assert.equal(failed.length, 1);
  const gone = new Exchange(contract, { name: 'a', type: 'a', write: true, mime: '' }, io);
  gone.stop();
  await gone.take('{"event":"init"}');
  assert.equal(failed.length, 1);
});

test('a file Drive closed while the computer slept is opened again for the save', async () => {
  const b = box();
  await b.say({ event: 'init' });
  b.trouble.push({ error: new DriveError('not_found', 404) });
  b.revivals.push(true);
  await b.say({ event: 'save', xml: '1' });
  assert.equal(text(b.file.content), '1');
  assert.equal(b.seen.states.at(-1), 'saved');
  // Later once more; and with no connection just then, it is tried again.
  b.trouble.push({ error: new DriveError('not_found', 404) }, { error: new DriveError('not_found', 404) });
  b.revivals.push(new DriveError('network', 0), true);
  await b.pass(WRITE_EVERY_MS);
  await b.say({ event: 'save', xml: '2' });
  assert.equal(b.seen.states.at(-1), 'retrying');
  await b.pass(WRITE_EVERY_MS);
  assert.equal(text(b.file.content), '2');
});

test('a file that is really gone stops the saving with its reason', async () => {
  for (const revival of [true, false]) {
    const b = box();
    await b.say({ event: 'init' });
    b.trouble.push({ error: new DriveError('not_found', 404) }, { error: new DriveError('not_found', 404) });
    b.revivals.push(revival);
    await b.say({ event: 'save', xml: '1' });
    assert.equal(b.seen.states.at(-1), 'failed');
    assert.equal(b.exchange.unsaved, true);
    await b.pass(WRITE_EVERY_MS);
    assert.equal(b.seen.writes.length, revival ? 2 : 1);
  }
});

test('leaving right after an answer was lost still writes the last changes', async () => {
  for (const error of [new DriveError('network', 0), new DriveError('other', 502)]) {
    const b = box();
    await b.say({ event: 'init' });
    b.trouble.push({ error, lands: true });
    await b.say({ event: 'autosave', xml: '1' });
    await b.say({ event: 'autosave', xml: '2' });
    await b.exchange.flush();
    assert.equal(text(b.file.content), '2');
    assert.equal(b.exchange.unsaved, false);
    assert.equal(b.seen.states.includes('changed'), false);
  }
});

test('several answers lost in a row: whichever landed is this page\'s own', async () => {
  const b = box();
  await b.say({ event: 'init' });
  b.trouble.push({ error: new DriveError('network', 0), lands: true }, { error: new DriveError('network', 0) });
  await b.say({ event: 'autosave', xml: '1' });
  await b.say({ event: 'autosave', xml: '<a/>' }); // (back to how the file was: still a change to what landed)
  await b.pass(WRITE_EVERY_MS);
  await b.pass(WRITE_EVERY_MS);
  assert.equal(text(b.file.content), '<a/>');
  assert.equal(b.seen.states.at(-1), 'saved');
});

test('a page that goes sends the newest content without waiting', async () => {
  const b = box();
  await b.say({ event: 'init' });
  b.exchange.lastBreath();
  assert.deepEqual(b.seen.writes, []);
  await b.say({ event: 'autosave', xml: '1' });
  await b.say({ event: 'autosave', xml: '2' });
  b.exchange.lastBreath();
  await b.settle();
  assert.deepEqual(b.seen.writes, ['1', '2 (last)']);
  assert.equal(b.timers.size, 0);
  // With a write under way the version is not known, and that write must not win.
  const c = box();
  await c.say({ event: 'init' });
  const free = c.hold();
  await c.say({ event: 'autosave', xml: '1' });
  await c.say({ event: 'autosave', xml: '2' });
  c.exchange.lastBreath();
  await c.settle();
  assert.deepEqual(c.seen.writes, ['1', '2 (last, over any)']);
  free();
  await c.settle();
  assert.equal(text(c.file.content), '2');
  // Not over someone else's version.
  const d = box();
  await d.say({ event: 'init' });
  d.file.version = 7;
  await d.say({ event: 'save', xml: 'mine' });
  d.exchange.lastBreath();
  assert.equal(d.seen.writes.length, 1);
});

test('a file that is no text is not given to an app that takes text', async () => {
  const file = { content: Uint8Array.of(0x89, 0x50, 0xff), version: '"1"' };
  const failed: unknown[] = [];
  const sent: unknown[] = [];
  const io = { post: (message: unknown) => sent.push(message), read: async () => file, write: async () => '', revive: async () => true, close: () => {}, state: () => {},
    failed: (error: unknown) => failed.push(error), later: () => 0, forget: () => {}, now: () => 0 };
  const open = { name: 'a', type: 'a', write: true, mime: 'image/png' };
  await new Exchange(contract, open, io).take('{"event":"init"}');
  assert.equal((failed[0] as DriveError).code, 'not_text');
  assert.equal(sent.length, 0);
  await new Exchange({ ...contract, load: { png: ['${open.dataurl}'] } }, open, io).take('{"event":"init"}');
  assert.equal(failed.length, 1);
  assert.equal(sent.length, 1);
});

test('leaving during a slow write waits for the one after it too', async () => {
  const b = box();
  await b.say({ event: 'init' });
  const first = b.hold();
  await b.say({ event: 'autosave', xml: '1' });
  await b.say({ event: 'autosave', xml: '2' });
  await b.pass(WRITE_EVERY_MS * 2);
  let done = false;
  const flushed = b.exchange.flush().then(() => { done = true; });
  const second = b.hold();
  first();
  await b.settle();
  assert.deepEqual(b.seen.writes, ['1', '2']);
  assert.equal(done, false);
  second();
  await flushed;
  assert.equal(b.exchange.unsaved, false);
  // With no connection it gives up after one more try, and saving goes on by itself.
  b.trouble.push({ error: new DriveError('network', 0) }, { error: new DriveError('network', 0) });
  await b.pass(WRITE_EVERY_MS);
  await b.say({ event: 'autosave', xml: '3' });
  await b.exchange.flush();
  assert.equal(b.exchange.unsaved, true);
  await b.pass(WRITE_EVERY_MS);
  assert.equal(text(b.file.content), '3');
});

test('the person\'s own copy has what they did after saving stopped', async () => {
  const b = box();
  await b.say({ event: 'init' });
  b.file.version = 7;
  await b.say({ event: 'save', xml: 'mine' });
  await b.say({ event: 'autosave', xml: 'mine, later' });
  await b.pass(WRITE_EVERY_MS);
  assert.equal(text(b.exchange.latest), 'mine, later');
  assert.equal(b.seen.writes.length, 1);
});

/** An editor that hands its file over a while after a change, and says so. */
const telling: MessageContract = { ...contract, changed: { event: 'dirty' }, clean: { event: 'pristine' } };
/** Going back as the page does it: ten seconds for what is not written yet, then the question. */
async function goBack(b: ReturnType<typeof box>) {
  const went = { closed: false, asked: false };
  if (!b.exchange.unsaved) return { went: Object.assign(went, { closed: true }), late: async () => {} };
  let slow = false;
  const done = b.exchange.finish().then(() => { if (!slow) went[b.exchange.unsaved ? 'asked' : 'closed'] = true; });
  await b.settle();
  return { went, late: async () => { slow = true; if (!went.closed) went.asked = b.exchange.unsaved; await Promise.race([done, b.settle()]); } };
}

test('changes the app says it has are waited for on the way back, and written before it closes', async () => {
  const b = box({ contract: telling });
  await b.say({ event: 'init' });
  assert.equal(b.exchange.unsaved, false);
  await b.say({ event: 'dirty' });
  assert.equal(b.exchange.unsaved, true);
  const { went } = await goBack(b);
  await b.pass(2000);
  assert.deepEqual(went, { closed: false, asked: false });
  await b.say({ event: 'save', xml: '<b/>' });
  assert.equal(text(b.file.content), '<b/>');
  assert.deepEqual(went, { closed: true, asked: false });
  // Also right after another write, whose five seconds are not waited for.
  await b.say({ event: 'dirty' });
  const again = await goBack(b);
  await b.say({ event: 'autosave', xml: '<c/>' });
  assert.equal(text(b.file.content), '<c/>');
  assert.equal(again.went.closed, true);
});

test('an app that says it has changes and never hands them over: the question comes, and nothing is written', async () => {
  const b = box({ contract: telling });
  await b.say({ event: 'init' });
  await b.say({ event: 'dirty' });
  const { went, late } = await goBack(b);
  await b.pass(10_000);
  await late();
  assert.deepEqual(went, { closed: false, asked: true });
  assert.deepEqual([b.seen.writes, b.exchange.unwritten], [[], false]);
  // The page that goes sends only what the app handed over: nothing.
  b.exchange.lastBreath();
  assert.deepEqual(b.seen.writes, []);
  // The person stayed: what comes later is written all the same.
  await b.say({ event: 'save', xml: '<b/>' });
  assert.equal(text(b.file.content), '<b/>');
  assert.equal(b.exchange.unsaved, false);
});

test('an app that takes its changes back is left at once', async () => {
  const b = box({ contract: telling });
  await b.say({ event: 'init' });
  await b.say({ event: 'dirty' });
  const { went } = await goBack(b);
  await b.say({ event: 'pristine' });
  assert.deepEqual(went, { closed: true, asked: false });
  await b.say({ event: 'dirty' });
  await b.say({ event: 'pristine' });
  assert.equal((await goBack(b)).went.closed, true);
  // Ready again, it has the file as it was saved: what it did not hand over is gone from it.
  await b.say({ event: 'dirty' });
  await b.say({ event: 'init' });
  assert.equal(b.exchange.unsaved, false);
});

test('changes after a save count until they are handed over too, and "saved" is not said of them', async () => {
  const b = box({ contract: telling });
  await b.say({ event: 'init' });
  const free = b.hold();
  await b.say({ event: 'save', xml: '1' });
  await b.say({ event: 'dirty' });
  free();
  await b.settle();
  assert.equal(text(b.file.content), '1');
  assert.equal(b.exchange.unsaved, true);
  assert.deepEqual(b.seen.states, ['saving', 'clean']);
  // "clean" is the app's word on what it has, not on a write under way.
  await b.pass(WRITE_EVERY_MS);
  const slow = b.hold();
  await b.say({ event: 'save', xml: '2' });
  await b.say({ event: 'pristine' });
  assert.equal(b.exchange.unsaved, true);
  slow();
  await b.settle();
  assert.equal(b.exchange.unsaved, false);
  // Saving that stopped (someone else changed the file) is not waited for.
  b.file.version = 70;
  await b.pass(WRITE_EVERY_MS);
  await b.say({ event: 'save', xml: '3' });
  await b.say({ event: 'dirty' });
  const { went } = await goBack(b);
  assert.deepEqual(went, { closed: false, asked: true });
});

test('to look at only, or without the two messages in the manifest, an app\'s "changed" is nothing', async () => {
  for (const b of [box({ contract: telling, write: false }), box()]) {
    await b.say({ event: 'init' });
    await b.say({ event: 'dirty' });
    assert.equal(b.exchange.unsaved, false);
    assert.deepEqual(b.seen.states, []);
  }
});

test('nobody is signed in any more: the app\'s changes wait, and are written once someone is', async () => {
  const b = box();
  await b.say({ event: 'init' });
  b.trouble.push({ error: new DriveError('not_found', 404) }, { error: new DriveError('not_found', 404) });
  b.revivals.push(new DriveError('sign_in', 401), true);
  await b.say({ event: 'save', xml: '1' });
  assert.equal(b.seen.states.at(-1), 'retrying');
  assert.equal(b.exchange.unsaved, true);
  await b.pass(WRITE_EVERY_MS);
  assert.equal(text(b.file.content), '1');
  assert.equal(b.seen.states.at(-1), 'saved');
});

test('the file is no longer open here: nothing more is written, and what the app has stays for the person\'s own copy', async () => {
  const b = box();
  await b.say({ event: 'init' });
  await b.say({ event: 'save', xml: '1' });
  await b.say({ event: 'save', xml: '2' });
  const gone = new DriveError('not_found', 404);
  b.exchange.halt(gone);
  assert.equal(b.seen.states.at(-1), 'failed');
  await b.pass(WRITE_EVERY_MS * 2);
  await b.say({ event: 'save', xml: '3' });
  await b.pass(WRITE_EVERY_MS * 2);
  assert.deepEqual([b.seen.writes, text(b.exchange.latest), b.exchange.unsaved], [['1'], '3', true]);
  // With nothing unwritten there is nothing to say.
  const quiet = box();
  await quiet.say({ event: 'init' });
  quiet.exchange.halt(gone);
  assert.deepEqual(quiet.seen.states, []);
});

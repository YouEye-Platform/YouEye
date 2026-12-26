/**
 * Bridges and network ACLs kept while Incus's events are watched (lib/incus/kept-reads.ts): reused until an event, a
 * change of this process or the end of the stream says otherwise.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';

import {
  forgetKeptReads, incusEventsLive, incusEventsWatched, KEPT_READ_MS, keptIncusAnswer, keptIncusRead, noteIncusEvent, readAndKeep,
} from '../src/lib/incus/kept-reads';
import { aclChangedBy, announceIncusChange, networkChangedBy } from '../src/lib/incus/network-changes';

const BRIDGE = '/1.0/networks/yeapp1';
const ACL = '/1.0/network-acls/ye-app-notes-egress';
const answer = (value: string) => ({ type: 'sync', status_code: 200, metadata: { value } });

let asked: string[] = [];
const read = (path: string, value = 'one') => keptIncusRead(path, async () => { asked.push(path); return answer(value); });

beforeEach(() => { asked = []; incusEventsWatched(true, Date.now() - 60_000); });
afterEach(() => incusEventsWatched(false));

test('a bridge and an ACL are asked once; anything else each time', async () => {
  for (let i = 0; i < 3; i++) { await read(BRIDGE); await read(ACL); await read('/1.0/instances/app-notes'); await read(`${BRIDGE}/leases`); }
  assert.deepEqual(asked, [BRIDGE, ACL, '/1.0/instances/app-notes', `${BRIDGE}/leases`,
    '/1.0/instances/app-notes', `${BRIDGE}/leases`, '/1.0/instances/app-notes', `${BRIDGE}/leases`]);
  const mine = await read(BRIDGE);
  mine.metadata.value = 'changed by the reader';
  assert.equal((await read(BRIDGE)).metadata.value, 'one', 'each reader has its own copy');
});

test('an event about it, and only that, has it read again', async () => {
  await read(BRIDGE); await read(ACL); asked = [];
  noteIncusEvent({ action: 'instance-started', source: '/1.0/instances/app-notes' });
  noteIncusEvent({ action: 'network-updated', source: '/1.0/networks/yeapp2?project=default' });
  await read(BRIDGE); await read(ACL);
  assert.deepEqual(asked, []);
  noteIncusEvent({ action: 'network-acl-updated', source: `${ACL}?project=default` });
  await read(BRIDGE); await read(ACL);
  assert.deepEqual(asked, [ACL]);
  noteIncusEvent({ action: 'network-updated', source: `${BRIDGE}?project=default` });
  await read(BRIDGE);
  assert.deepEqual(asked, [ACL, BRIDGE]);
  noteIncusEvent({ action: 'network-renamed', source: '/1.0/networks/yeapp9?project=default' });
  await read(BRIDGE); await read(ACL);
  assert.deepEqual(asked, [ACL, BRIDGE, BRIDGE, ACL], 'a rename forgets all: the old name is not in it');
});

test('a change of this process has it read again before its event comes', async () => {
  await read(BRIDGE); await read(ACL); asked = [];
  announceIncusChange({ network: 'yeapp1' });
  await read(BRIDGE); await read(ACL);
  assert.deepEqual(asked, [BRIDGE]);
  announceIncusChange({ acl: 'ye-app-notes-egress' });
  await read(BRIDGE); await read(ACL);
  assert.deepEqual(asked, [BRIDGE, ACL]);
  announceIncusChange({ network: null });
  await read(BRIDGE);
  assert.deepEqual(asked, [BRIDGE, ACL, BRIDGE]);
  forgetKeptReads(ACL);
  await read(ACL);
  assert.deepEqual(asked, [BRIDGE, ACL, BRIDGE, ACL]);
});

test('an answer asked before a change is given and not kept', async () => {
  const asking = keptIncusRead(BRIDGE, async () => {
    noteIncusEvent({ action: 'network-updated', source: BRIDGE });
    return answer('from before');
  });
  assert.equal((await asking).metadata.value, 'from before');
  assert.equal(keptIncusAnswer(BRIDGE), undefined);
});

test('without the event stream, and in its first seconds, nothing is kept', async () => {
  await read(BRIDGE);
  incusEventsWatched(false);
  assert.equal(incusEventsLive(), false);
  await read(BRIDGE); await read(BRIDGE);
  incusEventsWatched(true);
  assert.equal(incusEventsLive(), false);
  await read(BRIDGE); await read(BRIDGE);
  assert.equal(asked.length, 5);
  assert.equal(incusEventsLive(Date.now() + 5_000), true);
});

test('errors are not kept, and a kept answer ends after its time without any event', async () => {
  await readAndKeep(BRIDGE, async () => ({ type: 'error', error_code: 404 }));
  assert.equal(keptIncusAnswer(BRIDGE), undefined);
  await read(BRIDGE);
  assert.ok(keptIncusAnswer(BRIDGE, Date.now() + KEPT_READ_MS - 1_000));
  assert.equal(keptIncusAnswer(BRIDGE, Date.now() + 2 * KEPT_READ_MS + 1_000), undefined);
});

test('which requests change an ACL', () => {
  assert.equal(aclChangedBy('PUT', '/1.0/network-acls/ye-a'), 'ye-a');
  assert.equal(aclChangedBy('DELETE', '/1.0/network-acls/ye-a?project=default'), 'ye-a');
  assert.equal(aclChangedBy('POST', '/1.0/network-acls', { name: 'ye-b' }), 'ye-b');
  assert.equal(aclChangedBy('GET', '/1.0/network-acls/ye-a'), undefined);
  assert.equal(aclChangedBy('PUT', '/1.0/networks/yeapp1'), undefined);
  assert.equal(networkChangedBy('PUT', '/1.0/network-acls/ye-a'), undefined);
});

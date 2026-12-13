import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SpineAPIError } from '../src/lib/spine/client';
import { stagingFreeBytes } from '../src/lib/spine/free-space';

test('staging gets what Spine counts as free outside the system reserve, statfs when Spine cannot say', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'staging-free-'));
  try {
    const stats = await statfs(folder);
    const local = Number(stats.bavail) * Number(stats.bsize);
    assert.ok(local > 1);
    // statfs moves a little while other programs write: about local.
    const aboutLocal = (value: number) => assert.ok(Math.abs(value - local) < 256 * 1024 ** 2, `${value} is not about ${local}`);
    const asked: string[] = [];
    // Spine leaves the reserve out: less than statfs.
    assert.equal(await stagingFreeBytes(folder, async p => { asked.push(p); return { free_bytes: 1 }; }), 1);
    assert.deepEqual(asked, [folder]);
    // Never more than statfs.
    aboutLocal(await stagingFreeBytes(folder, async () => ({ free_bytes: local * 4 })));
    // A Spine before the reserve (404), an error or a wrong answer: statfs.
    aboutLocal(await stagingFreeBytes(folder, async () => { throw new SpineAPIError('not found', 404); }));
    aboutLocal(await stagingFreeBytes(folder, async () => { throw new Error('socket'); }));
    aboutLocal(await stagingFreeBytes(folder, async () => ({ free_bytes: -1 })));
    aboutLocal(await stagingFreeBytes(folder, async () => ({} as { free_bytes: number })));
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

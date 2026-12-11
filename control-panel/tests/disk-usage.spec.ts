import test from 'node:test';
import assert from 'node:assert/strict';
import type { StatsFs } from 'node:fs';
import { diskUsagePercent, fullestDiskUsage } from '../src/lib/health/disk-usage';

const fs = (blocks: number, bfree: number, bavail: number) => ({ blocks, bfree, bavail, bsize: 4096 } as StatsFs);

test('disk usage is df Use%: used over used plus available, rounded up', () => {
  // 100 blocks, 30 free, 25 of them available to ordinary users: 70 / 95 = 73.7 -> 74.
  assert.equal(diskUsagePercent('/', () => fs(100, 30, 25)), 74);
  assert.equal(diskUsagePercent('/', () => fs(100, 100, 100)), 0);
  assert.equal(diskUsagePercent('/', () => fs(100, 5, 0)), 100);
  assert.equal(diskUsagePercent('/', () => fs(0, 0, 0)), null);
  assert.equal(diskUsagePercent('/', () => { throw new Error('ENOENT'); }), null);
});

test('the watcher takes the fullest file system it can read', () => {
  const table: Record<string, StatsFs> = { '/': fs(100, 60, 60), '/var/lib/youeye': fs(1000, 40, 40) };
  assert.equal(fullestDiskUsage(['/', '/var/lib/youeye'], (p) => table[p]), 96);
  assert.equal(fullestDiskUsage(['/', '/missing'], (p) => { if (!table[p]) throw new Error('ENOENT'); return table[p]; }), 40);
  assert.equal(fullestDiskUsage(['/missing'], () => { throw new Error('ENOENT'); }), null);
});

test('the real statfs reads this machine', () => {
  const usage = diskUsagePercent('/');
  assert.ok(usage !== null && usage >= 0 && usage <= 100);
});

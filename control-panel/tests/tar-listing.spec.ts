// Run: node --import tsx --test tests/tar-listing.spec.ts
// The Control Panel lists a tar archive itself (its image has no tar): the same names, types, sizes and link targets
// as GNU tar, in every format GNU tar writes, plain or gzip; a broken archive is an error.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';

import { tarEntries, type TarEntry } from '../src/lib/market/tar-listing';
import { inspectMarketNativeArchive } from '../src/lib/market/native-artifact';

const run = promisify(execFile);

async function list(path: string): Promise<TarEntry[]> {
  const entries: TarEntry[] = [];
  for await (const entry of tarEntries(path)) entries.push(entry);
  return entries;
}

async function withPayload(work: (root: string, payload: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'youeye-tar-listing-'));
  try {
    const payload = join(root, 'payload');
    const deep = join(payload, 'node_modules', '.pnpm', 'a'.repeat(60), 'node_modules', 'b'.repeat(60));
    await mkdir(deep, { recursive: true });
    await writeFile(join(payload, 'server.js'), 'console.log("ready")\n');
    await writeFile(join(deep, `${'c'.repeat(90)}.js`), 'x'.repeat(1500));
    await writeFile(join(payload, 'empty'), '');
    await symlink(`.pnpm/${'a'.repeat(60)}/node_modules/${'b'.repeat(60)}/${'c'.repeat(90)}.js`, join(payload, 'node_modules', 'long-link'));
    await work(root, payload);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** GNU tar's own view: names, then `type size` from the verbose listing. */
async function gnuView(archive: string) {
  const names = (await run('tar', ['-tf', archive], { env: { ...process.env, LC_ALL: 'C' } })).stdout.split('\n').filter(Boolean);
  const verbose = (await run('tar', ['--numeric-owner', '-tvf', archive], { env: { ...process.env, LC_ALL: 'C' } })).stdout.split('\n').filter(Boolean);
  return names.map((name, i) => {
    const line = verbose[i];
    const link = line.indexOf(' -> ');
    return { name, type: line[0], size: Number(/^\S+\s+\S+\s+(\d+)\s+/.exec(line)![1]), link: link >= 0 ? line.slice(link + 4) : '' };
  });
}

const letter = { file: '-', directory: 'd', symlink: 'l', hardlink: 'h', other: '?' } as const;

test('every GNU tar format, plain and gzip, lists as GNU tar lists it', async () => {
  await withPayload(async (root, payload) => {
    for (const format of ['gnu', 'posix', 'ustar', 'oldgnu']) {
      for (const gzip of [false, true]) {
        const archive = join(root, `${format}${gzip ? '.tar.gz' : '.tar'}`);
        const args = ['-c', ...(gzip ? ['-z'] : []), `--format=${format}`, '-f', archive, '-C', payload, '.'];
        try {
          await run('tar', args);
        } catch (error) {
          // ustar can't hold the long names; that is GNU tar's refusal, not ours.
          if (format === 'ustar') continue;
          throw error;
        }
        const ours = (await list(archive)).map(e => ({ name: e.name, type: letter[e.type], size: e.type === 'file' ? e.size : 0, link: e.linkname && e.type === 'symlink' ? e.linkname : '' }));
        const theirs = (await gnuView(archive)).map(e => ({ ...e, size: e.type === '-' ? e.size : 0 }));
        assert.deepEqual(ours, theirs, `${format}${gzip ? ' gzip' : ''}`);
      }
    }
  });
});

test('a cut archive, a wrong checksum and a non-tar file are errors, never a short listing', async () => {
  await withPayload(async (root, payload) => {
    const archive = join(root, 'cut.tar');
    await run('tar', ['-cf', archive, '-C', payload, '.']);
    const whole = await readFile(archive);
    await truncate(archive, 1024 + 700);
    await assert.rejects(list(archive), /ends inside a file|checksum/);
    const bad = Buffer.from(whole);
    bad[0] ^= 0x01;
    await writeFile(archive, bad);
    await assert.rejects(list(archive), /checksum/);
    await writeFile(archive, Buffer.from('not a tar archive at all'.repeat(40)));
    await assert.rejects(list(archive), /checksum|ends inside|not octal/);
    await assert.rejects(inspectMarketNativeArchive(archive, 'server.js'), /not a readable tar archive/);
  });
});

/** One ustar header block. */
function header(name: string, flag: string, size: number, linkname = ''): Buffer {
  const block = Buffer.alloc(512);
  block.write(name, 0, 'utf8');
  block.write('0000644\0', 100); block.write('0000000\0', 108); block.write('0000000\0', 116);
  block.write(size.toString(8).padStart(11, '0') + '\0', 124);
  block.write('00000000000\0', 136);
  block.write(flag, 156);
  block.write(linkname, 157);
  block.write('ustar\0', 257); block.write('00', 263);
  block.write('        ', 148);
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return block;
}

test('a link or folder whose size claims content is refused: GNU tar would pass over what another reader lists', async () => {
  const root = await mkdtemp(join(tmpdir(), 'youeye-tar-listing-'));
  try {
    const end = Buffer.alloc(1024);
    // A symlink claiming one block, and in that block a header GNU tar never reads.
    const hidden = Buffer.concat([header('server.js', '0', 0), header('link', '2', 512, 'server.js'), header('hidden.js', '0', 0), end]);
    const archive = join(root, 'hidden.tar');
    await writeFile(archive, hidden);
    await assert.rejects(list(archive), /symlink entry that claims content \(link\)/);
    for (const [flag, type] of [['1', 'hardlink'], ['5', 'directory']]) {
      await writeFile(archive, Buffer.concat([header('entry', flag, 512, flag === '1' ? 'server.js' : ''), Buffer.alloc(512), end]));
      await assert.rejects(list(archive), new RegExp(`${type} entry that claims content`));
    }
    // The same entries with no size are listed, and so is a file's content.
    await writeFile(archive, Buffer.concat([header('server.js', '0', 3), Buffer.from('abc'.padEnd(512, '\0')), header('link', '2', 0, 'server.js'), header('dir/', '5', 0), end]));
    assert.deepEqual((await list(archive)).map(e => `${e.type} ${e.name} ${e.size}`), ['file server.js 3', 'symlink link 0', 'directory dir/ 0']);
    // GNU tar reads the refused one as we say: it lists no hidden.js.
    await writeFile(archive, hidden);
    const { stdout } = await run('tar', ['-tf', archive]);
    assert.doesNotMatch(stdout, /hidden\.js/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the package inspection reads long names: a deep package with server.js passes, its sizes are counted', async () => {
  await withPayload(async (root, payload) => {
    const archive = join(root, 'standalone.tar');
    await run('tar', ['-cf', archive, '-C', payload, '.']);
    await inspectMarketNativeArchive(archive, 'server.js');
    const files = (await list(archive)).filter(e => e.type === 'file');
    assert.deepEqual(files.map(e => e.size).sort((a, b) => a - b), [0, 21, 1500]);
  });
});

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FIRST_GRAVITY, FIRST_GRAVITY_SCRIPT, GRAVITY_FIRST_RUN, GRAVITY_PENDING, HOURLY_GRAVITY_LINE, withFirstGravity, withHourlyGravity } from '../src/lib/infrastructure/pihole-first-gravity';
import { SYSTEM_IMAGES } from '../src/lib/infrastructure/system-images';

// `/usr/bin/bash_functions.sh` of the pinned image (Pi-hole Core v6.7, sha256 b753c18d…). Refresh it with the pin.
const fixture = path.join(process.cwd(), 'tests/fixtures', `pihole-${SYSTEM_IMAGES.pihole.version}-bash_functions.sh`);

function run(file: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<{ code: number; out: string }> {
  return new Promise(resolve => execFile(file, args, { env, timeout: 20_000 }, (error, stdout, stderr) =>
    resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, out: stdout + stderr })));
}

async function bashSyntaxOK(script: string): Promise<boolean> {
  const dir = await mkdtemp(path.join(tmpdir(), 'youeye-pihole-gravity-'));
  try {
    const file = path.join(dir, 'script.sh');
    await writeFile(file, script, { mode: 0o600 });
    return (await run('bash', ['-n', file])).code === 0;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("Pi-hole's start runs the first-gravity script in place of its one first `pihole -g`, and nothing else changes", async () => {
  const original = readFileSync(fixture, 'utf8');
  const edited = withFirstGravity(original)!;
  assert.ok(edited);
  // The one run replaced, and the check added just before the start looks for the database.
  assert.equal(edited, original.replace('        pihole -g\n', `        ${FIRST_GRAVITY}\n`)
    .replace('    if [ ! -f "${gravityDBfile}" ]; then\n', line => `    ${FIRST_GRAVITY} --check "\${gravityDBfile}"\n${line}`));
  assert.ok(await bashSyntaxOK(edited));
  assert.equal(withFirstGravity(edited), edited, 'edited once');
  assert.ok(await bashSyntaxOK(FIRST_GRAVITY_SCRIPT));
});

test('a start script of another form is left as it is', () => {
  const original = readFileSync(fixture, 'utf8');
  assert.equal(withFirstGravity(original.replace('        pihole -g\n', '')), null, 'no run');
  assert.equal(withFirstGravity(original.replace('        pihole -g\n', '        pihole -g\n        pihole -g\n')), null, 'two runs');
  assert.equal(withFirstGravity(original.replace('Gravity will now be run', 'Gravity runs')), null, 'not the first-run branch');
  assert.equal(withFirstGravity(original.replace('        pihole -g\n', '        pihole -g || true\n')), null, 'another command');
  assert.equal(withFirstGravity(original.replace('if [ ! -f "${gravityDBfile}" ]; then', 'if ! has_gravity; then')), null, 'another look for the database');
});

/** The script with its fixed paths moved into `dir`, and stand-ins for the commands it runs. */
async function sandbox(online: boolean | 'third') {
  const dir = await mkdtemp(path.join(tmpdir(), 'youeye-first-gravity-'));
  const bin = path.join(dir, 'bin');
  await mkdir(bin);
  await mkdir(path.join(dir, 'etc'));
  await writeFile(path.join(dir, 'crontab.txt'), '2 4 * * 0 pihole updateGravity\n');
  const script = FIRST_GRAVITY_SCRIPT
    .replaceAll(path.dirname(GRAVITY_PENDING) + '/', path.join(dir, 'etc') + '/')
    .replaceAll('/usr/bin/crontab', 'crontab')
    .replaceAll('/crontab.txt', path.join(dir, 'crontab.txt'));
  const file = path.join(dir, 'youeye-first-gravity');
  await writeFile(file, script, { mode: 0o755 });
  const stub = async (name: string, body: string) => writeFile(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  await stub('timeout', 'shift; exec "$@"');
  // Lookups fail at once (no resolver yet, REFUSED, no route), or answer from the third try on.
  await stub('getent', online === true ? 'exit 0' : online === 'third'
    ? `echo x >>"${dir}/lookups-tried"; [ "$(wc -l <"${dir}/lookups-tried")" -ge 3 ]`
    : 'exit 2');
  await stub('sleep', `echo "$1" >>"${dir}/sleeps"`);
  // Pi-hole's gravity: records whether its DNS check (getent) passes where it runs, and what another lookup answers.
  await stub('pihole', `if getent hosts raw.githubusercontent.com; then echo dns-ok >>"${dir}/runs"; else echo dns-down >>"${dir}/runs"; fi
getent passwd pihole; echo "passwd $?" >>"${dir}/lookups"`);
  await stub('crontab', `cp "$1" "${dir}/installed"`);
  return { dir, file, env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` } };
}

test('with the internet, it is Pi-hole’s own first run', async () => {
  const box = await sandbox(true);
  try {
    assert.equal((await run(box.file, [], box.env)).code, 0);
    assert.equal(await readFile(path.join(box.dir, 'runs'), 'utf8'), 'dns-ok\n');
    await assert.rejects(stat(path.join(box.dir, 'etc', path.basename(GRAVITY_PENDING))));
    await assert.rejects(stat(path.join(box.dir, 'installed')));
    await assert.rejects(stat(path.join(box.dir, 'sleeps')), 'no wait when the first lookup answers');
  } finally {
    await rm(box.dir, { recursive: true, force: true });
  }
});

test('lookups that fail at once are paced: an answer on the third try is Pi-hole’s own first run', async () => {
  const box = await sandbox('third');
  try {
    assert.equal((await run(box.file, [], box.env)).code, 0);
    assert.equal(await readFile(path.join(box.dir, 'sleeps'), 'utf8'), '3\n3\n', 'three seconds between tries');
    await assert.rejects(stat(path.join(box.dir, 'etc', path.basename(GRAVITY_PENDING))), 'not taken for no internet');
    await assert.rejects(stat(path.join(box.dir, 'installed')));
  } finally {
    await rm(box.dir, { recursive: true, force: true });
  }
});

test('with no internet, gravity runs at once and an hourly check is added once', async () => {
  const box = await sandbox(false);
  try {
    const first = await run(box.file, [], box.env);
    assert.equal(first.code, 0, first.out);
    assert.equal(await readFile(path.join(box.dir, 'runs'), 'utf8'), 'dns-ok\n', "gravity's DNS wait is skipped");
    assert.equal(await readFile(path.join(box.dir, 'lookups'), 'utf8'), 'passwd 2\n', 'other lookups are the real getent');
    assert.equal((await readFile(path.join(box.dir, 'sleeps'), 'utf8')).split('\n').filter(Boolean).length, 9, 'ten tries, nine waits');
    await stat(path.join(box.dir, 'etc', path.basename(GRAVITY_PENDING)));
    const crontab = await readFile(path.join(box.dir, 'installed'), 'utf8');
    assert.match(crontab, /^2 4 \* \* 0 pihole updateGravity\n17 \* \* \* \* \[ -e .*youeye-gravity-pending \] && timeout 4 getent hosts raw\.githubusercontent\.com .* && setpriv --reuid=pihole --regid=pihole --init-groups env USER=pihole .* sh -c "pihole -g >\/var\/log\/pihole\/pihole_updateGravity\.log 2>&1" && rm -f .*youeye-gravity-pending\n$/);
    assert.equal((await run(box.file, [], box.env)).code, 0);
    assert.equal((await readFile(path.join(box.dir, 'crontab.txt'), 'utf8')).match(/youeye-gravity-pending \]/g)?.length, 1, 'added once');
  } finally {
    await rm(box.dir, { recursive: true, force: true });
  }
});

test('every new Pi-hole gets the hourly line once before its first start, and a rebuild keeps it', () => {
  // The pinned image's own crontab (`/crontab.txt`).
  const stock = readFileSync(path.join(process.cwd(), 'tests/fixtures', `pihole-${SYSTEM_IMAGES.pihole.version}-crontab.txt`), 'utf8');
  assert.match(stock, /pihole updateGravity/);
  const once = withHourlyGravity(stock);
  assert.equal(once, `${stock}${HOURLY_GRAVITY_LINE}\n`);
  assert.equal(withHourlyGravity(once), once, 'added once');
  assert.equal(withHourlyGravity('2 4 * * 0 pihole updateGravity'), `2 4 * * 0 pihole updateGravity\n${HOURLY_GRAVITY_LINE}\n`);
  // The first-gravity script's own line (when the edit before start did not happen) counts as the same line.
  assert.ok(FIRST_GRAVITY_SCRIPT.includes(`'${HOURLY_GRAVITY_LINE}'`));
  assert.ok(!HOURLY_GRAVITY_LINE.includes("'"), 'the script writes the line inside single quotes');
  const root = process.cwd();
  const deployer = readFileSync(path.join(root, 'src/lib/infrastructure/deployer.ts'), 'utf8');
  assert.match(deployer, /await prepareFirstGravity\(manifest\.containerName\);\s*await prepareHourlyGravity\(manifest\.containerName\);\s*await startOCIContainer\(manifest\.containerName\);/);
  const updater = readFileSync(path.join(root, 'src/lib/infrastructure/system-updater.ts'), 'utf8');
  const after = updater.slice(updater.indexOf('async function afterRebuild('), updater.indexOf('async function rebuildBack('));
  assert.match(after, /m\.prepareHourlyGravity\(plan\.containerName\)\)\s*\.catch\(/);
});

/** The hourly line's command as cron's `sh -c` runs it, its fixed paths moved into a folder, with stand-ins. */
async function hourly(options: { marker: boolean; online: boolean; gravity: 'ok' | 'fails' }) {
  const dir = await mkdtemp(path.join(tmpdir(), 'youeye-hourly-gravity-'));
  try {
    const bin = path.join(dir, 'bin');
    await mkdir(bin);
    await mkdir(path.join(dir, 'etc'));
    await mkdir(path.join(dir, 'log'));
    const marker = path.join(dir, 'etc', path.basename(GRAVITY_PENDING));
    if (options.marker) await writeFile(marker, '');
    const command = HOURLY_GRAVITY_LINE.replace(/^17 \* \* \* \* /, '')
      .replaceAll(GRAVITY_PENDING, marker)
      .replaceAll('/var/log/pihole/', path.join(dir, 'log') + '/');
    assert.notEqual(command, HOURLY_GRAVITY_LINE);
    const stub = async (name: string, body: string) => writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    await stub('timeout', 'shift; exec "$@"');
    await stub('getent', options.online ? 'exit 0' : 'exit 2');
    // setpriv: what it was asked, then the command after its options (env …), as the user it would switch to.
    await stub('setpriv', `echo "$*" >"${dir}/setpriv"; while [ "$1" != env ]; do shift; done; exec "$@"`);
    await stub('pihole', `echo "$* USER=$USER HOME=$HOME" >>"${dir}/runs"; echo "gravity output"; ${options.gravity === 'ok' ? 'exit 0' : 'exit 1'}`);
    const result = await run('/bin/sh', ['-c', command], { ...process.env, PATH: `${bin}:/usr/bin:/bin` });
    const read = (name: string) => readFile(path.join(dir, name), 'utf8').catch(() => null);
    return {
      code: result.code,
      setpriv: await read('setpriv'),
      runs: await read('runs'),
      log: await read(path.join('log', 'pihole_updateGravity.log')),
      marker: await stat(marker).then(() => true, () => false),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('the hourly line downloads the lists as the pihole user, its log too, and the marker goes only after a download', async () => {
  const done = await hourly({ marker: true, online: true, gravity: 'ok' });
  assert.equal(done.code, 0);
  assert.match(done.setpriv!, /^--reuid=pihole --regid=pihole --init-groups env USER=pihole HOME=\/home\/pihole PATH=\S+:\/usr\/sbin:\/usr\/local\/bin\/ sh -c pihole -g >\S+pihole_updateGravity\.log 2>&1\n$/);
  assert.equal(done.runs, '-g USER=pihole HOME=/home/pihole\n', "Pi-hole's gravity runs for the pihole user");
  assert.equal(done.log, 'gravity output\n', 'the log is written inside the switched command');
  assert.equal(done.marker, false);

  const failed = await hourly({ marker: true, online: true, gravity: 'fails' });
  assert.notEqual(failed.code, 0);
  assert.equal(failed.runs, '-g USER=pihole HOME=/home/pihole\n');
  assert.equal(failed.marker, true, 'a failed download keeps the marker for the next hour');

  const offline = await hourly({ marker: true, online: false, gravity: 'ok' });
  assert.equal(offline.runs, null);
  assert.equal(offline.setpriv, null);
  assert.equal(offline.marker, true);

  const none = await hourly({ marker: false, online: true, gravity: 'ok' });
  assert.equal(none.runs, null, 'no marker, nothing to do');
  assert.equal(none.setpriv, null);
});

/**
 * The pinned start script's own `migrate_gravity`, edited as a new container's is, with its fixed paths moved into a
 * folder and stand-ins for Pi-hole's commands. `cut` kills the whole start there, as a power cut or a container
 * recreated at that moment does; `boot` starts it again on the same data disk.
 */
async function firstStart() {
  const dir = await mkdtemp(path.join(tmpdir(), 'youeye-first-start-'));
  const bin = path.join(dir, 'bin');
  const etc = path.join(dir, 'etc');
  await mkdir(bin);
  await mkdir(etc);
  await writeFile(path.join(dir, 'crontab.txt'), `${HOURLY_GRAVITY_LINE}\n`);
  const moved = (text: string) => text.replaceAll('/etc/pihole', etc).replaceAll(FIRST_GRAVITY, path.join(bin, 'youeye-first-gravity'))
    .replaceAll('/opt/pihole/gravity.sh', path.join(bin, 'gravity.sh')).replaceAll('/usr/bin/crontab', 'crontab')
    .replaceAll('/crontab.txt', path.join(dir, 'crontab.txt'));
  await writeFile(path.join(bin, 'youeye-first-gravity'), moved(FIRST_GRAVITY_SCRIPT), { mode: 0o755 });
  const edited = withFirstGravity(readFileSync(fixture, 'utf8'))!;
  const branch = /^migrate_gravity\(\) \{\n[\s\S]*?^\}$/m.exec(edited)![0]
    .replace(/^\s*source \/etc\/\.pihole.*$/m, '        upgrade_gravityDB() { :; }');
  await writeFile(path.join(dir, 'start.sh'), `getFTLConfigValue() { echo ${etc}/gravity.db; }\n${moved(branch)}\nmigrate_gravity\n`);
  const stub = async (name: string, body: string) => writeFile(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  const cutAt = (place: string) => `[ "$CUT" = ${place} ] && kill -9 -- "-$(ps -o pgid= -p $$ | tr -d ' ')"`;
  await stub('timeout', 'shift; exec "$@"');
  await stub('crontab', 'exit 0');
  await stub('getent', `${cutAt('lookups')}\n[ -n "$ONLINE" ]`);
  await stub('sleep', 'exit 0');
  // The database: which lists it holds, and whether a gravity run finished on it.
  await stub('gravity.sh', `if [ "$1" = --newdb ]; then echo made >"${etc}/gravity.db"; ${cutAt('newdb')}; else echo "list $2" >>"${etc}/gravity.db"; fi; exit 0`);
  await stub('pihole', `${cutAt('gravity')}\necho "run with $(grep -c ^list "${etc}/gravity.db") lists" >>"${dir}/runs"\n[ -z "$FAILS" ] && echo gravity >>"${etc}/gravity.db"`);
  const boot = (options: { cut?: string; online?: boolean; fails?: boolean } = {}) => run('setsid', ['--wait', 'bash', path.join(dir, 'start.sh')], {
    ...process.env, PATH: `${bin}:/usr/bin:/bin`, CUT: options.cut ?? '', ONLINE: options.online ? '1' : '', FAILS: options.fails ? '1' : '',
  });
  const read = (file: string) => readFile(path.join(dir, file), 'utf8').catch(() => null);
  return { dir, boot, read, marker: () => stat(path.join(etc, path.basename(GRAVITY_PENDING))).then(() => true, () => false) };
}

for (const online of [false, true]) {
  for (const cut of ['newdb', 'lookups', 'gravity']) {
    test(`a first start cut short (${cut}, ${online ? 'online' : 'offline'}) is made again at the next one`, async () => {
      const box = await firstStart();
      try {
        const first = await box.boot({ cut, online });
        assert.notEqual(first.code, 0);
        assert.match((await box.read('etc/gravity.db'))!, /^made/, 'the database is there already');
        assert.equal(await box.read('runs'), null);
        const second = await box.boot({ online });
        assert.equal(second.code, 0, second.out);
        assert.equal(await box.read('runs'), 'run with 1 lists\n', second.out);
        assert.match((await box.read('etc/gravity.db'))!, /^made\nlist https:\/\/\S+\ngravity\n$/);
        assert.equal(await box.marker(), !online, 'offline, the lists wait for the hourly line');
        // Once made, it stays: another start changes nothing.
        const kept = await box.read('etc/gravity.db');
        assert.equal((await box.boot({ online })).code, 0);
        assert.equal(await box.read('etc/gravity.db'), kept);
        assert.equal(await box.read('runs'), 'run with 1 lists\n');
      } finally {
        await rm(box.dir, { recursive: true, force: true });
      }
    });
  }
}

test('a first download that fails online leaves the lists to the hourly line, and the next start goes on', async () => {
  const box = await firstStart();
  try {
    await box.boot({ online: true, fails: true });
    assert.equal(await box.marker(), true);
    const second = await box.boot({ online: true });
    assert.equal(second.code, 0);
    assert.match(second.out, /Existing gravity database found/);
    assert.equal(await box.read('runs'), 'run with 1 lists\n');
  } finally {
    await rm(box.dir, { recursive: true, force: true });
  }
});

test('a database Pi-hole has run on since is never removed, whatever marker an old first start left', async () => {
  const box = await firstStart();
  try {
    await box.boot({ cut: 'lookups' });
    // Started without the script since: the person's own lists, days later.
    const mine = 'made\nlist https://lists.example/mine.txt\ngravity\n';
    await writeFile(path.join(box.dir, 'etc/gravity.db'), mine);
    const later = new Date(Date.now() + 86_400_000);
    await utimes(path.join(box.dir, 'etc/gravity.db'), later, later);
    for (let start = 0; start < 2; start++) {
      assert.equal((await box.boot()).code, 0);
      assert.equal(await box.read('etc/gravity.db'), mine);
      assert.equal(await box.read('runs'), null);
      assert.equal(await box.marker(), true, 'its lists come with the hourly line');
    }
    assert.equal(await box.read(`etc/${path.basename(GRAVITY_FIRST_RUN)}`), null);
  } finally {
    await rm(box.dir, { recursive: true, force: true });
  }
});

test('a database older than the first-run marker was there before it, and is never removed', async () => {
  const box = await firstStart();
  try {
    // One start could not say where the database is (no path), and was cut short.
    const unknown = await run('bash', [path.join(box.dir, 'bin/youeye-first-gravity'), '--check', ''], process.env);
    assert.equal(unknown.code, 0);
    const marker = path.join(box.dir, 'etc', path.basename(GRAVITY_FIRST_RUN));
    assert.equal(await box.read(`etc/${path.basename(GRAVITY_FIRST_RUN)}`), null, 'no database looked for, no first run');
    const mine = 'made\nlist https://lists.example/mine.txt\ngravity\n';
    for (const age of [1, 3600, 365 * 86_400]) {
      await writeFile(marker, '');
      await writeFile(path.join(box.dir, 'etc/gravity.db'), mine);
      const older = new Date(Date.now() - age * 1000);
      await utimes(path.join(box.dir, 'etc/gravity.db'), older, older);
      assert.equal((await box.boot()).code, 0);
      assert.equal(await box.read('etc/gravity.db'), mine, `${age} s older`);
      assert.equal(await box.read('runs'), null);
      assert.equal(await box.marker(), true, 'its lists come with the hourly line');
      assert.equal(await box.read(`etc/${path.basename(GRAVITY_FIRST_RUN)}`), null);
    }
  } finally {
    await rm(box.dir, { recursive: true, force: true });
  }
});

test('a rebuilt Pi-hole gets the first-gravity script too, before its first start', () => {
  const updater = readFileSync(path.join(process.cwd(), 'src/lib/infrastructure/system-updater.ts'), 'utf8');
  const after = updater.slice(updater.indexOf('async function afterRebuild('), updater.indexOf('async function rebuildBack('));
  assert.match(after, /m\.prepareFirstGravity\(plan\.containerName\)\)\s*\.catch\(/);
});

/**
 * a manifest `command:` reaches the process intact, whatever its arguments hold.
 *
 * Incus splits `oci.entrypoint` with shell rules, then (Incus 7.0) joins the words again with go-shellquote for LXC's
 * `lxc.execute.cmd`, which LXC splits with whole-word quotes and no escapes; Incus main encodes with `lxcEncodeCmd`
 * instead. The simulators below follow those three sources; the decoder runs in the real /bin/sh.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { quoteArgv } from '../src/lib/market/app-format/compile';
import { commandArgv, resolveCommand } from '../src/lib/market/app-format/command';
import { resolveVariables } from '../src/lib/market/variables';
import { AppFormatError } from '../src/lib/market/app-format/parse';
import { appFixture } from './fixtures/app-format';

/** POSIX word splitting as go-shellquote's Split does it (Incus reading `oci.entrypoint`). */
function shellSplit(text: string): string[] {
  const words: string[] = [];
  let word: string | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === ' ' || c === '\t' || c === '\n') {
      if (word !== null) words.push(word);
      word = null;
    } else if (c === "'") {
      const end = text.indexOf("'", i + 1);
      assert.notEqual(end, -1, 'unterminated single quote');
      word = (word ?? '') + text.slice(i + 1, end);
      i = end;
    } else if (c === '"') {
      word = word ?? '';
      for (i += 1; text[i] !== '"'; i += 1) {
        assert.ok(i < text.length, 'unterminated double quote');
        if (text[i] === '\\' && '$`"\\\n'.includes(text[i + 1])) i += 1;
        word += text[i];
      }
    } else if (c === '\\') {
      word = (word ?? '') + text[i + 1];
      i += 1;
    } else {
      word = (word ?? '') + c;
    }
  }
  if (word !== null) words.push(word);
  return words;
}

/** go-shellquote's Join (Incus 7.0 building `lxc.execute.cmd`). */
function goJoin(args: string[]): string {
  return args.map((word) => {
    if (word === '') return "''";
    if (/[ \t\n]/.test(word)) {
      return word.split("'").map((part) => (part ? `'${part}'` : '')).join("\\'");
    }
    return [...word].map((c, i) => ('\\\'"`${[|&;<>()*?!'.includes(c) || (i === 0 && c === '~') ? `\\${c}` : c)).join('');
  }).join(' ');
}

/** Incus main's lxcEncodeCmd. */
function lxcEncodeCmd(args: string[]): string {
  return args.map((arg) => {
    if (arg !== '' && !/[ \t\n\v\f\r]/.test(arg) && !arg.startsWith("'") && !arg.startsWith('"')) return arg;
    if (!arg.includes('"')) return `"${arg}"`;
    if (!arg.includes("'")) return `'${arg}'`;
    throw new Error(`Unable to encode command argument: ${arg}`);
  }).join(' ');
}

/** LXC's lxc_string_split_quoted, after the value went through its line-based config file. */
function lxcSplit(value: string): string[] {
  if (/[\r\n]/.test(value)) throw new Error('a line break in lxc.execute.cmd breaks the container config');
  const words: string[] = [];
  let state = ' ';
  let start = 0;
  const space = (c: string) => /[ \t\n\v\f\r]/.test(c);
  for (let i = 0; i < value.length; i += 1) {
    const c = value[i];
    if (state === ' ') {
      if (space(c)) continue;
      start = i;
      state = c === '"' || c === "'" ? c : 'a';
    } else if (state === 'a') {
      if (space(c)) { words.push(value.slice(start, i)); state = ' '; }
    } else if (c === state) {
      words.push(value.slice(start + 1, i));
      state = ' ';
    }
  }
  if (state === 'a') words.push(value.slice(start));
  return words;
}

type Incus = '7.0' | 'main';
const INCUS: Incus[] = ['7.0', 'main'];

/** The argv LXC starts for an `oci.entrypoint`. */
function started(entrypoint: string, incus: Incus): string[] {
  const words = shellSplit(entrypoint);
  return lxcSplit(incus === '7.0' ? goJoin(words) : lxcEncodeCmd(words));
}

/** Run what LXC would start (the real /bin/sh decodes) and return what `printf '%s\0'` received. */
function received(argv: string[], incus: Incus): string[] {
  const command = ['printf', '%s\\0', ...argv];
  const [file, ...args] = started(quoteArgv(command), incus);
  const run = spawnSync(file, args, { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.split('\0').slice(0, -1);
}

const quotedBefore = (argv: string[]) =>
  argv.map((arg) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`)).join(' ');

test('the simulated Incus 7.0 reproduces the failed start with the quoting before 0.6.21', () => {
  const argv = ['sh', '-c', "trap 'exit 0' TERM; while :; do sleep 1; done"];
  assert.notDeepEqual(started(quotedBefore(argv), '7.0'), argv);
  assert.throws(() => started(quotedBefore(['sh', '-c', 'a\nb']), '7.0'), /line break/);
  // What the box showed: a bare `$HOME` reached the process as `\$HOME`.
  assert.deepEqual(started(quotedBefore(['echo', '$HOME', 'a;b']), '7.0'), ['echo', '\\$HOME', 'a\\;b']);
});

const CASES: Record<string, string[]> = {
  'single quote in a script': ['sh', '-c', "trap 'exit 0' TERM; while :; do sleep 1; done"],
  'multi-line script with quotes': ['sh', '-c', "set -e\necho 'one'\necho \"two\"\nexec sleep 1\n"],
  'both quote kinds and whitespace': [`it's "quoted" here`, `'starts`, `"starts`, `'"`],
  'shell characters without whitespace': ['$HOME', 'a;b', '*', '?', '~user', '(x)', '!', '`id`', '&', '|', '<>', '[a]', '{b}'],
  'backslashes and printf escapes': ['a\\b', '\\', '\\c', '\\0047', '\\n', '%s%b%%', 'x y\\'],
  'line breaks and other whitespace': ['line\n', '\n\n', 'cr\r\nlf', 'tab\there', 'v\vf\f', ' ', ''],
  'dollar and variables-looking text': ['$1', '$@', '$(id)', 'cost: $5', '${HOME}'],
  'non-ASCII': ['ünï ☃', 'naïve'],
};

for (const [name, argv] of Object.entries(CASES)) {
  for (const incus of INCUS) {
    test(`${name} reaches the process intact (Incus ${incus})`, () => {
      assert.deepEqual(received(argv, incus), argv);
    });
  }
}

test('a command Incus passes as is compiles as before and starts directly', () => {
  for (const argv of [
    ['valkey-server', '--save', '60', '1'],
    ['/bin/sh', '-c', 'mkdir -p /run/nginx && exec s6-svscan /etc/s6'],
    ['sh', '-c', 'trap "exit 0" TERM; while :; do sleep 1; done'],
    ['app', '--url=${app.url}', '--name', '${app.name}'],
    ['x', '#hash', 'a]b', 'é'],
  ]) {
    assert.equal(quoteArgv(argv), quotedBefore(argv));
    // Variables resolve, one argument at a time, before Incus sees the entrypoint (install and update).
    const resolve = (text: string) => text.replace('${app.url}', 'https://demo.box.example').replace('${app.name}', 'Demo');
    for (const incus of INCUS) assert.deepEqual(started(resolveCommand(quoteArgv(argv), resolve), incus), argv.map(resolve));
  }
});

test('a compiled entrypoint reads back as its argv, in both forms', () => {
  for (const argv of Object.values(CASES)) assert.deepEqual(commandArgv(quoteArgv(argv)), argv);
  assert.deepEqual(commandArgv(quoteArgv(['valkey-server', '--save', '60'])), ['valkey-server', '--save', '60']);
  // A command with no variable is never rewritten: today's entrypoints stay byte for byte.
  const plain = quoteArgv(['sh', '-c', "echo 'hi'\nexec sleep 1"]);
  assert.equal(resolveCommand(plain, () => { throw new Error('resolved'); }), plain);
});

test('a variable whose value holds any text reaches the process as it is', () => {
  const ctx = { platform: { site_name: "Bob's Box", domain: 'box.example' }, smtp: { password: 'p@ss!w$rd `x` "q" \\0047' },
    app: { name: 'Demo\nApp', url: 'https://demo.box.example' } } as never;
  const resolve = (word: string) => resolveVariables(word, ctx);
  /** What the process receives for an entrypoint (the real /bin/sh decodes), from `printf '%s\0'`. */
  const run = (entrypoint: string, incus: Incus) => {
    const [file, ...args] = started(entrypoint, incus);
    const result = spawnSync(file, args, { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.split('\0').slice(0, -1);
  };
  const print = ['printf', '%s\\0'];
  for (const [argv, expected] of [
    [[...print, '--site', '${platform.site_name}'], ['--site', "Bob's Box"]],
    [[...print, '--pass=${smtp.password}'], ['--pass=p@ss!w$rd `x` "q" \\0047']],
    [[...print, '--name=${app.name}', '--title=${platform.site_name} at ${app.url}'],
      ['--name=Demo\nApp', "--title=Bob's Box at https://demo.box.example"]],
    // A script gets the value as text in its own words (here inside its double quotes).
    [['sh', '-c', "echo 'started' >/dev/null\nexec printf '%s\\0' \"${platform.site_name}\""], ["Bob's Box"]],
  ] as const) {
    for (const incus of INCUS) {
      assert.deepEqual(run(resolveCommand(quoteArgv(argv), resolve), incus), expected, `${argv.join(' ')} (Incus ${incus})`);
    }
  }
  // What the template-wide resolution did before: an unterminated quote (the container never started).
  assert.throws(() => started(resolveVariables(quoteArgv(['app', '--site', '${platform.site_name}']), ctx), '7.0'), /unterminated/);
});

test('install and update resolve a command one argument at a time', () => {
  const engine = readFileSync(path.join(__dirname, '..', 'src/lib/market/engine.ts'), 'utf8');
  assert.match(engine, /command: resolveCommand\(containerSpec\.command, \(word\) => resolveVariables\(word, ctx\)\)/);
  const update = readFileSync(path.join(__dirname, '..', 'src/lib/market/update-provider.ts'), 'utf8');
  assert.match(update, /config\['oci\.entrypoint'\] = resolveCommand\(spec\.command, \(word\) => resolveUpdateTemplate\(word, context\)\)/);
});

test("every command in YE-AppMarket compiles to the same oci.entrypoint, byte for byte", () => {
  const file = path.join(__dirname, 'fixtures', 'market-commands.json');
  const commands = JSON.parse(readFileSync(file, 'utf8')) as Array<{ app: string; field: string; argv: string[]; entrypoint: string }>;
  assert.ok(commands.length >= 19);
  for (const { app, field, argv, entrypoint } of commands) {
    assert.equal(quoteArgv(argv), entrypoint, `${app} ${field}`);
    for (const incus of INCUS) assert.deepEqual(started(entrypoint, incus), argv, `${app} ${field} (Incus ${incus})`);
  }
});

test('a sidecar command compiles the same way', () => {
  const manifest = appFixture({ sidecars: [{ name: 'worker', image: `ghcr.io/example/w@sha256:${'b'.repeat(64)}`,
    command: ['sh', '-c', "echo 'hi'\nexec sleep 1"] }] });
  const worker = manifest.containers.find((container) => container.name === 'worker')!;
  assert.match(worker.command!, /^\/bin\/sh -c 'eval "\$\(printf %b "\$1"\)"' sh ' exec sh -c /);
  assert.ok(!worker.command!.includes('\n'));
});

test('a command argument with NUL is refused, naming the field', () => {
  assert.throws(() => appFixture({ command: ['sh', '-c', 'a\u0000b'] }), (error: unknown) => {
    assert.ok(error instanceof AppFormatError);
    assert.match(error.message, /command\.2: a command argument cannot hold the NUL character \(U\+0000\)/);
    return true;
  });
});

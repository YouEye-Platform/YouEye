/**
 * A manifest command's argv as Incus `oci.entrypoint`: quoted so that it reaches the process intact,
 * and resolved per argument at install and on update. No imports: the engine and the updater use it without the
 * compiler.
 */

/** POSIX shell quoting of one word: bare when plain, else in single quotes (`'` as `'\''`). */
function shellWord(arg: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** go-shellquote's `specialChars`: Incus 7.0 backslash-escapes these in a word without whitespace. */
const JOIN_ESCAPED = /[\\'"`${[|&;<>()*?!]/;

/**
 * Whether Incus hands this argument to the process unchanged. Incus splits `oci.entrypoint` with shell rules, then
 * (up to 7.0) joins the words again with go-shellquote for LXC's `lxc.execute.cmd`, whose parser knows only whole
 * words in '…' or "…", with no escapes, on one config line. So an argument arrives intact when it has whitespace and no
 * `'` (joined in single quotes), or no whitespace and none of the characters the join backslash-escapes. Line breaks
 * never pass (the config file is line based; newer Incus refuses them). In the compiled template a `${…}` variable
 * counts as a plain word: the template is never what Incus gets, since `resolveCommand` quotes the argv again once
 * each word is resolved (a value may hold any text: a site name with `'`, a password with `!` or `$`).
 */
function passesIncus(arg: string): boolean {
  const text = arg.replace(/\$\{[^}]*\}/g, 'x');
  if (/[\n\r\v\f]/.test(text)) return false;
  if (/[ \t]/.test(text)) return !text.includes("'");
  return !JOIN_ESCAPED.test(text) && !text.startsWith('~');
}

/**
 * The container's shell runs a command Incus can't pass as is: `$1` holds `exec <argv shell-quoted>` with `\`, `'` and
 * line breaks written as printf %b escapes, after a space so that it has whitespace and no `'` and passes.
 */
const ARGV_DECODER = 'eval "$(printf %b "$1")"';

function encodedScript(argv: readonly string[]): string {
  const script = `exec ${argv.map(shellWord).join(' ')}`;
  return ` ${script.replace(/\\/g, '\\\\').replace(/'/g, '\\0047').replace(/\n/g, '\\0012').replace(/\r/g, '\\0015')
    .replace(/\v/g, '\\0013').replace(/\f/g, '\\0014')}`;
}

/**
 * Argv for Incus `oci.entrypoint`, so that it reaches the process intact. A command whose every argument passes
 * Incus as is compiles as before (shell-quoted words); any other goes through the container's `/bin/sh` (which every
 * YouEye container has) as an encoded script that `exec`s the same argv.
 */
export function quoteArgv(argv: readonly string[]): string {
  if (argv.every(passesIncus)) return argv.map(shellWord).join(' ');
  return ['/bin/sh', '-c', ARGV_DECODER, 'sh', encodedScript(argv)].map(shellWord).join(' ');
}

/** The words of a `shellWord` join: bare words, '…' and `\x`, separated by spaces. */
function shellWords(text: string): string[] {
  const words: string[] = [];
  let word: string | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === ' ') {
      if (word !== null) words.push(word);
      word = null;
    } else if (char === "'") {
      const end = text.indexOf("'", index + 1);
      if (end < 0) throw new Error('Unterminated quote in a compiled command');
      word = (word ?? '') + text.slice(index + 1, end);
      index = end;
    } else if (char === '\\') {
      if (index + 1 >= text.length) throw new Error('Trailing backslash in a compiled command');
      word = (word ?? '') + text[index + 1];
      index += 1;
    } else {
      word = (word ?? '') + char;
    }
  }
  if (word !== null) words.push(word);
  return words;
}

/** The argv a `quoteArgv` entrypoint runs (its inverse, for the Control Panel's own output). */
export function commandArgv(command: string): string[] {
  const words = shellWords(command);
  if (words.length !== 5 || words[0] !== '/bin/sh' || words[1] !== '-c' || words[2] !== ARGV_DECODER || words[3] !== 'sh') return words;
  const script = words[4].replace(/\\(\\|0[0-7]{3})/g, (_, escape: string) =>
    escape === '\\' ? '\\' : String.fromCharCode(parseInt(escape.slice(1), 8)));
  if (!script.startsWith(' exec ')) throw new Error('Unexpected encoded command');
  return shellWords(script.slice(' exec '.length));
}

/**
 * An entrypoint with its `${…}` variables resolved (at install and on update). Each argument is resolved on its own and
 * the argv quoted again, so that a value with any text (`'`, `!`, `$`, a line break) reaches the process as it is. A
 * command with no variable stays byte for byte as compiled.
 */
export function resolveCommand(command: string, resolve: (word: string) => string): string {
  if (!command.includes('${')) return command;
  return quoteArgv(commandArgv(command).map(resolve));
}

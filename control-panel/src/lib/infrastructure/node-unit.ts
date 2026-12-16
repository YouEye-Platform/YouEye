import { execShell, incusUploadFile } from '../incus/server';

/**
 * Node 22+ gives each address of a name 250 ms to connect before it tries the next one (Happy Eyeballs), too short for
 * a far host; the UI and the Control Panel raise it to 2 s in their instrumentation, an app's own code does not. The
 * flag goes on the app unit's command line, not in NODE_OPTIONS: systemd reads EnvironmentFile= after Environment=,
 * so an app's own NODE_OPTIONS would replace ours. Bun has no such limit.
 */
export const NODE_CONNECT_ATTEMPT_FLAG = '--network-family-autoselection-attempt-timeout=2000';

/** Where an app package carries its own Node.js runtime (`scripts/bundle-node-runtime.mjs` of each native app). */
export const BUNDLED_NODE_RUNTIME = '.youeye-runtime/node';

/**
 * The app unit's ExecStart command. A native app starts the Node.js its own package carries, in place: its server.js
 * runs the app in that same process when it is already on that runtime, and the connect flag reaches the app. Bun
 * apps start their own Bun.
 */
export function appExecStart(spec: { runtime?: string; appDir: string; entryFile?: string }): string {
  const entry = `${spec.appDir}/${spec.entryFile ?? 'server.js'}`;
  if (spec.runtime === 'bun') return `${spec.appDir}/bun ${entry}`;
  return `${spec.appDir}/${BUNDLED_NODE_RUNTIME} ${NODE_CONNECT_ATTEMPT_FLAG} ${entry}`;
}

/**
 * A native app's unit with its ExecStart on the package's own runtime (`appExecStart`), whatever it ran before (an
 * older box wrote `/usr/bin/node …`, NodeSource's, with or without the connect flag); null when it already is. An app
 * update rewrites only the app's files, so this brings an installed app's unit up to date on its next update. A unit
 * without exactly one ExecStart is not one YouEye wrote, and is refused.
 */
export function withBundledNodeExecStart(unit: string, appDir: string): string | null {
  const lines = unit.split('\n');
  const starts = lines.flatMap((line, index) => (line.startsWith('ExecStart=') ? [index] : []));
  if (starts.length !== 1) throw new Error('The native service unit does not have exactly one ExecStart');
  const wanted = `ExecStart=${appExecStart({ appDir })}`;
  if (lines[starts[0]] === wanted) return null;
  lines[starts[0]] = wanted;
  return lines.join('\n');
}

// ─── The runtime a native app package carries ───────────────────────────────

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/** binarySHA256 of a bundle's .youeye-runtime/manifest.json (youeye.node-runtime.v1); throws when it has none. */
export function bundledNodeSHA256(manifestText: string): string {
  let manifest: unknown;
  try {
    manifest = JSON.parse(manifestText);
  } catch {
    throw new Error('The bundled Node runtime manifest is not JSON');
  }
  const { schema, binarySHA256 } = (manifest ?? {}) as { schema?: unknown; binarySHA256?: unknown };
  if (schema !== 'youeye.node-runtime.v1') throw new Error('The bundled Node runtime manifest is not youeye.node-runtime.v1');
  if (typeof binarySHA256 !== 'string' || !/^[0-9a-f]{64}$/.test(binarySHA256)) {
    throw new Error('The bundled Node runtime manifest has no valid binarySHA256');
  }
  return binarySHA256;
}

/**
 * Shell lines that exit 1 unless the file's sha256 is the given one (64 hex characters, checked here), after running
 * `onMismatch`.
 */
export function sha256CheckShell(file: string, sha256: string, onMismatch = ''): string {
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('Bundled Node sha256 must be 64 hex characters');
  return `
    got=$(sha256sum ${shellQuote(file)} | cut -d' ' -f1)
    if [ "$got" != ${shellQuote(sha256)} ]; then
      ${onMismatch}
      echo "ERROR: the bundled Node runtime has sha256 $got, its manifest says ${sha256}"
      exit 1
    fi`;
}

/** The plain refusal of a native package without its own runtime. */
export const NO_BUNDLED_NODE = 'this app package carries no Node.js runtime';

/**
 * Checks <appDir>/.youeye-runtime/node where it is, the runtime a native app's unit starts: a regular executable file
 * whose sha256 is the given one, that runs with the unit's options (a Node.js too old for the connect flag stops here,
 * not when the unit starts). Nothing is copied or changed.
 */
export function bundledNodeCheckShell(appDir: string, sha256: string): string {
  const node = shellQuote(`${appDir}/${BUNDLED_NODE_RUNTIME}`);
  return `
    set -e
    if [ ! -f ${node} ] || [ -L ${node} ] || [ ! -x ${node} ]; then
      echo "ERROR: ${NO_BUNDLED_NODE}"
      exit 1
    fi
    ${sha256CheckShell(`${appDir}/${BUNDLED_NODE_RUNTIME}`, sha256)}
    ${node} ${NODE_CONNECT_ATTEMPT_FLAG} --version
  `;
}

/**
 * Checks the Node.js runtime a native app package carries, unpacked in <appDir> of the container: its manifest
 * (youeye.node-runtime.v1) and the runtime's sha256 against it. Throws with a plain message otherwise; nothing in the
 * container is changed either way. Returns the runtime's `--version`.
 */
export async function verifyBundledNode(containerName: string, appDir: string): Promise<string> {
  const refused = (why: string) => new Error(`The Node.js runtime of ${containerName} is refused: ${why}`);
  const manifest = await execShell(containerName, `cat ${shellQuote(`${appDir}/.youeye-runtime/manifest.json`)}`, { timeout: 10_000, wholeStdout: true });
  if (manifest.exitCode !== 0) throw refused(NO_BUNDLED_NODE);
  let sha256: string;
  try {
    sha256 = bundledNodeSHA256(manifest.stdout);
  } catch (error) {
    throw refused(error instanceof Error ? error.message : String(error));
  }
  const check = await execShell(containerName, bundledNodeCheckShell(appDir, sha256), { timeout: 60_000 });
  if (check.exitCode !== 0) {
    const said = `${check.stdout}\n${check.stderr}`.split('\n').map(line => line.trim()).find(line => line.startsWith('ERROR: '));
    throw refused(said ? said.slice('ERROR: '.length) : `its check failed (exit ${check.exitCode})`);
  }
  return check.stdout.trim().split('\n').pop() ?? '';
}

/**
 * Removes NodeSource's Node.js from a native app's container, which no longer runs it: the nodejs package when it is
 * NodeSource's (purged with dpkg, offline), NodeSource's apt source, key, pins and package lists, and a /usr/bin/node
 * no package owns (an earlier move onto a new Debian base carried the file without its package). Debian's own nodejs
 * is never touched. Each part is skipped when it is not there, so it can run again.
 */
export const NODESOURCE_REMOVAL_SHELL = `
  set -e
  version=$(dpkg-query -W -f='\${Version}' nodejs 2>/dev/null || true)
  case "$version" in *nodesource*) DEBIAN_FRONTEND=noninteractive dpkg --purge nodejs ;; esac
  rm -f /etc/apt/sources.list.d/nodesource.list /etc/apt/sources.list.d/nodesource.sources \\
    /etc/apt/keyrings/nodesource.gpg /usr/share/keyrings/nodesource.gpg /var/lib/apt/lists/deb.nodesource.com_*
  for pin in /etc/apt/preferences.d/nodejs /etc/apt/preferences.d/nsolid; do
    if [ -f "$pin" ] && grep -q 'deb.nodesource.com' "$pin"; then rm -f "$pin"; fi
  done
  if { [ -e /usr/bin/node ] || [ -L /usr/bin/node ]; } && ! dpkg -S /usr/bin/node >/dev/null 2>&1; then rm -f /usr/bin/node; fi
`;

/**
 * An app update of a native app, once its new package is unpacked in <appDir> (the container runs an idle init, its
 * service stopped): the package's runtime is checked, the unit is switched to start it, then NodeSource's Node.js is
 * removed. A refused runtime throws before the unit changes, and the update's transaction puts the runtime back. The
 * removal comes last and does not fail the update: the app no longer runs that Node.js.
 */
export async function moveNativeUnitToBundledNode(containerName: string, appDir: string, serviceName: string, unit: string): Promise<void> {
  await verifyBundledNode(containerName, appDir);
  const switched = withBundledNodeExecStart(unit, appDir);
  if (switched !== null) {
    const unitPath = `/etc/systemd/system/${serviceName}.service`;
    await incusUploadFile(containerName, `${unitPath}.youeye-new`, Buffer.from(switched), { mode: '0644' });
    const moved = await execShell(containerName, `mv -f -- ${shellQuote(`${unitPath}.youeye-new`)} ${shellQuote(unitPath)}`, { timeout: 10_000 });
    if (moved.exitCode !== 0) throw new Error('Native service unit could not be brought up to date');
  }
  const removal = await execShell(containerName, NODESOURCE_REMOVAL_SHELL, { timeout: 120_000 });
  if (removal.exitCode !== 0) {
    console.warn(`[app-update] ${containerName}: NodeSource's Node.js stays in the container (exit ${removal.exitCode}): `
      + `${(removal.stderr || removal.stdout).trim().split('\n').slice(-3).join(' ')}`);
  }
}

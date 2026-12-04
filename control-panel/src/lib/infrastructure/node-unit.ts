/**
 * Node 22+ gives each address of a name 250 ms to connect before it tries the next one (Happy Eyeballs), too short for
 * a far host; the UI and the Control Panel raise it to 2 s in their instrumentation, an app's own code does not. The
 * flag goes on the app unit's command line, not in NODE_OPTIONS: systemd reads EnvironmentFile= after Environment=,
 * so an app's own NODE_OPTIONS would replace ours. Bun has no such limit.
 */
export const NODE_CONNECT_ATTEMPT_FLAG = '--network-family-autoselection-attempt-timeout=2000';

/** The app unit's ExecStart command. */
export function appExecStart(spec: { runtime?: string; appDir: string; entryFile?: string }): string {
  const entry = `${spec.appDir}/${spec.entryFile ?? 'server.js'}`;
  return spec.runtime === 'bun' ? `${spec.appDir}/bun ${entry}` : `/usr/bin/node ${NODE_CONNECT_ATTEMPT_FLAG} ${entry}`;
}

/**
 * An app unit written before the flag, with the flag added to its Node ExecStart; null when there is nothing to change
 * (a Bun app, or the flag is already there). An app update rewrites only the app's files, so this brings an installed
 * app's unit up to date on its next update.
 */
export function withNodeConnectFlag(unit: string): string | null {
  let changed = false;
  const lines = unit.split('\n').map((line) => {
    if (!line.startsWith('ExecStart=/usr/bin/node ') || line.includes('--network-family-autoselection-attempt-timeout')) return line;
    changed = true;
    return `ExecStart=/usr/bin/node ${NODE_CONNECT_ATTEMPT_FLAG} ${line.slice('ExecStart=/usr/bin/node '.length)}`;
  });
  return changed ? lines.join('\n') : null;
}

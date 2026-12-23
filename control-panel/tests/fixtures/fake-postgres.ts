import type { fakeIncus } from './update-provider-harness';

/** The scripts of a database move (update-database-move.ts), told apart by what they run. */
export type EngineScript = 'inspect' | 'content' | 'dump' | 'image' | 'empty' | 'ready' | 'initialized' | 'drop'
  | 'restore' | 'analyze';

function kindOf(script: string): EngineScript | undefined {
  if (script.includes('rolsuper')) return 'inspect';
  if (script.includes("'extension|'")) return 'content';
  if (script.includes('pg_dumpall')) return 'dump';
  if (script.includes('postgres --version')) return 'image';
  if (script.includes('-mindepth 1')) return 'empty';
  if (script.includes('pg_isready')) return 'ready';
  if (script.includes('data_directory')) return 'initialized';
  if (script.includes('DROP DATABASE')) return 'drop';
  if (script.includes('dump.sql') && script.includes('ON_ERROR_STOP')) return 'restore';
  if (script.includes('vacuumdb')) return 'analyze';
  return undefined;
}

const SHA = 'ab'.repeat(32);

/**
 * A PostgreSQL in the fake Incus's database container, as the move sees it through `execShell`. Its files are the
 * data volume's `data`: `rows-1` (the old engine's, PostgreSQL 14), empty, `pg18:fresh` (the new engine's initdb),
 * `pg18:rows-1` (restored). The container runs the new image once rebuilt. A server answers only in a running
 * container that is not started idle; `faults` makes a script fail, `changes` alters what the new engine reports.
 */
export function fakePostgres(incus: ReturnType<typeof fakeIncus>, options: {
  container?: string; volume?: string; faults?: Set<EngineScript>;
  newVersion?: number; imageExtensions?: string[]; directory?: string; superuser?: boolean;
  /** Row counts after the restore, when a test needs them to differ. */
  restoredRows?: Record<string, number>;
} = {}) {
  const container = options.container ?? 'app-fixture-postgres';
  const volume = options.volume ?? 'ye-fixture-postgres-data';
  const newVersion = options.newVersion ?? 180001;
  const rows: Record<string, number> = { 'public.assets': 20, 'public.albums': 1 };
  const scripts: EngineScript[] = [];
  const dropped: string[] = [];
  let active = container;
  const instance = () => incus.instances.get(active)!;
  const files = () => incus.volumes.get(volume)!;
  const rebuilt = () => instance().config['image.id'].startsWith('rebuilt-');
  const serving = () => instance().status === 'Running' && !instance().config['oci.entrypoint']?.includes('sleep');
  const version = () => (rebuilt() ? newVersion : 140019);
  const result = (stdout: string, exitCode = 0, stderr = '') => ({ stdout, stderr, exitCode });

  async function execShell(name: string, script: string) {
    active = name;
    if (name !== container) {
      if (instance().config['user.youeye.update_source'] !== container || instance().status !== 'Running'
        || !Object.values(instance().expanded_devices).some(d => d.source === volume && d.pool === 'default')
        || Object.values(instance().expanded_devices).some(d => d.type === 'nic' || d.type === 'proxy')
        || [...incus.instances.values()].some(i => i !== instance() && i.status === 'Running')) throw Error('unsafe database probe');
    }
    if (script.includes('global/pg_control')) return files().data.startsWith('rows-')
      ? result('/var/lib/postgresql/data|14|7532842719100000001\n') : result('', 1);
    if (script.includes('pg_control_system()')) return result('7532842719100000001\n');
    const kind = kindOf(script);
    if (script.includes('SELECT n FROM items') && serving()) {
      if (rebuilt() !== files().data.startsWith('pg18:')) return result('', 1, 'incompatible cluster');
      return result(files().data.split('items=')[1] ?? '');
    }
    if (!kind) return result('ready\n');
    scripts.push(kind);
    if (instance().status !== 'Running') throw new Error(`Instance ${name} is not running`);
    if (options.faults?.has(kind)) return result('', 1, `ERROR:  simulated ${kind} failure\n`);
    if (kind === 'image') {
      const major = Math.floor(version() / 10000);
      const extensions = options.imageExtensions ?? ['plpgsql', 'vector', 'vchord', 'hstore'];
      return result(`postgres|postgres (PostgreSQL) ${major}.1 (Debian ${major}.1-1.pgdg13+2)\n`
        + extensions.map(e => `extension|${e}\n`).join(''));
    }
    if (kind === 'empty') { files().data = ''; return result(''); }
    if (!serving()) return result('', 2, 'psql: error: connection to server on socket failed\n');
    if (kind === 'ready') {
      // The official entrypoint's initdb on an empty PGDATA, then the real server on TCP.
      if (rebuilt() && files().data === '') files().data = 'pg18:fresh';
      return result('');
    }
    const data = files().data;
    const restored = data.startsWith('pg18:rows-');
    const tables = data.startsWith('rows-') || restored;
    const staging = () => {
      const disk = Object.values(instance().expanded_devices).find(d =>
        incus.volumes.get(d.source)?.config['user.youeye.kind'] === 'app-update-staging')!;
      return incus.volumes.get(disk.source)!;
    };
    switch (kind) {
      case 'inspect':
        return result(`version|${version()}\nsuperuser|${options.superuser === false ? 'f' : 't'}\nbytes|52428800\n`
          + `database|fixture\ndatabase|postgres\n`);
      case 'content': {
        const database = /-d (\S+)/.exec(script)![1];
        if (database !== 'fixture') return result('extension|plpgsql\n');
        const counts = restored && options.restoredRows ? options.restoredRows : rows;
        return result(`extension|plpgsql\nextension|vchord\nextension|vector\n`
          + (tables ? Object.entries(counts).map(([table, n]) => `rows|${table}|${n}\n`).join('') : ''));
      }
      case 'dump': {
        staging().data = files().data;
        return result(`bytes|123456\nsha256|${SHA}\n`);
      }
      case 'initialized':
        return result(`directory|${options.directory ?? '/var/lib/postgresql/data'}\nversion|${version()}\n`
          + (options.imageExtensions ?? ['plpgsql', 'vector', 'vchord', 'hstore']).map(e => `available|${e}\n`).join('')
          + (data === 'pg18:fresh' ? 'database|fixture\n' : ''));
      case 'drop': dropped.push(/DROP DATABASE "([^"]+)"/.exec(script)![1]); return result('');
      case 'restore':
        if (!script.includes(SHA) || data !== 'pg18:fresh') return result('', 13, 'ERROR:  restore into the wrong engine\n');
        files().data = 'pg18:' + staging().data;
        return result('');
      case 'analyze': return result('');
    }
    return result('');
  }
  return { execShell, scripts, dropped, sha: SHA };
}

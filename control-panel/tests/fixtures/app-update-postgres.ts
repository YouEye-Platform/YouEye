import assert from 'node:assert/strict';
import {
  createAppUpdatePostgresProvider,
  type AppUpdatePostgresIO, type AppUpdatePostgresRuntime, type AppUpdatePostgresScope,
  type AppUpdatePostgresStaging,
} from '../../src/lib/market/update-postgres';

/**
 * Stateful boundary fake: SQL executes against database admission/identity, while
 * files and exec are separate channels. Failure injection models lost replies
 * and interrupted DROP/CREATE. It deliberately never accepts SQL in argv.
 */
export function fixture(name = 'fixture', operationId = '11111111-2222-4333-8444-555555555555') {
  const scope: AppUpdatePostgresScope = {
    appId: name, engine: 'youeye-postgres',
    database: name, ownerRole: name, adminRole: 'youeye',
    adminRoles: ['youeye', 'postgres'], maxDumpBytes: 64 * 1024,
    operationId,
  };
  const runtime: AppUpdatePostgresRuntime = {
    lifecycleExcluded: true, ingressBlocked: true,
    engine: { name: scope.engine, state: 'Running' },
    credentialUses: [{ appId: name, engine: scope.engine, database: name,
      role: name, container: 'app-' + name, state: 'Stopped', clientAddresses: ['10.1.1.5'] }],
  };
  const catalog = {
    database: name, ownerRole: name, allowConnections: true, connectionLimit: -1,
    version: 170010, encoding: 'UTF8', collate: 'C.UTF-8', ctype: 'C.UTF-8',
    admin: true, unsafeOwner: false, sharedOwner: false, unsupported: false,
    foreignOwners: [] as string[], foreignWriters: [] as string[],
    superusers: ['youeye', 'postgres'],
    sessions: [] as Array<{ role: string; address: string | null; backend: string }>,
    acl: [
      { role: 'PUBLIC', privilege: 'CONNECT', grantable: false, grantor: name },
      { role: 'PUBLIC', privilege: 'TEMPORARY', grantable: false, grantor: name },
      { role: name, privilege: 'CONNECT', grantable: false, grantor: name },
      { role: name, privilege: 'CREATE', grantable: false, grantor: name },
      { role: name, privilege: 'TEMPORARY', grantable: false, grantor: name },
    ],
  };
  const files = new Map<string, Buffer>();
  const directories = new Map<string, { uid: number; mode: string; symlink?: boolean }>();
  const fileModes = new Map<string, string>();
  const archive = Buffer.from('PGDMPcheckpoint data');
  const securitySql = Buffer.from('BEGIN; SET LOCAL search_path=pg_catalog;\nREVOKE ALL ON TABLE public.items FROM PUBLIC;\nGRANT SELECT ON TABLE public.items TO reader;\nCOMMIT;\n');
  const commands: string[][] = [];
  const sqlSteps: string[] = [];
  const scripts: string[] = [];
  const uploads: Array<{ path: string; mode: string; text?: string }> = [];
  const events: string[] = [];
  const stagingReceipts: AppUpdatePostgresStaging[] = [];
  const state = {
    exists: true, completeArchive: true, dumped: archive, downloaded: undefined as Buffer | undefined,
    failSql: undefined as ((sql: string) => boolean) | undefined,
    failScript: undefined as ((script: string) => boolean) | undefined,
    failUpload: false, failDownload: false, failCleanup: false,
    restoreCount: 0, dropCount: 0, data: 'new data',
    credential: 'current-rotated-secret', currentSecurity: '',
    availableStagingBytes: 1024 ** 3, remoteLockHeld: false,
    disconnected: false, killOnDump: false,
    ownerLoggingSafe: true,
    ownerPreloadSafe: true,
    disconnectAfterInitMkdir: false, disconnectMarkerAfterBytes: undefined as number | undefined,
    disconnectAfterPublish: false,
    securityPrefix: '',
  };
  function executeSql(text: string): string {
    sqlSteps.push(text);
    if (state.failSql?.(text)) throw new Error('SQL secret payload must never escape');
    if (text.includes('youeye-owner-preload-check')) return state.ownerPreloadSafe ? '1' : '0';
    if (text.includes('SELECT CASE WHEN current_user=')) return state.ownerLoggingSafe ? '1' : '0';
    if (text.includes('WITH d AS')) {
      if (!state.exists || !catalog.allowConnections) throw new Error('database cannot connect');
      return JSON.stringify(catalog);
    }
    if (text.includes("SELECT json_build_object('allowConnections'")) {
      return state.exists ? JSON.stringify({
        ownerRole: catalog.ownerRole, allowConnections: catalog.allowConnections,
        connectionLimit: catalog.connectionLimit,
      }) : '';
    }
    if (text.includes('DROP DATABASE')) {
      assert.equal(catalog.allowConnections, false);
      assert.equal(catalog.connectionLimit, 0);
      state.exists = false;
      state.dropCount++;
      events.push('drop');
    }
    if (text.includes('CREATE DATABASE')) {
      assert.equal(state.exists, false);
      state.exists = true;
      catalog.allowConnections = false;
      catalog.connectionLimit = 0;
      state.data = '';
      events.push('create');
    }
    for (const match of text.matchAll(/ALLOW_CONNECTIONS (true|false)/g)) {
      catalog.allowConnections = match[1] === 'true';
    }
    for (const match of text.matchAll(/CONNECTION LIMIT (-?\d+)/g)) {
      catalog.connectionLimit = Number(match[1]);
    }
    if (text.includes('pg_terminate_backend')) catalog.sessions = [];
    if (text.includes('REVOKE CONNECT')) {
      catalog.acl = catalog.acl.filter(g => g.privilege !== 'CONNECT');
    }
    if (text.includes('REVOKE ALL ON DATABASE')) catalog.acl = [];
    for (const match of text.matchAll(/GRANT (CONNECT|CREATE|TEMPORARY) ON DATABASE "[^"]+" TO (PUBLIC|"[^"]+")/g)) {
      catalog.acl.push({ role: match[2].replaceAll('"', ''), privilege: match[1], grantable: false, grantor: name });
    }
    return '';
  }
  const io: AppUpdatePostgresIO = {
    runtime: async () => structuredClone(runtime),
    persistStaging: async receipt => {
      stagingReceipts.push(receipt);
      events.push('persist-staging');
    },
    upload: async (_container, path, bytes, options) => {
      if (state.disconnected) throw new Error('CP disconnected');
      if (state.failUpload) throw new Error('upload secret');
      if (path.endsWith('/owner.json') && state.disconnectMarkerAfterBytes !== undefined) {
        files.set(path, Buffer.from(bytes.subarray(0, state.disconnectMarkerAfterBytes)));
        fileModes.set(path, options.mode.replace(/^0/, ''));
        uploads.push({ path, mode: options.mode });
        state.disconnected = true;
        throw new Error('CP disconnected during marker upload');
      }
      files.set(path, Buffer.from(bytes));
      fileModes.set(path, options.mode.replace(/^0/, ''));
      uploads.push({ path, mode: options.mode, text: path.endsWith('.sql') ? bytes.toString() : undefined });
    },
    download: async (_container, path) => {
      if (state.disconnected) throw new Error('CP disconnected');
      if (state.failDownload) throw new Error('download secret');
      const result = files.get(path);
      assert.ok(result, `missing file ${path}`);
      return path.endsWith('owner.json') ? Buffer.from(result) : (state.downloaded ?? Buffer.from(result));
    },
    exec: async (container, args) => {
      if (state.disconnected) throw new Error('CP disconnected');
      assert.equal(container, scope.engine);
      assert.ok(!args.includes('--command') && !(args[0] !== 'stat' && args.includes('-c')), 'no SQL or shell text in argv');
      commands.push(args);
      if (args[0] === 'timeout') {
        assert.equal(args[1], '-k');
        assert.equal(args[2], '5');
        assert.match(args[3], /^\d+$/);
        args = args.slice(4);
      }
      if (args[0] === 'flock') {
        assert.equal(args[1], '-n');
        if (state.remoteLockHeld) return { exitCode: 1, stdout: '', stderr: '' };
        args = args.slice(3);
      }
      if (args[0] === 'sync') return { exitCode: 0, stdout: '', stderr: '' };
      if (args[0] === 'mkdir') {
        assert.equal(args[1], '-m0700');
        const path = args.at(-1)!;
        if (directories.has(path)) return { exitCode: 1, stdout: '', stderr: '' };
        directories.set(path, { uid: 0, mode: '700' });
        events.push('mkdir');
        if (path.includes('.init-') && state.disconnectAfterInitMkdir) {
          state.disconnected = true;
          throw new Error('CP disconnected after initializer mkdir');
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'find') {
        const root = args[1];
        const entry = [...files.keys(), ...directories.keys()].find(path =>
          path.startsWith(`${root}/`) && !path.slice(root.length + 1).includes('/')
          && path !== `${root}/owner.json`);
        return { exitCode: 0, stdout: entry ? `${entry}\n` : '', stderr: '' };
      }
      if (args[0] === 'rmdir') {
        const target = args.at(-1)!;
        if ([...files.keys(), ...directories.keys()].some(path => path.startsWith(`${target}/`))) {
          return { exitCode: 1, stdout: '', stderr: '' };
        }
        directories.delete(target);
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'mv') {
        const [from, to] = args.slice(-2);
        assert.ok(args.includes('-n') && args.includes('-T'));
        if (!directories.has(to) && !files.has(to)) {
          for (const [path, value] of [...directories.entries()]) if (path === from || path.startsWith(`${from}/`)) {
            directories.delete(path);
            directories.set(`${to}${path.slice(from.length)}`, value);
          }
          for (const [path, value] of [...files.entries()]) if (path.startsWith(`${from}/`)) {
            files.delete(path);
            files.set(`${to}${path.slice(from.length)}`, value);
            const mode = fileModes.get(path)!;
            fileModes.delete(path);
            fileModes.set(`${to}${path.slice(from.length)}`, mode);
          }
        }
        events.push('publish');
        if (state.disconnectAfterPublish) {
          state.disconnected = true;
          throw new Error('CP disconnected after atomic publish');
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'rm') {
        if (state.failCleanup) { state.failCleanup = false; throw new Error('cleanup secret'); }
        const targets = args.slice(args.indexOf('--') + 1);
        for (const target of targets) {
          for (const path of files.keys()) if (path === target || path.startsWith(`${target}/`)) {
            files.delete(path);
            fileModes.delete(path);
          }
          for (const path of directories.keys()) if (path === target || path.startsWith(`${target}/`)) directories.delete(path);
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'stat') {
        assert.ok(args.includes('-c'));
        if (args.includes('-f')) {
          return { exitCode: 0, stdout: `${Math.floor(state.availableStagingBytes / 4096)}:4096`, stderr: '' };
        }
        if (args.includes('%f:%u:%a')) {
          const path = args.at(-1)!;
          const directory = directories.get(path);
          if (directory) return { exitCode: 0,
            stdout: `${directory.symlink ? 'a1ff' : '41c0'}:${directory.uid}:${directory.mode}`, stderr: '' };
          if (files.has(path)) return { exitCode: 0, stdout: `8180:0:${fileModes.get(path) ?? '600'}`, stderr: '' };
          return { exitCode: 1, stdout: '', stderr: '' };
        }
        return { exitCode: 0, stdout: String(files.get(args.at(-1)!)?.length), stderr: '' };
      }
      assert.equal(args[0], 'bash');
      const script = files.get(args[1])!.toString();
      scripts.push(script);
      if (state.failScript?.(script)) throw new Error('script secret SQL');
      let stdout = '';
      for (const line of script.split('\n')) {
        if (line.startsWith("'pg_dump'")) {
          files.set(line.match(/'--file' '([^']+)'/)![1], state.dumped);
          events.push('dump');
          if (state.killOnDump) {
            state.disconnected = true;
            state.remoteLockHeld = true;
            throw new Error('CP killed; remote command continues');
          }
        }
        if (line.startsWith("'pg_restore'")) {
          if (line.includes('--file=/dev/null') && !state.completeArchive) {
            return { exitCode: 1, stdout: '', stderr: 'truncated dump secret' };
          }
          if (line.includes("'--dbname'")) {
            assert.equal(catalog.allowConnections, true);
            assert.equal(catalog.connectionLimit, 0);
            state.restoreCount++;
            const source = line.match(/'--single-transaction' '([^']+)'/)![1];
            state.data = files.get(source)!.subarray(5).toString();
            events.push('restore');
          }
        }
        if (line.startsWith("'psql'")) {
          const path = line.match(/'--file' '([^']+)'/)![1];
          const text = files.get(path)!.toString();
          if (path.endsWith('/migration.sql') || path.endsWith('/owner-session.sql')) {
            assert.ok(line.includes("'--username' 'fixture'"), 'SQL must connect as owner, not impersonate from admin');
            assert.ok(!script.includes('log_statement=none'), 'nonprivileged owner cannot use superuser-only PGOPTIONS');
          }
          if (text.includes('WITH objects AS')) {
            const output = line.match(/ >'([^']+)'/)![1];
            files.set(output, Buffer.concat([Buffer.from(state.securityPrefix), securitySql]));
            events.push('capture-security');
          } else if (text === securitySql.toString()) {
            state.currentSecurity = text;
            events.push('apply-current-security');
          } else {
            const result = executeSql(text);
            if (!/\s>\/dev\/null/.test(line)) stdout = result;
          }
        }
      }
      return { exitCode: 0, stdout, stderr: '' };
    },
  };
  const provider = createAppUpdatePostgresProvider(scope, io);
  async function fence() {
    return provider.prepareFence(async () => {
      assert.equal(catalog.allowConnections, true, 'receipt precedes mutation');
      events.push('persist-fence');
    });
  }
  async function checkpoint() {
    const f = await fence();
    const cp = await provider.dump(f);
    return { f, cp };
  }
  return { scope, runtime, catalog, files, directories, fileModes, stagingReceipts, scripts, commands,
    sqlSteps, uploads, events, state, io, provider, fence, checkpoint, securitySql };
}

/** Explicit disposable appliance acceptance; never runs during the ordinary suite. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  appUpdatePostgresCatalogQuery, createAppUpdatePostgresProvider, incusAppUpdatePostgresIO,
  type AppUpdatePostgresRuntime, type AppUpdatePostgresSecurity,
} from '../../src/lib/market/update-postgres';
import { execCommand, getInstanceState, incusUploadFile } from '../../src/lib/incus/server';

/** An installed app whose database and live sessions the catalog must accept as they are. */
export interface InstalledPostgresApp { database: string; ownerRole: string; container: string }

/** The trusted extensions Market apps create in their own databases today. */
const TRUSTED_EXTENSIONS = ['pg_trgm', 'uuid-ossp', 'citext', 'pgcrypto', 'fuzzystrmatch', 'unaccent'];

export async function verifyAppUpdatePostgresCatalog(
  installed: InstalledPostgresApp[] = [{ database: 'ye_cinema', ownerRole: 'ye_cinema', container: 'app-cinema' }],
) {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
  const database = `ye_update_catalog_${suffix}`;
  const ownerRole = `ye_update_owner_${suffix}`;
  const otherRole = `ye_update_other_${suffix}`;
  const file = `/var/lib/postgresql/youeye-catalog-${suffix}.sql`;
  let rolesCreated = false;
  let databaseCreated = false;
  async function sql(target: string, statement: string) {
    await incusUploadFile('youeye-postgres', file, Buffer.from(statement), {mode:'0600'});
    const result = await execCommand('youeye-postgres', ['psql', '--no-psqlrc', '--no-password', '-U', 'youeye', '-d', target,
      '-v', 'ON_ERROR_STOP=1', '-A', '-t', '--file', file], { timeout: 30_000 });
    assert.equal(result.exitCode, 0, 'Disposable PostgreSQL catalog statement failed');
    return result.stdout;
  }
  async function observation(target = database, role = ownerRole) {
    return JSON.parse((await sql(target, appUpdatePostgresCatalogQuery({ database: target, ownerRole: role }))).trim());
  }
  // As the app's own role: a superuser would run any function, whatever its grants.
  async function state() {
    const out = await sql(database, `SET ROLE ${ownerRole}; SELECT json_build_object(
      'extensions',(SELECT json_agg(extname ORDER BY extname) FROM pg_extension WHERE extname<>'plpgsql'),
      'index',to_regclass('public.titles_name_trgm') IS NOT NULL,
      'rows',(SELECT count(*) FROM public.titles),
      'similar',(SELECT count(*) FROM public.titles WHERE similarity(name::text, 'Title 42') = 1),
      'trigramOperator',(SELECT count(*) > 0 FROM public.titles WHERE name::text % 'Title 42'),
      'citextEquals',(SELECT count(*) FROM public.titles WHERE name = 'TITLE 42'),
      'others',(SELECT levenshtein('kitten','sitting') = 3 AND unaccent('Crème') = 'Creme'
        AND length(gen_random_bytes(4)) = 4 AND uuid_generate_v4() IS NOT NULL));`);
    return JSON.parse(out.trim().split('\n').at(-1)!);
  }
  try {
    // Atomic role creation refuses any existing name. Neither login has a password.
    await sql('youeye', `BEGIN; CREATE ROLE ${ownerRole} LOGIN; CREATE ROLE ${otherRole} LOGIN; COMMIT;`);
    rolesCreated = true;
    await sql('youeye', `CREATE DATABASE ${database} OWNER ${ownerRole};`);
    databaseCreated = true;
    await sql(database, `SET ROLE ${ownerRole}; CREATE TABLE public.items (id integer PRIMARY KEY, value text);
      CREATE FUNCTION public.catalog_trigger() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END; $$;
      CREATE TRIGGER catalog_trigger BEFORE INSERT ON public.items FOR EACH ROW EXECUTE FUNCTION public.catalog_trigger();`);
    const ordinary = await observation();
    assert.deepEqual(ordinary.foreignOwners, []);
    assert.ok(!ordinary.foreignWriters.includes(otherRole), 'Invoker trigger EXECUTE does not grant table writes');
    await sql(database, `SET ROLE ${ownerRole}; ALTER FUNCTION public.catalog_trigger() SECURITY DEFINER;`);
    const privileged = await observation();
    assert.ok(privileged.foreignWriters.includes(otherRole), 'Privileged trigger EXECUTE remains an independent writer');
    await sql(database, `SET ROLE ${ownerRole}; ALTER FUNCTION public.catalog_trigger() SECURITY INVOKER;
      GRANT INSERT ON TABLE public.items TO ${otherRole};`);
    assert.ok((await observation()).foreignWriters.includes(otherRole), 'Actual DML privileges remain foreign writers');
    await sql(database, `SET ROLE ${ownerRole}; REVOKE INSERT ON TABLE public.items FROM ${otherRole};`);
    assert.ok(!(await observation()).foreignWriters.includes(otherRole));
    // Apps' migrations create ordinary routines, executable by PUBLIC: invoker ones in a trusted language run with
    // the caller's privileges and are not writers; SECURITY DEFINER or untrusted-language ones are.
    await sql(database, `SET ROLE ${ownerRole};
      CREATE FUNCTION public.catalog_value(integer) RETURNS text LANGUAGE sql STABLE AS $$ SELECT value FROM public.items WHERE id=$1 $$;
      CREATE FUNCTION public.catalog_touch() RETURNS void LANGUAGE plpgsql AS $$ BEGIN UPDATE public.items SET value=value; END; $$;`);
    assert.ok(!(await observation()).foreignWriters.includes(otherRole), 'Invoker sql and plpgsql routines are not writers');
    await sql(database, `SET ROLE ${ownerRole}; ALTER FUNCTION public.catalog_touch() SECURITY DEFINER;`);
    assert.ok((await observation()).foreignWriters.includes(otherRole), 'A SECURITY DEFINER routine remains a writer');
    await sql(database, `SET ROLE ${ownerRole}; ALTER FUNCTION public.catalog_touch() SECURITY INVOKER;`);
    await sql(database, `CREATE FUNCTION public.catalog_internal(integer) RETURNS integer LANGUAGE internal STRICT AS 'int4inc';
      ALTER FUNCTION public.catalog_internal(integer) OWNER TO ${ownerRole};`);
    assert.ok((await observation()).foreignWriters.includes(otherRole), 'An untrusted-language routine remains a writer');
    await sql(database, `DROP FUNCTION public.catalog_internal(integer);`);
    assert.ok(!(await observation()).foreignWriters.includes(otherRole));

    // Trusted extensions created by the app role, as app migrations do, with data and an index that needs one.
    await sql(database, `SET ROLE ${ownerRole};
      ${TRUSTED_EXTENSIONS.map(e => `CREATE EXTENSION "${e}";`).join('\n')}
      CREATE TABLE public.titles (id uuid PRIMARY KEY DEFAULT uuid_generate_v4(), name citext NOT NULL,
        digest bytea NOT NULL DEFAULT gen_random_bytes(8));
      INSERT INTO public.titles (name) SELECT 'Title ' || g FROM generate_series(1, 500) g;
      CREATE INDEX titles_name_trgm ON public.titles USING gin ((name::text) gin_trgm_ops);
      SELECT levenshtein('kitten','sitting'), unaccent('Crème');`);
    const extended = await observation();
    assert.equal(extended.unsupported, false, 'Trusted extensions are supported');
    assert.deepEqual(extended.foreignOwners, [], 'Extension members are not foreign owners');
    assert.ok(!extended.foreignWriters.includes(otherRole), 'Invoker extension functions do not make writers');
    // A member function made SECURITY DEFINER runs as its superuser owner: a writer again.
    await sql(database, `ALTER FUNCTION public.similarity(text,text) SECURITY DEFINER;`);
    assert.ok((await observation()).foreignWriters.includes(otherRole), 'SECURITY DEFINER members remain writers');
    await sql(database, `ALTER FUNCTION public.similarity(text,text) SECURITY INVOKER;`);
    assert.ok(!(await observation()).foreignWriters.includes(otherRole));
    // An untrusted extension can't be recreated by the app role on rollback.
    await sql(database, `CREATE EXTENSION pageinspect;`);
    assert.equal((await observation()).unsupported, true, 'Untrusted extensions stay unsupported');
    await sql(database, `DROP EXTENSION pageinspect;`);
    assert.equal((await observation()).unsupported, false);
    // An ordinary object the admin made is still a foreign owner.
    await sql(database, `CREATE TABLE public.admin_made (id integer);`);
    assert.deepEqual((await observation()).foreignOwners, ['youeye'], 'Admin objects remain foreign owners');
    await sql(database, `DROP TABLE public.admin_made;`);
    assert.deepEqual((await observation()).foreignOwners, []);

    // Rollback on the real engine: the restore runs as the app role and recreates every extension.
    const before = await state();
    assert.deepEqual(before, { extensions: [...TRUSTED_EXTENSIONS].sort(), index: true, rows: 500, similar: 1,
      trigramOperator: true, citextEquals: 1, others: true });
    const appId = `catalog-${suffix}`;
    const runtime: AppUpdatePostgresRuntime = { lifecycleExcluded: true, ingressBlocked: true,
      engine: { name: 'youeye-postgres', state: 'Running' },
      credentialUses: [{ appId, engine: 'youeye-postgres', database, role: ownerRole,
        container: `app-${appId}`, state: 'Stopped', clientAddresses: [] }] };
    const provider = createAppUpdatePostgresProvider({ appId, engine: 'youeye-postgres', database, ownerRole,
      adminRole: 'youeye', adminRoles: ['youeye'], maxDumpBytes: 64 * 1024 * 1024, operationId: randomUUID() },
    incusAppUpdatePostgresIO(async () => structuredClone(runtime), async () => undefined));
    let security: AppUpdatePostgresSecurity | undefined;
    try {
      const fence = await provider.preflightFence(async () => undefined);
      const checkpoint = await provider.dump(fence);
      await provider.unfence(fence, 'apply');
      // What a failed app update can leave behind: extensions it dropped have no line in the current security.
      await sql(database, `SET ROLE ${ownerRole}; DROP INDEX public.titles_name_trgm; DELETE FROM public.titles;
        DROP EXTENSION pg_trgm CASCADE; DROP EXTENSION unaccent; DROP EXTENSION citext CASCADE;`);
      await provider.restore(fence, checkpoint, { persistSecurity: async s => { security = s; } });
      assert.ok(security, 'Current security was captured before the drop');
      await provider.unfence(fence, 'original');
      await provider.verify('original', fence);
    } finally {
      await provider.cleanupStaging();
    }
    assert.deepEqual(await state(), before, 'Extensions, index and rows are back, and the app role can use them');
    const restored = await observation();
    assert.equal(restored.unsupported, false);
    assert.deepEqual(restored.foreignOwners, []);
    assert.ok(!restored.foreignWriters.includes(otherRole));

    // Installed apps' own databases, with their live sessions matched against the app's addresses.
    const apps = [];
    for (const app of installed) {
      const c = await observation(app.database, app.ownerRole);
      assert.equal(c.unsupported, false, `${app.database} is supported`);
      assert.deepEqual(c.foreignOwners, [], `${app.database} has no foreign owners`);
      assert.deepEqual(c.foreignWriters.filter((r: string) => r !== app.ownerRole && r !== 'youeye'), [],
        `${app.database} has no foreign writers`);
      const sessions = c.sessions.filter((s: {role:string;address:string|null}) => s.role === app.ownerRole && s.address);
      assert.ok(sessions.length > 0, `Expected a live connection of ${app.container}`);
      // From Incus, not the container: minimal images (BusyBox) have no `hostname -I`.
      const network = ((await getInstanceState(app.container)).metadata as
        { network?: Record<string, { addresses?: Array<{ address: string }> }> } | undefined)?.network ?? {};
      const own = Object.values(network).flatMap(n => (n.addresses ?? []).map(a => a.address));
      assert.ok(sessions.every((s:{address:string}) => !s.address.includes('/') && own.includes(s.address)));
      apps.push({ database: app.database, extensions: await sql(app.database,
        `SELECT string_agg(extname, ',' ORDER BY extname) FROM pg_extension WHERE extname<>'plpgsql';`).then(s => s.trim()) });
    }
    return {invokerTriggerPassed:true,securityDefinerRejected:true,foreignDMLRejected:true,
      invokerRoutinesPassed:true,untrustedLanguageRejected:true,trustedExtensionsPassed:true,untrustedExtensionRejected:true,adminObjectRejected:true,
      rollbackRecreatedExtensions:true,exactNativeAddressPassed:true,apps};
  } finally {
    if (databaseCreated) await sql('youeye', `DROP DATABASE ${database} WITH (FORCE);`);
    if (rolesCreated) await sql('youeye', `DROP ROLE ${ownerRole}; DROP ROLE ${otherRole};`);
    const removed = await execCommand('youeye-postgres',['rm','--',file],{timeout:10_000});
    assert.equal(removed.exitCode,0,'Disposable catalog input cleanup failed');
  }
}

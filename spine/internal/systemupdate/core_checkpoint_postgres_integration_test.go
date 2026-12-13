package systemupdate

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Explicitly admitted local SQL integration: real PostgreSQL, dump and restore;
// appliance/container/snapshot observations remain fixtures. No TCP listener,
// existing database, installed appliance or owner credential is involved.
// realCheckpointPostgres is a real PostgreSQL in a temporary folder, reached by the checkpoint's commands in place of
// youeye-postgres: psql, pg_dump, pg_restore and sh scripts run on it locally.
type realCheckpointPostgres struct {
	p    NativeCoreCheckpoint
	j    CoreJournal
	root string
	sql  func(database, query string) string
}

func startRealCheckpointPostgres(t *testing.T) realCheckpointPostgres {
	t.Helper()
	if os.Getenv("YOUEYE_CORE_POSTGRES_TEST") != "1" {
		t.Skip("set YOUEYE_CORE_POSTGRES_TEST=1 for admitted PostgreSQL integration")
	}
	bin := os.Getenv("YOUEYE_TEST_POSTGRES_BIN")
	if bin == "" {
		bin = "/usr/lib/postgresql/17/bin"
	}
	if !filepath.IsAbs(bin) {
		t.Fatal("absolute PostgreSQL tool directory required")
	}
	for _, name := range []string{"initdb", "pg_ctl", "psql", "pg_dump", "pg_restore"} {
		if _, err := os.Stat(filepath.Join(bin, name)); err != nil {
			t.Fatal("required PostgreSQL test tools unavailable")
		}
	}
	root, err := os.MkdirTemp("", "youeye-core-postgres-test-")
	if err != nil {
		t.Fatal(err)
	}
	started := false
	t.Cleanup(func() {
		if started {
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, filepath.Join(bin, "pg_ctl"), "-D", filepath.Join(root, "data"), "-m", "fast", "-w", "stop")
			cmd.Stdout, cmd.Stderr = io.Discard, io.Discard
			if err := cmd.Run(); err != nil {
				t.Errorf("owned PostgreSQL fixture did not stop; retained %s", root)
				return
			}
		}
		if err := os.RemoveAll(root); err != nil {
			t.Errorf("fixture cleanup failed: %v", err)
		}
	})
	env := []string{"PATH=" + bin + ":/usr/bin:/bin", "LC_ALL=C", "PGHOST=" + root, "PGUSER=youeye", "PGCONNECT_TIMEOUT=5"}
	run := func(name string, args ...string) ([]byte, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, filepath.Join(bin, name), args...)
		cmd.Env = env
		cmd.Stderr = io.Discard
		return cmd.Output()
	}
	if _, err := run("initdb", "-D", filepath.Join(root, "data"), "--username=youeye", "--auth-local=trust", "--auth-host=reject", "--no-locale", "--encoding=UTF8"); err != nil {
		t.Fatal("fixture init failed", err)
	}
	started = true // a lost startup acknowledgement still requires owned-process cleanup
	if _, err := run("pg_ctl", "-D", filepath.Join(root, "data"), "-l", filepath.Join(root, "server.log"), "-o", "-c listen_addresses='' -c unix_socket_directories="+root+" -c shared_buffers=32MB -c max_connections=10", "-w", "start"); err != nil {
		t.Fatal("fixture start failed", err)
	}
	started = true
	sql := func(database, query string) string {
		t.Helper()
		raw, err := run("psql", "--no-psqlrc", "--dbname="+database, "--set=ON_ERROR_STOP=1", "--tuples-only", "--no-align", "--command", query)
		if err != nil {
			t.Fatal("fixture SQL failed", err)
		}
		return strings.TrimSpace(string(raw))
	}
	p, j, _, _ := databaseCheckpointFixture(t)
	native := p.Capture
	p.Capture = func(ctx context.Context, program string, args ...string) ([]byte, error) {
		if program == "incus" && args[0] == "exec" && args[1] == "youeye-postgres" {
			offset := -1
			for i, arg := range args {
				if arg == "psql" {
					offset = i
					break
				}
			}
			if offset < 0 {
				for i, arg := range args {
					if arg == "sh" && i > 0 && args[i-1] == "--" {
						// A script in the database's container: the fixture's files are local.
						cmd := exec.CommandContext(ctx, "sh", args[i+1:]...)
						cmd.Env = env
						return cmd.Output()
					}
				}
				return nil, fmt.Errorf("unexpected database fixture command")
			}
			return run("psql", args[offset+1:]...)
		}
		return native(ctx, program, args...)
	}
	p.Stream = func(ctx context.Context, out io.Writer, program string, args ...string) error {
		offset := -1
		for i, arg := range args {
			if arg == "pg_dump" {
				offset = i
				break
			}
		}
		if offset < 0 {
			return fmt.Errorf("unexpected dump command")
		}
		cmd := exec.CommandContext(ctx, filepath.Join(bin, "pg_dump"), args[offset+1:]...)
		cmd.Env = env
		cmd.Stdout, cmd.Stderr = out, io.Discard
		return cmd.Run()
	}
	p.RestoreStream = func(ctx context.Context, in io.Reader, program string, args ...string) error {
		offset := -1
		for i, arg := range args {
			if arg == "pg_restore" {
				offset = i
				break
			}
		}
		if offset < 0 {
			for i, arg := range args {
				if arg == "sh" && i > 0 && args[i-1] == "--" {
					// YouEye ID's restore script: pg_restore and psql are the fixture's.
					cmd := exec.CommandContext(ctx, "sh", args[i+1:]...)
					cmd.Env = env
					cmd.Stdin, cmd.Stdout, cmd.Stderr = in, io.Discard, os.Stderr
					return cmd.Run()
				}
			}
			return fmt.Errorf("unexpected restore command")
		}
		cmd := exec.CommandContext(ctx, filepath.Join(bin, "pg_restore"), args[offset+1:]...)
		cmd.Env = env
		cmd.Stdin, cmd.Stdout, cmd.Stderr = in, io.Discard, io.Discard
		return cmd.Run()
	}
	return realCheckpointPostgres{p: p, j: j, root: root, sql: sql}
}

func TestCoreCheckpointPostgresRoundTrip(t *testing.T) {
	pg := startRealCheckpointPostgres(t)
	p, j, sql := pg.p, pg.j, pg.sql
	sql("postgres", "CREATE DATABASE youeye")
	sql("postgres", "CREATE DATABASE youeye_ui")
	sql("postgres", "CREATE ROLE fixture_reader")
	for _, database := range []string{"youeye", "youeye_ui"} {
		sql(database, `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO fixture_reader;
   CREATE TABLE identity_fixture(id integer PRIMARY KEY, decision text NOT NULL);
   INSERT INTO identity_fixture VALUES(1,'retained-authority');
   CREATE TABLE core_fixture(id integer PRIMARY KEY,value text NOT NULL);
   INSERT INTO core_fixture VALUES(1,'checkpoint-value');
   GRANT UPDATE(value) ON core_fixture TO fixture_reader;
   ALTER TABLE core_fixture ENABLE ROW LEVEL SECURITY;
   CREATE POLICY fixture_read ON core_fixture FOR SELECT TO fixture_reader USING (true);
   CREATE FUNCTION public.fixture_allowed(i integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT i > 0';`)
	}
	record, err := p.Read(j)
	if err != nil {
		t.Fatal(err)
	}
	record.Databases, err = p.InspectDatabases(context.Background())
	if err != nil {
		t.Fatal("real catalog inspection failed", err)
	}
	if err := p.saveRecord(record); err != nil {
		t.Fatal(err)
	}
	if _, err := p.CaptureDatabases(context.Background(), j); err != nil {
		t.Fatal("real dump capture failed", err)
	}
	for _, database := range []string{"youeye", "youeye_ui"} {
		sql(database, "UPDATE core_fixture SET value='after-update'")
	}
	j = activatePairedRecoveryFixture(t, p, j)
	restored, err := p.RestoreDatabases(context.Background(), j)
	if err != nil {
		t.Fatal("real transactional restore failed", err)
	}
	if restored.Phase != "databases-restored" {
		t.Fatal("incomplete restore")
	}
	for _, database := range []string{"youeye", "youeye_ui"} {
		if sql(database, "SELECT value FROM core_fixture WHERE id=1") != "checkpoint-value" {
			t.Fatal("ordinary data was not restored")
		}
		if sql(database, "SELECT decision FROM identity_fixture WHERE id=1") != "retained-authority" {
			t.Fatal("authority changed")
		}
	}
	if err := p.VerifyDatabaseSecurity(context.Background(), restored.Databases); err != nil {
		t.Fatal("permission fingerprint changed across restore", err)
	}
	// A later grant change must be visible before any further recovery effects.
	sql("youeye", "REVOKE UPDATE(value) ON core_fixture FROM fixture_reader")
	if err := p.VerifyDatabaseSecurity(context.Background(), restored.Databases); err == nil {
		t.Fatal("column revocation was not detected")
	}
	// The dump is actual custom-format data, not a mocked header.
	path, _ := p.databaseArchivePath(j, "youeye")
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) < 1024 || !bytes.HasPrefix(raw, []byte("PGDMP")) {
		t.Fatal("missing actual PostgreSQL archive", err)
	}
}

// identityDatabaseLikeTheControlPanel makes youeye_id as the Control Panel's ensureIdentityDatabase does (owned by
// youeye, its schema and objects by youeye_id_owner, rows for youeye_id_app), with its pg_hba block and password files.
func identityDatabaseLikeTheControlPanel(t *testing.T, pg realCheckpointPostgres) {
	t.Helper()
	sql := pg.sql
	sql("postgres", "CREATE ROLE youeye_id_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD 'owner-fixture'")
	sql("postgres", "CREATE ROLE youeye_id_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD 'app-fixture'")
	sql("postgres", "CREATE DATABASE youeye_id OWNER youeye")
	sql("postgres", "REVOKE ALL ON DATABASE youeye_id FROM PUBLIC; GRANT CONNECT ON DATABASE youeye_id TO youeye_id_owner, youeye_id_app")
	sql("youeye_id", `ALTER SCHEMA public OWNER TO youeye_id_owner;
   REVOKE ALL ON SCHEMA public FROM PUBLIC;
   GRANT USAGE ON SCHEMA public TO youeye_id_app;
   ALTER DEFAULT PRIVILEGES FOR ROLE youeye_id_owner IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO youeye_id_app;
   ALTER DEFAULT PRIVILEGES FOR ROLE youeye_id_owner IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO youeye_id_app;
   SET ROLE youeye_id_owner;
   CREATE TABLE identity_users(id serial PRIMARY KEY, username text NOT NULL UNIQUE);
   INSERT INTO identity_users(username) VALUES ('owner'), ('second');
   CREATE TABLE admission_policies(app_id text PRIMARY KEY, revision integer NOT NULL);
   INSERT INTO admission_policies VALUES ('notes', 3);
   CREATE TABLE identity_database_origin(origin text NOT NULL);
   INSERT INTO identity_database_origin VALUES ('fresh');
   RESET ROLE;
   REVOKE INSERT, UPDATE, DELETE ON identity_database_origin FROM youeye_id_app;`)
	hba := filepath.Join(pg.root, "data", "pg_hba.conf")
	current, err := os.ReadFile(hba)
	if err != nil {
		t.Fatal(err)
	}
	block := strings.Join([]string{
		"# youeye-id begin: managed by YouEye (YouEye ID's database logins), first so they match first",
		"host youeye_id youeye_id_app 10.0.0.3/32 scram-sha-256",
		"host all youeye_id_app all reject",
		"host youeye_id youeye_id_owner 10.0.0.2/32 scram-sha-256",
		"host all youeye_id_owner all reject",
		"local all youeye_id_app reject",
		"local all youeye_id_owner reject",
		"# youeye-id end",
	}, "\n")
	if err := os.WriteFile(hba, append([]byte(block+"\n"), current...), 0600); err != nil {
		t.Fatal(err)
	}
	sql("postgres", "SELECT pg_reload_conf()")
	if sql("postgres", "SELECT count(*) FROM pg_hba_file_rules WHERE 'youeye_id_app' = ANY(user_name) AND error IS NULL") != "3" {
		t.Fatal("the fixture's pg_hba block was not taken")
	}
	secrets := filepath.Join(pg.p.DataRoot, "postgres")
	if err := os.MkdirAll(secrets, 0700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{".youeye_id_owner_password", ".youeye_id_app_password", ".pg_password"} {
		if err := os.WriteFile(filepath.Join(secrets, name), []byte("fixture"), 0600); err != nil {
			t.Fatal(err)
		}
	}
}

func checkpointPlatformFixture(t *testing.T, pg realCheckpointPostgres) {
	t.Helper()
	pg.sql("postgres", "CREATE DATABASE youeye")
	pg.sql("postgres", "CREATE DATABASE youeye_ui")
	for _, database := range []string{"youeye", "youeye_ui"} {
		pg.sql(database, `CREATE TABLE identity_fixture(id integer PRIMARY KEY, decision text NOT NULL);
   INSERT INTO identity_fixture VALUES(1,'retained-authority');
   CREATE TABLE core_fixture(id integer PRIMARY KEY,value text NOT NULL);
   INSERT INTO core_fixture VALUES(1,'checkpoint-value');`)
	}
}

func captureRealCheckpoint(t *testing.T, pg realCheckpointPostgres) NativeCoreCheckpointRecord {
	t.Helper()
	record, err := pg.p.Read(pg.j)
	if err != nil {
		t.Fatal(err)
	}
	record.Databases, err = pg.p.InspectDatabases(context.Background())
	if err != nil {
		t.Fatal("real catalog inspection failed", err)
	}
	if err := pg.p.saveRecord(record); err != nil {
		t.Fatal(err)
	}
	record, err = pg.p.CaptureDatabases(context.Background(), pg.j)
	if err != nil {
		t.Fatal("real dump capture failed", err)
	}
	return record
}

// A System update after the move: youeye_id is in the checkpoint and comes back as it was, its objects still its
// owner login's and its rows the runtime login's to change; a later recovery leaves it alone.
func TestCoreCheckpointPostgresIdentityDatabaseRoundTrip(t *testing.T) {
	pg := startRealCheckpointPostgres(t)
	checkpointPlatformFixture(t, pg)
	identityDatabaseLikeTheControlPanel(t, pg)
	record := captureRealCheckpoint(t, pg)
	found := false
	for _, db := range record.Databases {
		found = found || (db.Name == coreIdentityDatabase && db.Owner == "youeye" && db.DumpState != "")
	}
	if !found {
		t.Fatalf("youeye_id is not in the checkpoint: %+v", record.Databases)
	}
	// Its identity_* rows are in the digest, so they are the checkpoint's again once it is restored: a change the
	// update made there is rolled back with the rest.
	pg.sql("youeye_id", "UPDATE identity_users SET username='renamed' WHERE username='second'")
	j := activatePairedRecoveryFixture(t, pg.p, pg.j)
	pg.sql("youeye_id", "UPDATE admission_policies SET revision=4; INSERT INTO admission_policies VALUES ('wiki', 1)")
	restored, err := pg.p.RestoreDatabases(context.Background(), j)
	if err != nil {
		t.Fatal("the paired restore of youeye_id failed", err)
	}
	if pg.sql("youeye_id", "SELECT string_agg(username, ',' ORDER BY id) FROM identity_users") != "owner,second" ||
		pg.sql("youeye_id", "SELECT string_agg(app_id || ':' || revision, ',') FROM admission_policies") != "notes:3" {
		t.Fatal("youeye_id's rows were not restored")
	}
	if pg.sql("youeye_id", "SELECT string_agg(DISTINCT pg_get_userbyid(relowner)::text, ',') FROM pg_class WHERE relnamespace='public'::regnamespace") != "youeye_id_owner" {
		t.Fatal("youeye_id's objects changed owner")
	}
	if pg.sql("youeye_id", "SELECT has_table_privilege('youeye_id_app','identity_users','INSERT') AND NOT has_schema_privilege('youeye_id_app','public','CREATE')") != "t" {
		t.Fatal("the runtime login's grants changed")
	}
	if pg.sql("postgres", "SELECT count(*) FROM pg_roles WHERE rolname LIKE 'youeye\\_id\\_%'") != "2" {
		t.Fatal("the logins went")
	}
	// The owner's record of where the tables came from stays read-only for the runtime login, and the owner's default
	// privileges came back with the archive: a table the owner makes later still gives the runtime login its rows.
	if pg.sql("youeye_id", "SELECT has_table_privilege('youeye_id_app','identity_database_origin','SELECT') AND NOT has_table_privilege('youeye_id_app','identity_database_origin','INSERT')") != "t" {
		t.Fatal("the restore gave the runtime login writes on the origin record")
	}
	if pg.sql("youeye_id", "SELECT count(*) FROM pg_default_acl WHERE defaclrole='youeye_id_owner'::regrole") != "2" {
		t.Fatal("the owner's default privileges did not come back")
	}
	if err := pg.p.VerifyDatabaseSecurity(context.Background(), restored.Databases); err != nil {
		t.Fatal("permission fingerprint changed across restore", err)
	}
}

// A default privilege of the owner login for the whole database (no schema), as an older Control Panel or a manual
// fix may have left, is lifted for the restore like the per-schema ones: the archive's tables come back with their
// own grants only (the origin record stays read-only for the runtime login), and the default privilege itself comes
// back with the archive.
func TestCoreCheckpointPostgresIdentityRestoreLiftsGlobalDefaultPrivileges(t *testing.T) {
	pg := startRealCheckpointPostgres(t)
	checkpointPlatformFixture(t, pg)
	identityDatabaseLikeTheControlPanel(t, pg)
	pg.sql("youeye_id", "ALTER DEFAULT PRIVILEGES FOR ROLE youeye_id_owner GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO youeye_id_app")
	record := captureRealCheckpoint(t, pg)
	before := pg.sql("youeye_id", "SELECT string_agg(defaclnamespace::text || ':' || defaclobjtype::text || ':' || defaclacl::text, ';' ORDER BY defaclnamespace, defaclobjtype::text) FROM pg_default_acl")
	pg.sql("youeye_id", "UPDATE admission_policies SET revision=7")
	j := activatePairedRecoveryFixture(t, pg.p, pg.j)
	restored, err := pg.p.RestoreDatabases(context.Background(), j)
	if err != nil {
		t.Fatal("the paired restore of youeye_id failed", err)
	}
	if pg.sql("youeye_id", "SELECT string_agg(app_id || ':' || revision, ',') FROM admission_policies") != "notes:3" {
		t.Fatal("youeye_id's rows were not restored")
	}
	if pg.sql("youeye_id", "SELECT has_table_privilege('youeye_id_app','identity_database_origin','SELECT') AND NOT has_table_privilege('youeye_id_app','identity_database_origin','INSERT')") != "t" {
		t.Fatal("the global default privilege gave the runtime login writes on the origin record")
	}
	if after := pg.sql("youeye_id", "SELECT string_agg(defaclnamespace::text || ':' || defaclobjtype::text || ':' || defaclacl::text, ';' ORDER BY defaclnamespace, defaclobjtype::text) FROM pg_default_acl"); after != before {
		t.Fatalf("default privileges changed across the restore:\n%s\n%s", before, after)
	}
	if err := pg.p.VerifyDatabaseSecurity(context.Background(), restored.Databases); err != nil {
		t.Fatal("permission fingerprint changed across restore", err)
	}
	_ = record
}

// A cut archive changes nothing in youeye_id: no COMMIT is written, so neither the lifted default privileges nor any
// dropped table stays behind, and the restore reports a failure.
func TestCoreCheckpointPostgresIdentityRestoreCutArchiveChangesNothing(t *testing.T) {
	pg := startRealCheckpointPostgres(t)
	checkpointPlatformFixture(t, pg)
	identityDatabaseLikeTheControlPanel(t, pg)
	record := captureRealCheckpoint(t, pg)
	before := pg.sql("youeye_id", "SELECT count(*) FROM pg_default_acl")
	pg.sql("youeye_id", "UPDATE admission_policies SET revision=9")
	var archive string
	for _, db := range record.Databases {
		if db.Name == coreIdentityDatabase {
			path, err := pg.p.databaseArchivePath(pg.j, db.Name)
			if err != nil {
				t.Fatal(err)
			}
			archive = path
		}
	}
	raw, err := os.ReadFile(archive)
	if err != nil || len(raw) < 512 {
		t.Fatal("no youeye_id archive", err)
	}
	if err := pg.p.restoreDatabase(context.Background(), coreIdentityDatabase, bytes.NewReader(raw[:len(raw)*2/3])); err == nil {
		t.Fatal("a cut archive was reported restored")
	}
	if pg.sql("youeye_id", "SELECT string_agg(app_id || ':' || revision, ',') FROM admission_policies") != "notes:9" ||
		pg.sql("youeye_id", "SELECT count(*) FROM pg_default_acl") != before || before != "2" {
		t.Fatal("a cut archive changed youeye_id")
	}
}

// A rollback across the update's migrations: the new release added an index, a column, an enum, a function,
// a table with a foreign key to an archived one and an identity row, in youeye_id and youeye_ui, so their digests
// differ before the restore. The restore runs anyway (only the cluster's authority must be the checkpoint's), leaves
// nothing of the migration behind, and the databases' digests are the checkpoint's again.
func TestCoreCheckpointPostgresRollbackAcrossMigrations(t *testing.T) {
	pg := startRealCheckpointPostgres(t)
	checkpointPlatformFixture(t, pg)
	identityDatabaseLikeTheControlPanel(t, pg)
	record := captureRealCheckpoint(t, pg)
	for _, db := range record.Databases {
		if !validSHA256(db.ClusterSHA256) {
			t.Fatalf("no cluster digest in the checkpoint: %+v", db)
		}
	}
	pg.sql("youeye_id", `SET ROLE youeye_id_owner;
   CREATE INDEX identity_users_username_lower ON identity_users (lower(username));
   ALTER TABLE identity_users ADD COLUMN created_at timestamptz;
   CREATE TYPE identity_kind AS ENUM ('person', 'service');
   CREATE TABLE identity_links(id serial PRIMARY KEY, user_id integer NOT NULL REFERENCES identity_users(id), kind identity_kind);
   INSERT INTO identity_links(user_id, kind) VALUES (1, 'person');
   INSERT INTO identity_users(username) VALUES ('made-by-the-update');
   CREATE FUNCTION identity_count() RETURNS bigint LANGUAGE sql STABLE AS 'SELECT count(*) FROM identity_users';
   RESET ROLE;`)
	pg.sql("youeye_ui", `CREATE SCHEMA newer;
   CREATE TABLE newer.things(id integer PRIMARY KEY);
   CREATE TABLE core_children(id integer PRIMARY KEY, parent integer NOT NULL REFERENCES core_fixture(id));
   INSERT INTO core_children VALUES (1, 1);
   CREATE VIEW core_view AS SELECT value FROM core_fixture;
   ALTER TABLE core_fixture ADD COLUMN added integer;
   UPDATE core_fixture SET value='after-update';`)
	// The platform database itself: a range type (its constructors depend on it) and an aggregate whose support
	// function comes many routines earlier, so the clear's CASCADE takes the aggregate before the loop reaches it.
	pg.sql("youeye", `CREATE TYPE core_span AS RANGE (subtype = double precision);
   CREATE TABLE core_spans(id integer PRIMARY KEY, span core_span);
   CREATE FUNCTION core_sum_step(integer, integer) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT $1 + $2';
   DO $fill$ BEGIN FOR i IN 1..80 LOOP
     EXECUTE format('CREATE FUNCTION core_filler_%s() RETURNS integer LANGUAGE sql AS ''SELECT %s''', i, i);
   END LOOP; END $fill$;
   CREATE AGGREGATE core_sum(integer) (sfunc = core_sum_step, stype = integer);
   UPDATE core_fixture SET value='after-update';`)
	j := activatePairedRecoveryFixture(t, pg.p, pg.j)
	restored, err := pg.p.RestoreDatabases(context.Background(), j)
	if err != nil {
		t.Fatal("the rollback across migrations failed", err)
	}
	if pg.sql("youeye", "SELECT value FROM core_fixture WHERE id=1") != "checkpoint-value" ||
		pg.sql("youeye", "SELECT count(*) FROM pg_proc WHERE pronamespace='public'::regnamespace") != "0" ||
		pg.sql("youeye", "SELECT count(*) FROM pg_type WHERE typname IN ('core_span','core_spans')") != "0" {
		t.Fatal("the migration outlived the rollback in youeye")
	}
	if err := pg.p.VerifyDatabaseSecurity(context.Background(), restored.Databases); err != nil {
		t.Fatal("the databases are not the checkpoint's after the rollback", err)
	}
	if pg.sql("youeye_id", "SELECT string_agg(username, ',' ORDER BY id) FROM identity_users") != "owner,second" ||
		pg.sql("youeye_id", "SELECT count(*) FROM pg_class WHERE relnamespace='public'::regnamespace AND relname IN ('identity_links','identity_users_username_lower')") != "0" ||
		pg.sql("youeye_id", "SELECT count(*) FROM pg_type WHERE typname='identity_kind'") != "0" ||
		pg.sql("youeye_id", "SELECT count(*) FROM pg_proc WHERE proname='identity_count'") != "0" ||
		pg.sql("youeye_id", "SELECT count(*) FROM information_schema.columns WHERE table_name='identity_users' AND column_name='created_at'") != "0" {
		t.Fatal("the migration outlived the rollback in youeye_id")
	}
	if pg.sql("youeye_id", "SELECT string_agg(DISTINCT pg_get_userbyid(relowner)::text, ',') FROM pg_class WHERE relnamespace='public'::regnamespace") != "youeye_id_owner" ||
		pg.sql("youeye_id", "SELECT has_table_privilege('youeye_id_app','identity_users','INSERT') AND NOT has_table_privilege('youeye_id_app','identity_database_origin','INSERT')") != "t" {
		t.Fatal("youeye_id's owners or grants changed")
	}
	if pg.sql("youeye_ui", "SELECT value FROM core_fixture WHERE id=1") != "checkpoint-value" ||
		pg.sql("youeye_ui", "SELECT count(*) FROM pg_namespace WHERE nspname='newer'") != "0" ||
		pg.sql("youeye_ui", "SELECT count(*) FROM pg_class WHERE relnamespace='public'::regnamespace AND relname IN ('core_children','core_view')") != "0" {
		t.Fatal("the migration outlived the rollback in youeye_ui")
	}
}

// A change to the cluster's authority after the checkpoint (a role's password, a database grant) is never restored
// by a database restore, and neither is what the restore's clear leaves (default privileges, the public schema's
// grants, an extension, a large object), so the rollback stops before it changes anything.
func TestCoreCheckpointPostgresRollbackRefusesChangedClusterAuthority(t *testing.T) {
	for name, change := range map[string][2]string{
		"password":           {"postgres", "ALTER ROLE youeye_id_app PASSWORD 'rotated-after-checkpoint'"},
		"grant":              {"postgres", "GRANT CONNECT ON DATABASE youeye_id TO PUBLIC"},
		"role":               {"postgres", "CREATE ROLE appeared_after_checkpoint"},
		"default privileges": {"youeye_ui", "ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO PUBLIC"},
		"public schema":      {"youeye", "GRANT USAGE ON SCHEMA public TO pg_monitor"},
		"extension":          {"youeye_ui", "CREATE EXTENSION IF NOT EXISTS pg_trgm"},
		"large object":       {"youeye", "SELECT lo_create(0)"},
	} {
		t.Run(name, func(t *testing.T) {
			pg := startRealCheckpointPostgres(t)
			checkpointPlatformFixture(t, pg)
			identityDatabaseLikeTheControlPanel(t, pg)
			captureRealCheckpoint(t, pg)
			pg.sql("youeye", "UPDATE core_fixture SET value='after-update'")
			pg.sql("youeye_ui", "UPDATE core_fixture SET value='after-update'")
			pg.sql(change[0], change[1])
			j := activatePairedRecoveryFixture(t, pg.p, pg.j)
			if _, err := pg.p.RestoreDatabases(context.Background(), j); err == nil {
				t.Fatal("restored over a changed cluster authority")
			}
			if pg.sql("youeye", "SELECT value FROM core_fixture WHERE id=1") != "after-update" ||
				pg.sql("youeye_ui", "SELECT value FROM core_fixture WHERE id=1") != "after-update" {
				t.Fatal("a database was restored before the refusal")
			}
		})
	}
}

package systemupdate

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"reflect"
	"regexp"
	"strings"
	"syscall"
	"time"
)

// requirePairedRecovery independently verifies native restore authority. A
// provider callback cannot restore just because a caller supplied a journal.
func (p NativeCoreCheckpoint) requirePairedRecovery(ctx context.Context, j CoreJournal, record NativeCoreCheckpointRecord) error {
	m := CoreManager{Root: p.Root}
	current, err := m.Read()
	if err != nil || current.RequestID != j.RequestID || current.ManifestSHA256 != j.ManifestSHA256 || current.Phase != "recovering" {
		return fmt.Errorf("active native paired recovery required")
	}
	if coreCheckpointUnapplied(current) {
		return fmt.Errorf("activation never started; preserve live data with checkpoint abort")
	}
	fence, restore := false, false
	for _, step := range current.RecoverySteps {
		if step.Name == "recovery-fence" && step.State == "succeeded" && step.Evidence != "" {
			fence = true
		}
		if step.Name == "recovery-paired-restore" && step.State == "started" {
			restore = true
		}
	}
	if !fence || !restore {
		return fmt.Errorf("verified recovery fence and active restore required")
	}
	installed, err := m.ReadReceipt()
	if err != nil || !reflect.DeepEqual(installed, current.Previous) {
		return fmt.Errorf("installed commitment changed; historical restore refused")
	}
	if !reflect.DeepEqual(current.Previous, j.Previous) || record.Inventory.Machine != current.Previous.Machine {
		return fmt.Errorf("retained restore baseline differs")
	}
	if err := p.verifyReservation(j); err != nil {
		return err
	}
	machine, err := p.observeMachine()
	if err != nil || machine != record.Inventory.Machine {
		return fmt.Errorf("recovery machine changed")
	}
	if err := p.verifyContainerIdentities(ctx, record.Inventory, true); err != nil {
		return err
	}
	if err := p.verifyCapturedSnapshots(ctx, record); err != nil {
		return err
	}
	raw, err := p.capture(ctx, "zfs", "list", "-H", "-o", "name,mountpoint", "-t", "filesystem")
	if err != nil {
		return err
	}
	files, err := p.checkpointFileInventory(string(raw), coreCheckpointSnapshot(j.RequestID))
	if err != nil {
		return err
	}
	actualFiles, _ := json.Marshal(files)
	expectedFiles, _ := json.Marshal(record.Inventory.Files)
	if string(actualFiles) != string(expectedFiles) {
		return fmt.Errorf("persistent recovery mount coverage changed")
	}
	currentDBs, err := p.InspectDatabases(ctx)
	if err != nil {
		return err
	}
	if len(currentDBs) != len(record.Databases) {
		return fmt.Errorf("recovery database scope changed")
	}
	prior := map[string]CoreCheckpointDatabase{}
	for _, db := range record.Databases {
		if _, exists := prior[db.Name]; exists {
			return fmt.Errorf("ambiguous recovery database")
		}
		prior[db.Name] = db
	}
	// The cluster's authority (roles, passwords, memberships, database grants) is never restored, so it must be the
	// checkpoint's before anything is. A database's own catalog and identity rows are what its restore brings back:
	// before that restore they may differ (the update's migrations changed them; that is what is being rolled back),
	// and once it ran they must be the checkpoint's exactly. Pointer is never restored and never compared.
	for _, db := range currentDBs {
		old, exists := prior[db.Name]
		if !exists || old.Owner != db.Owner {
			return fmt.Errorf("current database authority differs; preserve it for recovery")
		}
		if db.Name == "pointer" {
			continue
		}
		switch {
		case old.RestoreState == "requested" || old.RestoreState == "restored":
			if old.SecuritySHA256 != db.SecuritySHA256 {
				return fmt.Errorf("restored database authority differs from the checkpoint; preserve it for recovery")
			}
		case old.ClusterSHA256 != "":
			if old.ClusterSHA256 != db.ClusterSHA256 {
				return fmt.Errorf("current database authority differs; preserve it for recovery")
			}
		}
	}
	return nil
}

// coreDatabaseClearSQL opens every platform database's restore, inside its transaction: what a newer release made
// and the archive does not hold would outlive pg_restore --clean (which drops only the archive's own objects) and
// would stop a drop the archive needs (a new table's foreign key), so the restore starts from an empty database:
// the schemas besides public, then public's tables, views and sequences, routines and types go; extensions and
// their objects stay. The archive then makes all it captured again, with its grants. A routine's name is read only
// once it is known to still exist (an earlier CASCADE may have taken it, and the loop's rows are read lazily); a range
// type's own constructors go with their type. Not cleared: extensions, default privileges of roles other than YouEye ID's
// owner, the public schema's grants and large objects; a release that changed one is refused before any restore (they
// are in the checkpoint's cluster digest, coreClusterSecurityQueries), as a changed role is.
const coreDatabaseClearSQL = `DO $youeye_restore_clear$
DECLARE entry record;
BEGIN
  FOR entry IN SELECT n.nspname FROM pg_namespace n
      WHERE n.nspname NOT LIKE 'pg\_%' AND n.nspname NOT IN ('public', 'information_schema')
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_namespace'::regclass AND d.objid = n.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('DROP SCHEMA IF EXISTS %I CASCADE', entry.nspname);
  END LOOP;
  FOR entry IN SELECT c.relname, c.relkind FROM pg_class c
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid
          AND (d.deptype = 'e' OR (c.relkind = 'S' AND d.deptype IN ('a', 'i'))))
      ORDER BY c.relkind = 'S', c.relname
  LOOP
    EXECUTE format('DROP %s IF EXISTS public.%I CASCADE', CASE entry.relkind WHEN 'v' THEN 'VIEW'
      WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'f' THEN 'FOREIGN TABLE' WHEN 'S' THEN 'SEQUENCE' ELSE 'TABLE' END, entry.relname);
  END LOOP;
  FOR entry IN SELECT p.oid, p.prokind FROM pg_proc p
      WHERE p.pronamespace = 'public'::regnamespace
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype IN ('e', 'i'))
  LOOP
    IF EXISTS (SELECT 1 FROM pg_proc WHERE oid = entry.oid) THEN
      EXECUTE format('DROP %s IF EXISTS %s CASCADE', CASE entry.prokind WHEN 'a' THEN 'AGGREGATE' ELSE 'ROUTINE' END, entry.oid::regprocedure);
    END IF;
  END LOOP;
  FOR entry IN SELECT t.typname, t.typtype FROM pg_type t
      WHERE t.typnamespace = 'public'::regnamespace AND t.typtype IN ('c', 'd', 'e', 'r')
        AND (t.typtype <> 'c' OR (SELECT c.relkind FROM pg_class c WHERE c.oid = t.typrelid) = 'c')
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype IN ('e', 'i'))
  LOOP
    EXECUTE format('DROP %s IF EXISTS public.%I CASCADE', CASE entry.typtype WHEN 'd' THEN 'DOMAIN' ELSE 'TYPE' END, entry.typname);
  END LOOP;
END
$youeye_restore_clear$;`

// coreIdentityRestorePrologue opens YouEye ID's restore: its owner login's default privileges are lifted, those in a
// schema and its global ones (of a global entry only what goes beyond PostgreSQL's own default: the owner's own
// privileges and PUBLIC's on routines and types stay; kinds a later PostgreSQL adds, such as large objects, are
// left), so the tables the archive makes again start from PostgreSQL's own default (the owner's privileges only) and
// the archive's GRANTs and its DEFAULT ACL entries give back exactly what was captured. With the defaults in force, a
// table the runtime login may only read (identity_database_origin) would get INSERT, UPDATE and DELETE again: pg_dump
// writes each table's grants against PostgreSQL's default, never against ALTER DEFAULT PRIVILEGES, so the archive
// holds no REVOKE for them. The permission digest then differs and the paired recovery stops with the box down.
const coreIdentityRestorePrologue = `BEGIN;
DO $youeye_id_restore$
DECLARE entry record;
BEGIN
  FOR entry IN SELECT n.nspname AS schema, d.defaclobjtype AS kind, a.grantee
      FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace, aclexplode(d.defaclacl) a
      WHERE d.defaclrole = 'youeye_id_owner'::regrole AND d.defaclobjtype IN ('r', 'S', 'f', 'T', 'n')
        AND (d.defaclnamespace <> 0 OR NOT EXISTS (SELECT 1 FROM aclexplode(acldefault((CASE d.defaclobjtype WHEN 'S' THEN 's'
          ELSE d.defaclobjtype::text END)::"char", d.defaclrole)) x WHERE x.grantee = a.grantee AND x.privilege_type = a.privilege_type))
  LOOP
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE youeye_id_owner %s REVOKE ALL ON %s FROM %s',
      CASE WHEN entry.schema IS NULL THEN '' ELSE format('IN SCHEMA %I', entry.schema) END,
      CASE entry.kind WHEN 'r' THEN 'TABLES' WHEN 'S' THEN 'SEQUENCES' WHEN 'f' THEN 'FUNCTIONS' WHEN 'T' THEN 'TYPES' WHEN 'n' THEN 'SCHEMAS' END,
      CASE WHEN entry.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(entry.grantee)) END);
  END LOOP;
END
$youeye_id_restore$;`

// coreIdentityRestoreScript restores youeye_id in one transaction: the prologue ($1), then the archive (standard
// input) as SQL applied as the owner login, so YouEye ID's objects stay its owner's and never youeye's. COMMIT is
// written only after pg_restore read the whole archive; a cut archive or any failed statement ends with nothing
// changed (psql stops at the first error, and a session that ends inside a transaction rolls it back).
const coreIdentityRestoreScript = `set -eu
set -o pipefail
{
  printf '%s\n' "$1"
  pg_restore --file=- --clean --if-exists --no-owner --role=youeye_id_owner || exit 1
  printf 'COMMIT;\n'
} | psql --no-psqlrc --no-password --username=youeye --dbname=youeye_id --set=ON_ERROR_STOP=1 --set=VERBOSITY=verbose --quiet --output=/dev/null`

// coreDatabaseRestoreScript restores youeye or youeye_ui ($2) the same way, in one transaction: the prologue ($1),
// then the archive as SQL applied as youeye. A cut archive or a failed statement changes nothing.
const coreDatabaseRestoreScript = `set -eu
set -o pipefail
{
  printf '%s\n' "$1"
  pg_restore --file=- --clean --if-exists --no-owner || exit 1
  printf 'COMMIT;\n'
} | psql --no-psqlrc --no-password --username=youeye --dbname="$2" --set=ON_ERROR_STOP=1 --set=VERBOSITY=verbose --quiet --output=/dev/null`

func (p NativeCoreCheckpoint) restoreDatabase(ctx context.Context, database string, input io.Reader) error {
	if !corePlatformDatabase(database) {
		return fmt.Errorf("database is outside core recovery scope")
	}
	// No --create or cluster-role restore: existing database owners, role identity
	// and cluster authority stay in place. A changed cluster authority (roles,
	// passwords, memberships, database grants) blocks this method beforehand; the
	// database's own grants come back from the archive and are checked afterwards.
	// One transaction per database: the clearing prologue (coreDatabaseClearSQL), then the archive.
	args := []string{"exec", "youeye-postgres", "--mode=non-interactive", "--", "sh", "-c", coreDatabaseRestoreScript, "youeye-restore", "BEGIN;\n" + coreDatabaseClearSQL, database}
	if database == coreIdentityDatabase {
		args = []string{"exec", "youeye-postgres", "--mode=non-interactive", "--", "sh", "-c", coreIdentityRestoreScript, "youeye-id-restore", coreIdentityRestorePrologue + "\n" + coreDatabaseClearSQL}
	}
	if p.RestoreStream != nil {
		return p.RestoreStream(ctx, input, "incus", args...)
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Minute)
	defer cancel()
	args = append([]string{"--force-local", "--project", "default"}, args...)
	cmd := exec.CommandContext(ctx, "incus", args...)
	stderr := &coreTailOutput{limit: 16 << 10}
	cmd.Stdin, cmd.Stdout, cmd.Stderr = input, io.Discard, stderr
	if err := cmd.Run(); err != nil {
		reason := coreRestoreFailureReason(stderr.String())
		coreCheckpointNotice(slog.LevelWarn, fmt.Sprintf("the restore of database %s stopped: %s", database, reason))
		return fmt.Errorf("native database restore outcome requires reconciliation (%s)", reason)
	}
	return nil
}

var coreRestoreErrorLine = regexp.MustCompile(`(?m)^(?:psql:[^\n]*?)?ERROR:\s+([0-9A-Z]{5}):\s*(.*)$`)

// coreRestoreObjectKinds are the object kinds a restore's error may name, longest first.
var coreRestoreObjectKinds = []string{"materialized view", "foreign table", "default privileges", "large object", "constraint", "extension", "function", "procedure", "aggregate", "sequence", "schema", "domain", "trigger", "policy", "index", "table", "view", "type", "role", "column", "database", "relation"}

// coreRestoreFailureReason is the short reason of a failed restore: the first ERROR's SQLSTATE and the kind of
// object it names, never the statement, names or rows (the restore scripts run psql with VERBOSITY verbose, which
// puts the SQLSTATE on the line). Without an ERROR line (pg_restore could not read the archive, the command was
// cut) it says so.
func coreRestoreFailureReason(stderr string) string {
	match := coreRestoreErrorLine.FindStringSubmatch(stderr)
	if match == nil {
		if strings.Contains(stderr, "pg_restore:") {
			return "pg_restore stopped before any SQL ran"
		}
		return "no SQL error was reported"
	}
	reason := "SQLSTATE " + match[1]
	message := strings.ToLower(match[2])
	for _, kind := range coreRestoreObjectKinds {
		if strings.Contains(" "+message+" ", " "+kind+" ") {
			return reason + " (" + kind + ")"
		}
	}
	return reason
}

// RestoreDatabases never retries an uncertain restore. PostgreSQL applies each
// custom archive in a single transaction; the durable native receipt records a
// successful outcome only after current authority is checked again. Pairing with
// root/files and operational health is still required before opening ingress.
func (p NativeCoreCheckpoint) RestoreDatabases(ctx context.Context, j CoreJournal) (NativeCoreCheckpointRecord, error) {
	record, err := p.Read(j)
	if err != nil {
		return record, err
	}
	if record.Phase != "captured" && record.Phase != "restoring-databases" && record.Phase != "databases-restored" {
		return record, fmt.Errorf("complete checkpoint required for database recovery")
	}
	if err := p.requirePairedRecovery(ctx, j, record); err != nil {
		return record, err
	}
	// Validate every archive before the first restore, so a later missing member
	// cannot be discovered only after another database has been rewound.
	for _, db := range record.Databases {
		path, err := p.databaseArchivePath(j, db.Name)
		if err != nil {
			return record, err
		}
		if err := verifyCoreDatabaseArchive(path, db); err != nil {
			return record, err
		}
	}
	record.Phase = "restoring-databases"
	if err := p.saveRecord(record); err != nil {
		return record, err
	}
	for i := range record.Databases {
		db := &record.Databases[i]
		if db.Name == "pointer" {
			if db.RestoreState != "" && db.RestoreState != "preserved" {
				return record, fmt.Errorf("independent Pointer database has invalid restore intent")
			}
			db.RestoreState = "preserved"
			if err := p.saveRecord(record); err != nil {
				return record, err
			}
			continue
		}
		if db.RestoreState == "restored" {
			continue
		}
		if db.RestoreState != "" {
			return record, fmt.Errorf("database restore remains uncertain; replay refused")
		}
		if err := p.requirePairedRecovery(ctx, j, record); err != nil {
			return record, err
		}
		path, err := p.databaseArchivePath(j, db.Name)
		if err != nil {
			return record, err
		}
		file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
		if err != nil {
			return record, err
		}
		hash := sha256.New()
		n, err := io.Copy(hash, io.LimitReader(file, db.DumpBytes+1))
		if err != nil || n != db.DumpBytes || fmt.Sprintf("%x", hash.Sum(nil)) != db.DumpSHA256 {
			file.Close()
			return record, fmt.Errorf("database restore input changed")
		}
		if _, err := file.Seek(0, io.SeekStart); err != nil {
			file.Close()
			return record, err
		}
		db.RestoreState = "requested"
		if err := p.saveRecord(record); err != nil {
			file.Close()
			return record, err
		}
		restoreErr := p.restoreDatabase(ctx, db.Name, file)
		file.Close()
		if restoreErr != nil {
			return record, restoreErr
		}
		if err := p.requirePairedRecovery(ctx, j, record); err != nil {
			return record, err
		}
		db.RestoreState = "restored"
		if err := p.saveRecord(record); err != nil {
			return record, err
		}
	}
	record.Phase = "databases-restored"
	return record, p.saveRecord(record)
}

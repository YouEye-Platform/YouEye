package backup

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// fakeCatalogRestic logs its subcommand. "snapshots" prints $FAKE_STATE/snapshots.json (or fails as restic does on
// a wrong key, with exit code 12, or on a drive it can't read); "dump" prints $FAKE_STATE/dump-<snapshot>.
const fakeCatalogRestic = `echo "$3" >> "$FAKE_STATE/log"
case "$3" in
snapshots)
	[ -e "$FAKE_STATE/wrong-key" ] && { echo "Fatal: wrong password or no key found" >&2; exit 12; }
	[ -e "$FAKE_STATE/unreadable" ] && { echo "Fatal: unable to open repository" >&2; exit 1; }
	cat "$FAKE_STATE/snapshots.json" 2>/dev/null || echo '[]' ;;
dump)
	echo "$4 $5" >> "$FAKE_STATE/dumps"
	cat "$FAKE_STATE/dump-$4" 2>/dev/null || { echo "Fatal: cannot dump file: path not found" >&2; exit 1; } ;;
esac
`

const (
	olderPoint   = "backup-20261201T030000Z-0000aaaa"
	oldestPoint  = "backup-20261130T030000Z-0000bbbb"
	storedPoint  = "backup-20261219T030000Z-0000cccc"
	testRecovery = "a recovery key of length"
)

func snapshotID(n int) string { return fmt.Sprintf("%064x", n) }

func testSource() BackupSourceIdentity {
	return BackupSourceIdentity{Schema: "youeye.backup.source.v1", RuntimeKind: "mutable-host", SpineVersion: "0.11.0"}
}

// fakeSnapshots writes the repository's snapshot list: one snapshot per backup ID, and the record each holds
// (none for an ID mapped to "").
func fakeSnapshots(t *testing.T, state string, records map[string]string) {
	t.Helper()
	type snapshot struct {
		ID   string   `json:"id"`
		Time string   `json:"time"`
		Tags []string `json:"tags"`
	}
	list := []snapshot{}
	n := 1
	for _, id := range []string{oldestPoint, olderPoint, storedPoint} {
		record, ok := records[id]
		if !ok {
			continue
		}
		list = append(list, snapshot{ID: snapshotID(n), Time: "2026-12-0" + fmt.Sprint(n) + "T03:00:05.123456789+01:00",
			Tags: []string{"youeye-v1", "backup-id:" + id, "reason:manual"}})
		if record != "" {
			writeTestFile(t, filepath.Join(state, "dump-"+snapshotID(n)), record)
		}
		n++
	}
	raw, _ := json.Marshal(list)
	writeTestFile(t, filepath.Join(state, "snapshots.json"), string(raw))
}

// snapshotFiles puts n snapshot files in the drive's repository, as restic keeps them (counted without the key).
func putSnapshotFiles(t *testing.T, mountpoint string, n int) {
	t.Helper()
	for i := 1; i <= n; i++ {
		writeTestFile(t, filepath.Join(repositoryPath(mountpoint), "snapshots", snapshotID(i)), "encrypted")
	}
}

func setRecordJSON(id, createdAt string, apps []string, shared []string) string {
	record := map[string]interface{}{
		"schema": "youeye.backup.set.v1", "id": id, "createdAt": createdAt, "status": "completed", "apps": apps,
		"sizeBytes": 4096, "reason": "manual", "source": testSource(), "encryption": map[string]string{"cipher": "x"},
	}
	if shared != nil {
		record["sharedFolders"] = shared
	}
	raw, _ := json.Marshal(record)
	return string(raw)
}

func storeTestSet(t *testing.T, mediaID, backupID string) error {
	t.Helper()
	writeTestFile(t, filepath.Join(backupSetsRoot, backupID, "backup-set.json"), "{}")
	_, err := StoreBackupSet(context.Background(), RepositoryStoreRequest{
		MediaID: mediaID, BackupID: backupID, Passphrase: testRecovery, Reason: "manual",
		CreatedAt: "2026-12-19T03:00:00.000Z", Apps: []string{"notes"}, SizeBytes: 100, Source: testSource(),
		SharedFolders: []string{},
	})
	return err
}

// syncRecorder replaces the three sync hooks with ones that note what they synced, in order.
func syncRecorder(t *testing.T) *[]string {
	t.Helper()
	calls := &[]string{}
	previousFile, previousDirectory, previousFilesystem := syncFile, syncDirectory, syncFilesystem
	t.Cleanup(func() { syncFile, syncDirectory, syncFilesystem = previousFile, previousDirectory, previousFilesystem })
	syncFile = func(file *os.File) error { *calls = append(*calls, "file "+file.Name()); return nil }
	syncDirectory = func(path string) error { *calls = append(*calls, "folder "+path); return nil }
	syncFilesystem = func(path string) error { *calls = append(*calls, "filesystem "+path); return nil }
	return calls
}

// The list is written to a temporary file that is synced before it takes the list's name, and the drive's folder is
// synced after the rename; a sync that fails fails the write, and leaves the old list and no temporary file.
func TestCatalogWriteSyncsTheFileAndTheFolder(t *testing.T) {
	mountpoint := t.TempDir()
	calls := syncRecorder(t)
	catalog := recoveryCatalog{Backups: []RecoveryPoint{{BackupID: olderPoint, CreatedAt: "2026-12-01T03:00:00Z", Apps: []string{"notes"}}}}
	if err := writeCatalog(mountpoint, catalog); err != nil {
		t.Fatal(err)
	}
	want := []string{"file " + catalogPath(mountpoint) + fmt.Sprintf(".%d.tmp", os.Getpid()), "folder " + mountpoint}
	if !reflect.DeepEqual(*calls, want) {
		t.Fatalf("synced %q, want %q", *calls, want)
	}
	// In this order: a failed folder sync comes after the rename, so it leaves the new list in place.
	for _, failing := range []struct {
		name string
		fail func()
	}{
		{"file", func() { syncFile = func(*os.File) error { return errors.New("I/O error") } }},
		{"folder", func() { syncDirectory = func(string) error { return errors.New("I/O error") } }},
	} {
		name := failing.name
		before, _ := os.ReadFile(catalogPath(mountpoint))
		syncRecorder(t)
		failing.fail()
		err := writeCatalog(mountpoint, recoveryCatalog{Backups: []RecoveryPoint{}})
		if err == nil || !strings.Contains(err.Error(), "I/O error") {
			t.Fatalf("a failed %s sync: %v, want the write to fail", name, err)
		}
		if leftovers, _ := filepath.Glob(filepath.Join(mountpoint, "*.tmp")); len(leftovers) != 0 {
			t.Fatalf("a failed %s sync left %v", name, leftovers)
		}
		if name == "file" {
			if after, _ := os.ReadFile(catalogPath(mountpoint)); string(after) != string(before) {
				t.Fatalf("a failed file sync replaced the list: %s", after)
			}
		}
	}
}

// A store answers only after the list is written and the drive's filesystem synced; a failed sync fails the store.
func TestStoreFlushesTheDriveBeforeItAnswers(t *testing.T) {
	tempBackupTree(t)
	state := fakeCommand(t, "restic", fakeCatalogRestic)
	mediaID := readyDrive(t)
	mountpoint := mediaMountpoint(mediaID)
	fakeSnapshots(t, state, map[string]string{storedPoint: ""})
	calls := syncRecorder(t)
	listedWhenFlushed := false
	syncFilesystem = func(path string) error {
		*calls = append(*calls, "filesystem "+path)
		listedWhenFlushed = len(catalogBackupIDs(mountpoint)) == 1
		return nil
	}
	if err := storeTestSet(t, mediaID, storedPoint); err != nil {
		t.Fatal(err)
	}
	if last := (*calls)[len(*calls)-1]; last != "filesystem "+mountpoint || !listedWhenFlushed {
		t.Fatalf("syncs %q (listed when flushed: %v), want the drive flushed last, after the list", *calls, listedWhenFlushed)
	}

	syncFilesystem = func(string) error { return errors.New("I/O error") }
	if err := storeTestSet(t, mediaID, storedPoint); err == nil || !strings.Contains(err.Error(), "flush the backup drive") {
		t.Fatalf("a failed drive flush: %v, want the store to fail", err)
	}
}

// A list emptied or cut off by a power cut never shortens to the new point alone: the store reads the older points
// back from the repository first, from the set each holds, and keeps the damaged list aside.
func TestStoreAfterADamagedListKeepsTheOlderPoints(t *testing.T) {
	for name, damaged := range map[string]string{"empty": "", "cut off": `{"schema":"youeye.recovery.catalog.v1","backups":[{"backup_id":"backup-2026`} {
		t.Run(name, func(t *testing.T) {
			tempBackupTree(t)
			state := fakeCommand(t, "restic", fakeCatalogRestic)
			mediaID := readyDrive(t)
			mountpoint := mediaMountpoint(mediaID)
			writeTestFile(t, catalogPath(mountpoint), damaged)
			fakeSnapshots(t, state, map[string]string{
				oldestPoint: "", // its record can't be read: listed with what the snapshot says
				olderPoint:  setRecordJSON(olderPoint, "2026-12-01T03:00:00.123Z", []string{"notes", "immich"}, []string{"media"}),
				storedPoint: "",
			})
			if err := storeTestSet(t, mediaID, storedPoint); err != nil {
				t.Fatal(err)
			}
			points := readCatalog(mountpoint).Backups
			if len(points) != 3 || points[0].BackupID != storedPoint || points[1].BackupID != olderPoint || points[2].BackupID != oldestPoint {
				t.Fatalf("the list holds %#v, want the stored point and both older ones", points)
			}
			older := points[1]
			source := testSource()
			want := RecoveryPoint{BackupID: olderPoint, CreatedAt: "2026-12-01T03:00:00.123Z", Apps: []string{"notes", "immich"},
				SizeBytes: 4096, Reason: "manual", VerifiedAt: older.VerifiedAt, Source: &source, SharedFolders: []string{"media"},
				RebuiltAt: older.RebuiltAt}
			if !reflect.DeepEqual(older, want) || older.RebuiltAt == "" || older.VerifiedAt == "" {
				t.Fatalf("rebuilt point %#v, want %#v with a rebuilt and verified time", older, want)
			}
			oldest := points[2]
			if oldest.CreatedAt != "2026-12-01T02:00:05.123456789Z" || len(oldest.Apps) != 0 || oldest.Source != nil || oldest.SharedFolders != nil || oldest.RebuiltAt == "" {
				t.Fatalf("a point whose record can't be read: %#v, want its snapshot's time and no apps", oldest)
			}
			if points[0].RebuiltAt != "" {
				t.Fatalf("the stored point is marked rebuilt: %#v", points[0])
			}
			kept, _ := filepath.Glob(catalogPath(mountpoint) + ".damaged-*")
			if len(kept) != 1 {
				t.Fatalf("damaged lists kept: %v, want one", kept)
			}
			if raw, _ := os.ReadFile(kept[0]); string(raw) != damaged {
				t.Fatalf("the kept list holds %q, want the damaged one", raw)
			}
			if dumps := loggedLines(t, filepath.Join(state)); indexOfLine(dumps, "dump") < 0 {
				t.Fatalf("restic ran %q, want the records dumped", dumps)
			}
			if raw, _ := os.ReadFile(filepath.Join(state, "dumps")); !strings.Contains(string(raw), " /"+olderPoint+"/backup-set.json") || strings.Contains(string(raw), storedPoint) {
				t.Fatalf("dumped %q, want the older points' records only", raw)
			}
		})
	}
}

// When the repository can't be listed either, a store after a damaged list keeps it aside and fails with the
// reason, instead of writing a list of only its own point.
func TestStoreAfterADamagedListFailsWhenTheDriveCannotBeListed(t *testing.T) {
	tempBackupTree(t)
	state := fakeCommand(t, "restic", fakeCatalogRestic)
	mediaID := readyDrive(t)
	mountpoint := mediaMountpoint(mediaID)
	writeTestFile(t, catalogPath(mountpoint), "")
	writeTestFile(t, filepath.Join(state, "unreadable"), "")
	err := storeTestSet(t, mediaID, storedPoint)
	if err == nil || !strings.Contains(err.Error(), "could not be read back from the drive") {
		t.Fatalf("store: %v, want it to say the list could not be read back", err)
	}
	if _, statErr := os.Stat(catalogPath(mountpoint)); !os.IsNotExist(statErr) {
		t.Fatalf("a list was written: %v", statErr)
	}
	if kept, _ := filepath.Glob(catalogPath(mountpoint) + ".damaged-*"); len(kept) != 1 {
		t.Fatalf("damaged lists kept: %v, want one", kept)
	}
	putSnapshotFiles(t, mountpoint, 1)
	if _, readable, _ := RecoveryPoints(mediaID); readable {
		t.Fatal("the drive's list reads as whole after the failed store")
	}
	// A list that can be read stays whole when the repository can't be listed: it gains the new point.
	writeCatalogForTest(t, mountpoint, olderPoint)
	if err := storeTestSet(t, mediaID, storedPoint); err != nil {
		t.Fatal(err)
	}
	if ids := catalogBackupIDs(mountpoint); strings.Join(ids, " ") != storedPoint+" "+olderPoint {
		t.Fatalf("the list holds %v", ids)
	}
}

func writeCatalogForTest(t *testing.T, mountpoint string, ids ...string) {
	t.Helper()
	catalog := emptyCatalog()
	catalog.HomeFoldersListed = true
	for _, id := range ids {
		// backup-YYYYMMDDTHHMMSSZ-… made at that time.
		created := id[7:11] + "-" + id[11:13] + "-" + id[13:15] + "T" + id[16:18] + ":" + id[18:20] + ":" + id[20:22] + "Z"
		catalog.Backups = append(catalog.Backups, RecoveryPoint{BackupID: id, CreatedAt: created, Apps: []string{"notes"}, Reason: "manual"})
	}
	if err := writeCatalog(mountpoint, catalog); err != nil {
		t.Fatal(err)
	}
}

// A readable list keeps its points as they are, loses the ones retention removed, and gains any point the
// repository holds that it lacks (a store cut off between the snapshot and the list).
func TestStoreAlignsAReadableListWithTheRepository(t *testing.T) {
	tempBackupTree(t)
	state := fakeCommand(t, "restic", fakeCatalogRestic)
	mediaID := readyDrive(t)
	mountpoint := mediaMountpoint(mediaID)
	pruned := "backup-20261101T030000Z-0000dddd"
	writeCatalogForTest(t, mountpoint, oldestPoint, pruned)
	fakeSnapshots(t, state, map[string]string{
		oldestPoint: setRecordJSON(oldestPoint, "2026-11-30T03:00:00Z", []string{"other"}, nil),
		olderPoint:  setRecordJSON(olderPoint, "2026-12-01T03:00:00Z", []string{"notes"}, nil),
		storedPoint: "",
	})
	if err := storeTestSet(t, mediaID, storedPoint); err != nil {
		t.Fatal(err)
	}
	points := readCatalog(mountpoint).Backups
	if len(points) != 3 || points[0].BackupID != storedPoint || points[1].BackupID != olderPoint || points[2].BackupID != oldestPoint {
		t.Fatalf("the list holds %#v", points)
	}
	if points[2].RebuiltAt != "" || strings.Join(points[2].Apps, ",") != "notes" {
		t.Fatalf("a listed point was rebuilt: %#v", points[2])
	}
	if points[1].RebuiltAt == "" || points[1].SharedFolders != nil {
		t.Fatalf("the missing point: %#v, want it rebuilt, its shared folders unknown (an older set)", points[1])
	}
	if raw, _ := os.ReadFile(filepath.Join(state, "dumps")); strings.Count(string(raw), "\n") != 1 {
		t.Fatalf("dumped %q, want only the missing point's record", raw)
	}
}

// The catalog endpoint tells an empty drive from one whose list is lost, damaged or short of the repository's points.
func TestRecoveryPointsSaysWhenTheListIsUnreadable(t *testing.T) {
	tempBackupTree(t)
	mediaID := attachedDrive(t)
	mountpoint := mediaMountpoint(mediaID)
	check := func(want bool, what string) {
		t.Helper()
		if _, readable, err := RecoveryPoints(mediaID); err != nil || readable != want {
			t.Fatalf("%s: readable = %v, %v; want %v", what, readable, err, want)
		}
	}
	check(true, "a new drive")
	writeTestFile(t, catalogPath(mountpoint), "")
	check(true, "a damaged list and no repository: nothing to read back")
	writeTestFile(t, filepath.Join(repositoryPath(mountpoint), "config"), "restic")
	check(true, "a damaged list and a repository with no snapshots (a first backup that failed)")
	os.Remove(catalogPath(mountpoint))
	check(true, "a repository with no snapshots and no list")
	putSnapshotFiles(t, mountpoint, 2)
	check(false, "a repository and no list")
	writeTestFile(t, catalogPath(mountpoint), "")
	check(false, "an empty list")
	writeTestFile(t, catalogPath(mountpoint), `{"schema":"youeye.recovery.catalog.v2","backups":[]}`)
	check(false, "a list that is not ours")
	writeCatalogForTest(t, mountpoint, olderPoint)
	check(false, "an older list of one point, the repository holding two")
	writeCatalogForTest(t, mountpoint, olderPoint, oldestPoint)
	check(true, "an older list of every point")
	catalog := readCatalog(mountpoint)
	catalog.RepositorySnapshots = []string{snapshotID(1), snapshotID(2)}
	catalog.Backups = catalog.Backups[:1]
	if err := writeCatalog(mountpoint, catalog); err != nil {
		t.Fatal(err)
	}
	check(true, "a list aligned with the repository's two snapshots (one of them not a recovery point)")
	putSnapshotFiles(t, mountpoint, 3)
	check(false, "a snapshot the list was never aligned with")
	// Retention removed one snapshot and a store stopped after it: the count is the same, the new one is not listed.
	if err := os.Remove(filepath.Join(repositoryPath(mountpoint), "snapshots", snapshotID(1))); err != nil {
		t.Fatal(err)
	}
	check(false, "one snapshot forgotten and one new, the list aligned with neither")
	done := markStoreRunning(mountpoint)
	check(true, "while a store runs on the drive (it lists its own snapshot when it ends)")
	done()
	check(false, "once the store has ended without listing it")
	// A drive whose snapshot folder can't be read: a lost list is never shown as an empty drive.
	if err := os.RemoveAll(filepath.Join(repositoryPath(mountpoint), "snapshots")); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, filepath.Join(repositoryPath(mountpoint), "snapshots"), "not a folder")
	check(true, "a readable list, the snapshots unreadable")
	writeTestFile(t, catalogPath(mountpoint), "")
	check(false, "a damaged list, the snapshots unreadable")
}

// A point read back without its set's record (the drive failed that read) is read again by the next backup, and
// keeps the time it was checked.
func TestStoreReadsAPointRebuiltWithoutItsRecordAgain(t *testing.T) {
	tempBackupTree(t)
	state := fakeCommand(t, "restic", fakeCatalogRestic)
	mediaID := readyDrive(t)
	mountpoint := mediaMountpoint(mediaID)
	catalog := emptyCatalog()
	catalog.HomeFoldersListed = true
	catalog.Backups = []RecoveryPoint{{BackupID: olderPoint, CreatedAt: "2026-12-02T02:00:05.123456789Z", Apps: []string{},
		Reason: "manual", RebuiltAt: "2026-12-18T08:00:00Z", VerifiedAt: "2026-12-18T09:00:00Z", RecordUnread: true},
		// Read back from a record without a source (an older set): read once, not again.
		{BackupID: oldestPoint, CreatedAt: "2026-11-30T03:00:00Z", Apps: []string{"notes"}, Reason: "manual",
			RebuiltAt: "2026-12-18T08:00:00Z", VerifiedAt: "2026-12-18T09:00:00Z"}}
	if err := writeCatalog(mountpoint, catalog); err != nil {
		t.Fatal(err)
	}
	fakeSnapshots(t, state, map[string]string{
		oldestPoint: setRecordJSON(oldestPoint, "2026-11-30T03:00:00Z", []string{"notes"}, nil),
		olderPoint:  setRecordJSON(olderPoint, "2026-12-01T03:00:00Z", []string{"notes"}, nil),
		storedPoint: "",
	})
	putSnapshotFiles(t, mountpoint, 3)
	if err := storeTestSet(t, mediaID, storedPoint); err != nil {
		t.Fatal(err)
	}
	points := readCatalog(mountpoint).Backups
	if len(points) != 3 || points[1].BackupID != olderPoint || points[2].BackupID != oldestPoint {
		t.Fatalf("the list holds %#v", points)
	}
	again := points[1]
	if again.Source == nil || strings.Join(again.Apps, ",") != "notes" || again.CreatedAt != "2026-12-01T03:00:00Z" ||
		again.VerifiedAt != "2026-12-18T09:00:00Z" || again.RebuiltAt == "" || again.RecordUnread {
		t.Fatalf("the point read again: %#v", again)
	}
	if points[2].Source != nil {
		t.Fatalf("the point without a source was read again: %#v", points[2])
	}
	if raw, _ := os.ReadFile(filepath.Join(state, "dumps")); strings.Count(string(raw), "\n") != 1 {
		t.Fatalf("dumped %q, want only the point whose read failed", raw)
	}
	if ids := readCatalog(mountpoint).RepositorySnapshots; len(ids) != 3 {
		t.Fatalf("the list's snapshot IDs: %v, want 3", ids)
	}
	// Once it has its record, it is not read again.
	if err := os.Remove(filepath.Join(state, "dumps")); err != nil {
		t.Fatal(err)
	}
	if err := storeTestSet(t, mediaID, storedPoint); err != nil {
		t.Fatal(err)
	}
	if raw, err := os.ReadFile(filepath.Join(state, "dumps")); err == nil {
		t.Fatalf("dumped %q, want nothing", raw)
	}
}

// A damaged list on a drive with no repository has no points to read back: the rebuild keeps it aside and the drive
// reads as empty.
func TestRebuildWithoutARepositoryKeepsADamagedListAside(t *testing.T) {
	tempBackupTree(t)
	fakeCommand(t, "restic", fakeCatalogRestic)
	mediaID := attachedDrive(t)
	mountpoint := mediaMountpoint(mediaID)
	writeTestFile(t, catalogPath(mountpoint), "{")
	points, err := RebuildRecoveryCatalog(context.Background(), mediaID, testRecovery)
	if err != nil || points == nil || len(points) != 0 {
		t.Fatalf("rebuild: %#v, %v; want no points", points, err)
	}
	if kept, _ := filepath.Glob(catalogPath(mountpoint) + ".damaged-*"); len(kept) != 1 {
		t.Fatalf("damaged lists kept: %v, want one", kept)
	}
	if listed, readable, err := RecoveryPoints(mediaID); err != nil || !readable || len(listed) != 0 {
		t.Fatalf("after: %v, %v, %v", listed, readable, err)
	}
}

// A rebuild with a key that doesn't open the repository says so and changes nothing.
func TestRebuildRefusesAWrongKey(t *testing.T) {
	tempBackupTree(t)
	state := fakeCommand(t, "restic", fakeCatalogRestic)
	mediaID := readyDrive(t)
	mountpoint := mediaMountpoint(mediaID)
	writeTestFile(t, catalogPath(mountpoint), "")
	writeTestFile(t, filepath.Join(state, "wrong-key"), "")
	if _, err := RebuildRecoveryCatalog(context.Background(), mediaID, "not the recovery key"); !errors.Is(err, ErrWrongRecoveryKey) {
		t.Fatalf("rebuild: %v, want ErrWrongRecoveryKey", err)
	}
	if raw, err := os.ReadFile(catalogPath(mountpoint)); err != nil || len(raw) != 0 {
		t.Fatalf("the damaged list changed: %q, %v", raw, err)
	}
	if kept, _ := filepath.Glob(catalogPath(mountpoint) + ".damaged-*"); len(kept) != 0 {
		t.Fatalf("damaged lists kept: %v, want none yet", kept)
	}
}

// A list an older Spine wrote (a box fallen back to its previous slot) has lost its points' Homes and the mark this
// Spine writes: the next store reads each point's Homes back from its set's record, once.
func TestStoreReadsHomesBackIntoAnOlderList(t *testing.T) {
	tempBackupTree(t)
	state := fakeCommand(t, "restic", fakeCatalogRestic)
	mediaID := readyDrive(t)
	mountpoint := mediaMountpoint(mediaID)
	catalog := emptyCatalog()
	catalog.Backups = []RecoveryPoint{
		{BackupID: olderPoint, CreatedAt: "2026-12-01T03:00:00Z", Apps: []string{"notes"}, Reason: "manual", VerifiedAt: "2026-12-01T04:00:00Z"},
		{BackupID: oldestPoint, CreatedAt: "2026-11-30T03:00:00Z", Apps: []string{"notes"}, Reason: "manual"},
	}
	if err := writeCatalog(mountpoint, catalog); err != nil {
		t.Fatal(err)
	}
	var withHomes map[string]any
	_ = json.Unmarshal([]byte(setRecordJSON(olderPoint, "2026-12-01T03:00:00Z", []string{"notes"}, []string{})), &withHomes)
	withHomes["homeFolders"] = []string{"ada", "bob"}
	raw, _ := json.Marshal(withHomes)
	fakeSnapshots(t, state, map[string]string{
		oldestPoint: setRecordJSON(oldestPoint, "2026-11-30T03:00:00Z", []string{"notes"}, nil),
		olderPoint:  string(raw),
		storedPoint: "",
	})
	if err := storeTestSet(t, mediaID, storedPoint); err != nil {
		t.Fatal(err)
	}
	after := readCatalog(mountpoint)
	if !after.HomeFoldersListed || len(after.Backups) != 3 {
		t.Fatalf("the list: %#v", after)
	}
	older := after.Backups[1]
	if older.BackupID != olderPoint || strings.Join(older.HomeFolders, ",") != "ada,bob" || older.VerifiedAt != "2026-12-01T04:00:00Z" ||
		older.RebuiltAt != "" {
		t.Fatalf("the older point: %#v, want its Homes back and nothing else changed", older)
	}
	if len(after.Backups[2].HomeFolders) != 0 {
		t.Fatalf("a point whose set holds no Home: %#v", after.Backups[2])
	}
	// Marked now: the next store reads no point again.
	if err := os.Remove(filepath.Join(state, "dumps")); err != nil {
		t.Fatal(err)
	}
	if err := storeTestSet(t, mediaID, "backup-20261203T030000Z-0000eeee"); err != nil {
		t.Fatal(err)
	}
	if raw, _ := os.ReadFile(filepath.Join(state, "dumps")); strings.Count(string(raw), "\n") > 1 {
		t.Fatalf("dumped %q after the list was marked", raw)
	}
}

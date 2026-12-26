package backup

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"
)

// The drive's list read back from a real restic repository: two sets stored, the list emptied as a power cut left it,
// and the rebuilt list holds both with the fields the store wrote. Runs where restic is installed (a box has it);
// skipped elsewhere.
func TestRebuildFromARealRepositoryAfterTheListWasEmptied(t *testing.T) {
	if _, err := exec.LookPath("restic"); err != nil {
		t.Skip("restic is not installed")
	}
	tempBackupTree(t)
	t.Setenv("RESTIC_CACHE_DIR", t.TempDir())
	mediaID := attachedDrive(t)
	mountpoint := mediaMountpoint(mediaID)
	store := func(backupID, createdAt string, apps, shared []string) {
		t.Helper()
		set := filepath.Join(backupSetsRoot, backupID)
		writeTestFile(t, filepath.Join(set, "backup-set.json"), setRecordJSON(backupID, createdAt, apps, shared))
		writeTestFile(t, filepath.Join(set, "apps", "notes.tar.enc"), "an encrypted archive")
		_, err := StoreBackupSet(context.Background(), RepositoryStoreRequest{
			MediaID: mediaID, BackupID: backupID, Passphrase: testRecovery, Reason: "manual", CreatedAt: createdAt,
			Apps: apps, SizeBytes: 4096, Source: testSource(), SharedFolders: shared,
		})
		if err != nil {
			t.Fatalf("store %s: %v", backupID, err)
		}
	}
	store(oldestPoint, "2026-11-30T03:00:00.000Z", []string{"notes"}, []string{})
	store(olderPoint, "2026-12-01T03:00:00.000Z", []string{"notes", "immich"}, []string{"media"})
	originals := readCatalog(mountpoint).Backups
	if len(originals) != 2 {
		t.Fatalf("stored list %#v", originals)
	}

	if err := os.Truncate(catalogPath(mountpoint), 0); err != nil {
		t.Fatal(err)
	}
	if points, readable, err := RecoveryPoints(mediaID); err != nil || readable || len(points) != 0 {
		t.Fatalf("an emptied list reads as %v, readable %v, %v", points, readable, err)
	}
	if _, err := RebuildRecoveryCatalog(context.Background(), mediaID, "not the recovery key"); !errors.Is(err, ErrWrongRecoveryKey) {
		t.Fatalf("a rebuild with another key: %v, want ErrWrongRecoveryKey", err)
	}
	rebuilt, err := RebuildRecoveryCatalog(context.Background(), mediaID, testRecovery)
	if err != nil {
		t.Fatal(err)
	}
	if len(rebuilt) != len(originals) {
		t.Fatalf("rebuilt %#v, want %d points", rebuilt, len(originals))
	}
	for index, original := range originals {
		point := rebuilt[index]
		if point.RebuiltAt == "" {
			t.Fatalf("rebuilt point %s is not marked rebuilt", point.BackupID)
		}
		// Only the check time differs: the rebuild does not check the repository.
		point.RebuiltAt, point.VerifiedAt, original.VerifiedAt = "", "", ""
		if !reflect.DeepEqual(point, original) {
			t.Fatalf("rebuilt %#v,\nstored  %#v", point, original)
		}
	}
	if points, readable, err := RecoveryPoints(mediaID); err != nil || !readable || len(points) != 2 {
		t.Fatalf("after the rebuild the list reads as %v, readable %v, %v", points, readable, err)
	}
	if kept, _ := filepath.Glob(catalogPath(mountpoint) + ".damaged-*"); len(kept) != 1 {
		t.Fatalf("damaged lists kept: %v, want one", kept)
	}

	// Emptied again, the next backup lists all three.
	if err := os.Truncate(catalogPath(mountpoint), 0); err != nil {
		t.Fatal(err)
	}
	store(storedPoint, "2026-12-19T03:00:00.000Z", []string{"notes"}, []string{})
	if ids := catalogBackupIDs(mountpoint); len(ids) != 3 || ids[0] != storedPoint || ids[1] != olderPoint || ids[2] != oldestPoint {
		t.Fatalf("after a backup the list holds %v, want all three", ids)
	}
	if _, readable, err := RecoveryPoints(mediaID); err != nil || !readable {
		t.Fatalf("after the backup the list reads as readable %v, %v", readable, err)
	}

	// A list an older Spine shortened to its newest point (no snapshot count) reads as one to read back, and the
	// read-back lists all three again.
	shortened := readCatalog(mountpoint)
	shortened.Backups, shortened.RepositorySnapshots = shortened.Backups[:1], nil
	if err := writeCatalog(mountpoint, shortened); err != nil {
		t.Fatal(err)
	}
	if points, readable, err := RecoveryPoints(mediaID); err != nil || readable || len(points) != 1 {
		t.Fatalf("a shortened list reads as %v, readable %v, %v", points, readable, err)
	}
	if rebuilt, err := RebuildRecoveryCatalog(context.Background(), mediaID, testRecovery); err != nil || len(rebuilt) != 3 || rebuilt[0].RebuiltAt != "" {
		t.Fatalf("read back %#v, %v; want three, the listed one as it was", rebuilt, err)
	}
	if _, readable, err := RecoveryPoints(mediaID); err != nil || !readable {
		t.Fatalf("after the read-back the list reads as readable %v, %v", readable, err)
	}
}

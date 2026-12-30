package backup

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// These tests run where restic is installed (a box has it) and are skipped elsewhere.

func realRestic(t *testing.T) {
	t.Helper()
	if _, err := exec.LookPath("restic"); err != nil {
		t.Skip("restic is not installed")
	}
	t.Setenv("RESTIC_CACHE_DIR", t.TempDir())
}

type pastSet struct {
	id, reason string
	at         time.Time
	apps       []string
	// extra is random data the set holds beside its record, in MB.
	extra int
}

func pastID(at time.Time, n int) string {
	return fmt.Sprintf("backup-%s-%08x", at.UTC().Format("20060102T150405Z"), n)
}

// putPastSets fills the drive's repository with sets made in the past, as a store writes them, and its list with
// their points, as the stores of those days left it.
func putPastSets(t *testing.T, mountpoint string, sets []pastSet) {
	t.Helper()
	repository := repositoryPath(mountpoint)
	if err := ensureRepository(context.Background(), repository, testRecovery); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	catalog := emptyCatalog()
	catalog.HomeFoldersListed = true
	var group sync.WaitGroup
	slots := make(chan struct{}, 4)
	for _, set := range sets {
		createdAt := set.at.UTC().Format(time.RFC3339)
		writeTestFile(t, filepath.Join(root, set.id, "backup-set.json"), setRecordJSON(set.id, createdAt, set.apps, []string{}))
		writeTestFile(t, filepath.Join(root, set.id, "apps.tar.enc"), strings.Repeat(set.id, 500))
		putRandom(t, filepath.Join(root, set.id, "extra"), set.extra)
		source := testSource()
		catalog.Backups = append(catalog.Backups, RecoveryPoint{BackupID: set.id, CreatedAt: createdAt, Apps: set.apps,
			Reason: set.reason, Source: &source, SharedFolders: []string{}})
		group.Add(1)
		go func() {
			defer group.Done()
			slots <- struct{}{}
			defer func() { <-slots }()
			cmd := resticCommand(context.Background(), repository, testRecovery, "backup", "--host", "youeye", "--tag", "youeye-v1",
				"--tag", "backup-id:"+set.id, "--tag", "reason:"+set.reason, "--time", set.at.Local().Format("2006-01-02 15:04:05"), set.id)
			cmd.Dir = root
			if output, err := cmd.CombinedOutput(); err != nil {
				t.Errorf("past set %s: %v: %s", set.id, err, output)
			}
		}()
	}
	group.Wait()
	if t.Failed() {
		t.FailNow()
	}
	catalog.RepositorySnapshots, _ = snapshotFiles(repository)
	if err := writeCatalog(mountpoint, catalog); err != nil {
		t.Fatal(err)
	}
}

func putRandom(t *testing.T, path string, megabytes int) {
	t.Helper()
	if output, err := exec.Command("dd", "if=/dev/urandom", "of="+path, "bs=1M", fmt.Sprintf("count=%d", megabytes)).CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, output)
	}
}

func storeRequest(mediaID, backupID, reason string, apps ...string) RepositoryStoreRequest {
	return RepositoryStoreRequest{MediaID: mediaID, BackupID: backupID, Passphrase: testRecovery, Reason: reason,
		CreatedAt: "2026-12-26T03:00:00.000Z", Apps: apps, SizeBytes: 100, Source: testSource(), SharedFolders: []string{}}
}

func snapshotIDs(t *testing.T, mountpoint string) []string {
	t.Helper()
	snapshots, err := repositorySnapshots(context.Background(), repositoryPath(mountpoint), testRecovery)
	if err != nil {
		t.Fatal(err)
	}
	ids := []string{}
	for _, snapshot := range snapshots {
		ids = append(ids, snapshot.BackupID)
	}
	sort.Strings(ids)
	return ids
}

// Sixty nights on a drive: an app that is only in the Monday sets, a night whose second set holds only the app the
// first left out, and a backup made by hand. The next automatic backup leaves the points the rule names, itself and
// the one made by hand; the drive's list says the same.
func TestOldAutomaticBackupsLeaveARealRepository(t *testing.T) {
	realRestic(t)
	tempBackupTree(t)
	mediaID := attachedDrive(t)
	mountpoint := mediaMountpoint(mediaID)
	last := time.Date(2026, 12, 25, 3, 0, 0, 0, time.UTC)
	sets := []pastSet{}
	for n := 59; n >= 0; n-- {
		at := last.AddDate(0, 0, -n)
		apps := []string{"notes", "photos"}
		if at.Weekday() == time.Monday {
			apps = append(apps, "weekly")
		}
		if n == 1 {
			apps = []string{"notes"}
		}
		sets = append(sets, pastSet{pastID(at, n), "scheduled", at, apps, 0})
	}
	retry := last.AddDate(0, 0, -1).Add(70 * time.Minute)
	sets = append(sets, pastSet{pastID(retry, 100), "scheduled", retry, []string{"photos"}, 0})
	byHand := time.Date(2026, 11, 10, 12, 0, 0, 0, time.UTC)
	manual := pastSet{pastID(byHand, 200), "manual", byHand, []string{"notes"}, 0}
	sets = append(sets, manual)
	putPastSets(t, mountpoint, sets)

	const tonight = "backup-20261226T030000Z-0000dddd"
	writeTestFile(t, filepath.Join(backupSetsRoot, tonight, "backup-set.json"), "{}")
	result, err := StoreBackupSet(context.Background(), storeRequest(mediaID, tonight, "scheduled", "notes", "photos"))
	if err != nil || result.RetentionError != "" {
		t.Fatalf("store: %#v, %v", result, err)
	}

	want := []string{manual.id, tonight}
	points := []datedPoint{}
	for _, set := range sets {
		if set.reason == "scheduled" {
			points = append(points, testPoint(set.id, set.at, set.apps...))
		}
	}
	for id := range keptPoints(points, time.UTC) {
		want = append(want, id)
	}
	sort.Strings(want)
	kept := snapshotIDs(t, mountpoint)
	if !reflect.DeepEqual(kept, want) {
		t.Fatalf("the drive keeps %d points %v,\nwant %d %v", len(kept), kept, len(want), want)
	}
	if len(kept) > 17 || !strings.Contains(strings.Join(kept, " "), pastID(retry, 100)) || !strings.Contains(strings.Join(kept, " "), pastID(last.AddDate(0, 0, -1), 1)) {
		t.Fatalf("both sets of the night with a retry must stay, and few others: %v", kept)
	}
	listed, whole, err := RecoveryPoints(mediaID)
	if err != nil || !whole {
		t.Fatalf("the list reads as whole %v, %v", whole, err)
	}
	ids := []string{}
	for _, point := range listed {
		ids = append(ids, point.BackupID)
	}
	sort.Strings(ids)
	if !reflect.DeepEqual(ids, want) {
		t.Fatalf("the list holds %v, want %v", ids, want)
	}
	if output, err := resticCommand(context.Background(), repositoryPath(mountpoint), testRecovery, "check").CombinedOutput(); err != nil {
		t.Fatalf("the repository is damaged: %v: %s", err, output)
	}
}

// restic 0.18 can wait for itself for ever when the drive fills up near the end of a set, a few tries in ten: sets that
// are a little too large are refused within seconds and leave nothing behind, and one that just fits is stored.
func TestADriveALittleTooSmallNeverHangs(t *testing.T) {
	realRestic(t)
	if os.Geteuid() != 0 {
		t.Skip("needs root to mount a small filesystem")
	}
	tempBackupTree(t)
	mediaID := attachedDrive(t)
	mountpoint := mediaMountpoint(mediaID)
	if err := syscall.Mount("tmpfs", mountpoint, "tmpfs", 0, "size=300m"); err != nil {
		t.Skipf("mount a small filesystem: %v", err)
	}
	t.Cleanup(func() { _ = syscall.Unmount(mountpoint, syscall.MNT_DETACH) })
	const id = "backup-20261226T010000Z-0000000a"
	putPastSets(t, mountpoint, []pastSet{{pastID(time.Date(2026, 12, 1, 3, 0, 0, 0, time.UTC), 1), "manual", time.Date(2026, 12, 1, 3, 0, 0, 0, time.UTC), []string{"notes"}, 0}})
	writeTestFile(t, filepath.Join(backupSetsRoot, id, "backup-set.json"), setRecordJSON(id, "2026-12-26T03:00:00Z", []string{"notes"}, nil))
	putRandom(t, filepath.Join(backupSetsRoot, id, "archive"), 72)
	resize := func(free int64) {
		t.Helper()
		var stat syscall.Statfs_t
		if err := syscall.Statfs(mountpoint, &stat); err != nil {
			t.Fatal(err)
		}
		used := int64(stat.Blocks-stat.Bfree) * stat.Bsize
		if err := syscall.Mount("tmpfs", mountpoint, "tmpfs", syscall.MS_REMOUNT, fmt.Sprintf("size=%d", used+free)); err != nil {
			t.Fatal(err)
		}
	}
	store := func() error {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_, err := StoreBackupSet(ctx, storeRequest(mediaID, id, "manual", "notes"))
		return err
	}
	for _, short := range []int64{10, 20, 30, 45, 1, 0, -30} {
		for range 3 {
			resize((72 - short) << 20)
			before, _ := driveRoom(mountpoint)
			if err := store(); !errors.Is(err, driveFullManual) {
				t.Fatalf("%d MB too large: %v", short, err)
			}
			if after, _ := driveRoom(mountpoint); after < before-1<<20 || len(snapshotIDs(t, mountpoint)) != 1 {
				t.Fatalf("%d MB too large: %d of %d bytes are free", short, after, before)
			}
		}
	}
	resize((72 + 1 + 64 + 1) << 20)
	if err := store(); err != nil {
		t.Fatalf("a set that just fits: %v", err)
	}
}

// A drive that is full: a backup made by hand says so and leaves no part of itself behind. The next automatic one
// removes the old automatic backups first and fits; one more, with nothing left to remove, says that it is full.
func TestAFullDriveSaysSoAndGetsItsRoomBack(t *testing.T) {
	realRestic(t)
	if os.Geteuid() != 0 {
		t.Skip("needs root to mount a small filesystem")
	}
	tempBackupTree(t)
	mediaID := attachedDrive(t)
	mountpoint := mediaMountpoint(mediaID)
	if err := syscall.Mount("tmpfs", mountpoint, "tmpfs", 0, "size=200m"); err != nil {
		t.Skipf("mount a small filesystem: %v", err)
	}
	t.Cleanup(func() { _ = syscall.Unmount(mountpoint, syscall.MNT_DETACH) })
	free := func() int64 {
		var stat syscall.Statfs_t
		if err := syscall.Statfs(mountpoint, &stat); err != nil {
			t.Fatal(err)
		}
		return int64(stat.Bfree) * stat.Bsize >> 20
	}
	store := func(id, reason string) (StoreResult, error) {
		t.Helper()
		set := filepath.Join(backupSetsRoot, id)
		defer os.RemoveAll(set)
		writeTestFile(t, filepath.Join(set, "backup-set.json"), setRecordJSON(id, "2026-12-26T03:00:00Z", []string{"notes"}, nil))
		putRandom(t, filepath.Join(set, "archive"), 72)
		return StoreBackupSet(context.Background(), storeRequest(mediaID, id, reason, "notes"))
	}
	// Two sets of one night: the later one holds the same, so the first may go.
	night := time.Date(2026, 10, 5, 3, 0, 0, 0, time.UTC)
	first, second := pastSet{pastID(night, 1), "scheduled", night, []string{"notes"}, 72}, pastSet{pastID(night.Add(time.Hour), 2), "scheduled", night.Add(time.Hour), []string{"notes"}, 1}
	putPastSets(t, mountpoint, []pastSet{first, second})

	before := free()
	if _, err := store("backup-20261226T010000Z-0000000a", "manual"); !errors.Is(err, driveFullManual) {
		t.Fatalf("a backup made by hand that does not fit: %v", err)
	}
	if after := free(); after < before-1 || len(snapshotIDs(t, mountpoint)) != 2 {
		t.Fatalf("it left %d MB free of %d, and %v", after, before, snapshotIDs(t, mountpoint))
	}
	const fits = "backup-20261226T030000Z-0000000b"
	if result, err := store(fits, "scheduled"); err != nil || result.RetentionError != "" {
		t.Fatalf("the room of the old backup was not given back first: %#v, %v", result, err)
	}
	before = free()
	if _, err := store("backup-20261226T040000Z-0000000c", "scheduled"); !errors.Is(err, driveFullScheduled) {
		t.Fatalf("an automatic backup that does not fit: %v", err)
	}
	if after := free(); after < before-1 {
		t.Fatalf("it left %d MB free of %d", after, before)
	}
	if ids := snapshotIDs(t, mountpoint); !reflect.DeepEqual(ids, []string{second.id, fits}) {
		t.Fatalf("the drive holds %v", ids)
	}
}

// A point is read while old ones are being removed (restic has the repository to itself): the read waits for it, and
// says what goes on when it takes longer.
func TestAReadWaitsForARemoval(t *testing.T) {
	realRestic(t)
	tempBackupTree(t)
	mediaID := attachedDrive(t)
	mountpoint := mediaMountpoint(mediaID)
	at := time.Date(2026, 12, 1, 3, 0, 0, 0, time.UTC)
	set := pastSet{pastID(at, 1), "scheduled", at, []string{"notes"}, 0}
	putPastSets(t, mountpoint, []pastSet{set})
	repository := repositoryPath(mountpoint)
	hold := func() (release func()) {
		t.Helper()
		// "check" locks the repository for itself alone, as "forget" and "prune" do. Stopped, it keeps its lock.
		cmd := resticCommand(context.Background(), repository, testRecovery, "check", "--read-data")
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		for until := time.Now().Add(20 * time.Second); ; time.Sleep(time.Millisecond) {
			if entries, _ := os.ReadDir(filepath.Join(repository, "locks")); len(entries) > 0 {
				break
			}
			if time.Now().After(until) {
				t.Fatal("restic took no lock")
			}
		}
		_ = cmd.Process.Signal(syscall.SIGSTOP)
		if entries, _ := os.ReadDir(filepath.Join(repository, "locks")); len(entries) == 0 {
			t.Fatal("restic had ended before it was stopped")
		}
		return func() {
			_ = cmd.Process.Signal(syscall.SIGCONT)
			_ = cmd.Wait()
		}
	}

	request := RepositoryImportRequest{MediaID: mediaID, BackupID: set.id, Passphrase: testRecovery}
	release := hold()
	timer := time.AfterFunc(5*time.Second, release)
	defer timer.Stop()
	started := time.Now()
	if _, err := ImportBackupSet(context.Background(), request); err != nil {
		t.Fatalf("a read that waited %s: %v", time.Since(started), err)
	}
	if waited := time.Since(started); waited < 4*time.Second {
		t.Fatalf("the read did not meet the lock (%s)", waited)
	}

	wait := waitForLock
	t.Cleanup(func() { waitForLock = wait })
	waitForLock = "1s"
	release = hold()
	defer release()
	if _, err := ImportBackupSet(context.Background(), request); !errors.Is(err, ErrRepositoryBusy) {
		t.Fatalf("a read that waited in vain: %v", err)
	}
}

// The Control Panel compares the room on a mounted drive with what it was when a set did not fit.
func TestListedMediaSayTheirRoom(t *testing.T) {
	tempBackupTree(t)
	attachedDrive(t)
	setDriveRoom(t, 5<<30)
	media, err := ListMedia()
	if err != nil || len(media) != 1 || media[0].FreeBytes == nil || *media[0].FreeBytes != 5<<30 {
		t.Fatalf("%#v, %v", media, err)
	}
}

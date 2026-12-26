package backup

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"sort"
	"strings"
	"testing"
	"time"
)

func testPoint(id string, at time.Time, apps ...string) datedPoint {
	source := testSource()
	return datedPoint{RecoveryPoint{BackupID: id, Apps: apps, Source: &source}, at}
}

func onlyKept(points []datedPoint, zone *time.Location) []datedPoint {
	kept := keptPoints(points, zone)
	return slices.DeleteFunc(slices.Clone(points), func(point datedPoint) bool { return !kept[point.BackupID] })
}

func withApp(points []datedPoint, app string) int {
	count := 0
	for _, point := range points {
		if slices.Contains(point.Apps, app) {
			count++
		}
	}
	return count
}

// Night after night for 400 days, as a box does it: the old points go, then the night's set is written.
func TestKeptPointsNightAfterNight(t *testing.T) {
	for name, box := range map[string]struct {
		weekly  bool // an app that is only in the Monday sets
		leftOut int  // one night in so many leaves an app out and backs it up alone 70 minutes later
		most    int
	}{
		"every app daily":            {false, 0, 15},
		"an app weekly":              {true, 0, 15},
		"apps left out now and then": {true, 10, 19},
	} {
		random := rand.New(rand.NewSource(1))
		start := time.Date(2025, 11, 1, 3, 0, 0, 0, time.UTC)
		points := []datedPoint{}
		for day := range 400 {
			points = onlyKept(points, time.UTC)
			if again := onlyKept(points, time.UTC); len(again) != len(points) {
				t.Fatalf("%s, day %d: a second look removes %d more", name, day, len(points)-len(again))
			}
			if len(points) > box.most {
				t.Fatalf("%s, day %d: %d points", name, day, len(points))
			}
			if day > 250 {
				if box.weekly && withApp(points, "weekly") < 8 {
					t.Fatalf("%s, day %d: %d points hold the weekly app", name, day, withApp(points, "weekly"))
				}
				if withApp(points, "notes") < 12 || withApp(points, "photos") < 12 {
					t.Fatalf("%s, day %d: %d and %d points hold the daily apps", name, day, withApp(points, "notes"), withApp(points, "photos"))
				}
			}
			at := start.AddDate(0, 0, day)
			apps := []string{"notes"}
			if box.weekly && at.Weekday() == time.Monday {
				apps = append(apps, "weekly")
			}
			if box.leftOut > 0 && random.Intn(box.leftOut) == 0 {
				retry := at.Add(70 * time.Minute)
				points = append(points, testPoint(pastID(retry, day), retry, "photos"))
			} else {
				apps = append(apps, "photos")
			}
			points = append(points, testPoint(pastID(at, day), at, apps...))
		}
	}
}

func TestKeptPointsRules(t *testing.T) {
	at := func(value string) time.Time {
		parsed, err := time.Parse(time.RFC3339, value)
		if err != nil {
			t.Fatal(err)
		}
		return parsed
	}
	keeps := func(name string, points []datedPoint, zone *time.Location, want ...string) {
		t.Helper()
		got := []string{}
		for id := range keptPoints(points, zone) {
			got = append(got, id)
		}
		sort.Strings(got)
		if !slices.Equal(got, want) {
			t.Errorf("%s: kept %v, want %v", name, got, want)
		}
	}
	keeps("a night with a retry", []datedPoint{
		testPoint("a", at("2026-12-24T03:00:00Z"), "notes", "mail"), testPoint("b", at("2026-12-24T04:10:00Z"), "photos"),
	}, time.UTC, "a", "b")
	keeps("a whole set later that night", []datedPoint{
		testPoint("a", at("2026-12-24T03:00:00Z"), "notes"), testPoint("b", at("2026-12-24T04:10:00Z"), "notes", "photos"),
	}, time.UTC, "b")
	keeps("the newest of equals", []datedPoint{
		testPoint("b", at("2026-12-24T04:00:00Z"), "notes"), testPoint("a", at("2026-12-24T03:00:00Z"), "notes"),
	}, time.UTC, "b")
	keeps("the same moment", []datedPoint{
		testPoint("b", at("2026-12-24T04:00:00Z"), "notes"), testPoint("a", at("2026-12-24T04:00:00Z"), "notes"),
	}, time.UTC, "b")

	// 23:30 and 00:30 UTC are two days there and one day in Melbourne.
	melbourne, err := time.LoadLocation("Australia/Melbourne")
	if err != nil {
		t.Fatal(err)
	}
	night := []datedPoint{testPoint("a", at("2026-12-22T23:30:00Z"), "notes"), testPoint("b", at("2026-12-23T00:30:00Z"), "notes")}
	keeps("two days in UTC", night, time.UTC, "a", "b")
	keeps("one day in the box's zone", night, melbourne, "b")

	// A shared folder and a Home count like an app.
	folder := testPoint("a", at("2026-12-24T03:00:00Z"), "notes", "mail")
	folder.SharedFolders = []string{"media"}
	home := testPoint("b", at("2026-12-24T04:00:00Z"), "notes")
	home.HomeFolders = []string{testPerson}
	keeps("a shared folder and a Home", []datedPoint{folder, home, testPoint("c", at("2026-12-24T05:00:00Z"), "notes")}, time.UTC, "a", "b")

	// What a point holds is not known: it stays, and does not stand for its day.
	unread := testPoint("x", at("2024-01-01T03:00:00Z"), "notes")
	unread.RecordUnread = true
	unknown := testPoint("y", at("2026-12-24T05:00:00Z"), "notes", "mail")
	unknown.Source = nil
	keeps("unknown points", []datedPoint{unread, unknown, testPoint("a", at("2026-12-24T03:00:00Z"), "notes")}, time.UTC, "a", "x", "y")
	keeps("an empty drive", nil, time.UTC)

	// The turn of the year: 30 December 2024 and 3 January 2025 are one ISO week.
	days := []datedPoint{}
	for day := range 7 {
		days = append(days, testPoint(fmt.Sprint("d", day), at("2025-06-01T03:00:00Z").AddDate(0, 0, day), "notes"))
	}
	for week := range 3 {
		days = append(days, testPoint(fmt.Sprint("w", week), at("2025-05-01T03:00:00Z").AddDate(0, 0, -7*week), "notes"))
	}
	keeps("months further back than the weeks", append(days, testPoint("n", at("2024-12-30T03:00:00Z"), "notes"), testPoint("o", at("2025-01-03T03:00:00Z"), "notes")),
		time.UTC, "d0", "d1", "d2", "d3", "d4", "d5", "d6", "n", "o", "w0", "w1")
}

// fakeDrive is a repository of files: "snapshots" lists $FAKE_STATE/snapshots/<id>, and "forget" removes the ones it
// is given there and in the repository. fail-<command> makes a command fail with that text; fail-forget-after-one
// lets it remove the first.
const fakeDrive = `echo "$*" | cut -d' ' -f3- >> "$FAKE_STATE/log"
case "$3" in
forget)
	for id in "$@"; do
		[ -e "$FAKE_STATE/snapshots/$id" ] || continue
		[ -e "$FAKE_STATE/fail-forget" ] && break
		rm "$FAKE_STATE/snapshots/$id" "$2/snapshots/$id"
		[ -e "$FAKE_STATE/fail-forget-after-one" ] && { echo "input/output error" >&2; exit 1; }
	done ;;
snapshots) echo "[$(cat "$FAKE_STATE"/snapshots/* 2>/dev/null | paste -sd,)]" ;;
dump) cat "$FAKE_STATE/dump-$4" || exit 1 ;;
prune) [ -e "$FAKE_STATE/list" ] && cp "$(cat "$FAKE_STATE/list")" "$FAKE_STATE/list-at-prune" ;;
esac
[ -e "$FAKE_STATE/fail-$3" ] && { cat "$FAKE_STATE/fail-$3" >&2; exit 1; }
exit 0
`

// oldNights fills a fake drive with n automatic sets of one long past day (only the last may stay), each with its
// snapshot, record and point, and returns the drive and the sets' IDs.
func oldNights(t *testing.T, n int) (mediaID, state string, ids []string) {
	t.Helper()
	tempBackupTree(t)
	state = fakeCommand(t, "restic", fakeDrive)
	mediaID = readyDrive(t)
	mountpoint := mediaMountpoint(mediaID)
	catalog := emptyCatalog()
	catalog.HomeFoldersListed = true
	for i := 1; i <= n; i++ {
		at := time.Date(2026, 6, 1, i, 0, 0, 0, time.UTC)
		id := pastID(at, i)
		putFakeSnapshot(t, state, mountpoint, i, id, "scheduled", at)
		writeTestFile(t, filepath.Join(state, "dump-"+snapshotID(i)), setRecordJSON(id, at.Format(time.RFC3339), []string{"notes"}, nil))
		source := testSource()
		catalog.Backups = append(catalog.Backups, RecoveryPoint{BackupID: id, CreatedAt: at.Format(time.RFC3339), Apps: []string{"notes"}, Reason: "scheduled", Source: &source})
		ids = append(ids, id)
	}
	catalog.RepositorySnapshots, _ = snapshotFiles(repositoryPath(mountpoint))
	if err := writeCatalog(mountpoint, catalog); err != nil {
		t.Fatal(err)
	}
	return mediaID, state, ids
}

func putFakeSnapshot(t *testing.T, state, mountpoint string, n int, backupID, reason string, at time.Time) {
	t.Helper()
	raw, _ := json.Marshal(map[string]any{"id": snapshotID(n), "time": at, "tags": []string{"youeye-v1", "backup-id:" + backupID, "reason:" + reason}})
	writeTestFile(t, filepath.Join(state, "snapshots", snapshotID(n)), string(raw)+"\n")
	writeTestFile(t, filepath.Join(repositoryPath(mountpoint), "snapshots", snapshotID(n)), "encrypted")
}

func storeTonight(t *testing.T, mediaID, reason string) (StoreResult, error) {
	t.Helper()
	writeTestFile(t, filepath.Join(backupSetsRoot, storedPoint, "backup-set.json"), "{}")
	return StoreBackupSet(context.Background(), storeRequest(mediaID, storedPoint, reason, "notes"))
}

func resticSteps(t *testing.T, state string) string {
	t.Helper()
	steps := []string{}
	for _, line := range loggedLines(t, state) {
		steps = append(steps, strings.Fields(line)[0])
	}
	return strings.Join(steps, " ")
}

func listedIDs(mountpoint string) []string {
	ids := catalogBackupIDs(mountpoint)
	sort.Strings(ids)
	return ids
}

func TestOldPointsGoBeforeTheSetIsWritten(t *testing.T) {
	mediaID, state, ids := oldNights(t, 3)
	mountpoint := mediaMountpoint(mediaID)
	// The first was stored twice, and one of the same day was made by hand.
	putFakeSnapshot(t, state, mountpoint, 7, ids[0], "scheduled", time.Date(2026, 6, 1, 0, 30, 0, 0, time.UTC))
	putFakeSnapshot(t, state, mountpoint, 8, olderPoint, "manual", time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC))
	writeTestFile(t, filepath.Join(state, "dump-"+snapshotID(8)), setRecordJSON(olderPoint, "2026-06-01T00:00:00Z", []string{"notes"}, nil))
	result, err := storeTonight(t, mediaID, "scheduled")
	if err != nil || result.RetentionError != "" {
		t.Fatalf("%#v, %v", result, err)
	}
	if got := resticSteps(t, state); got != "unlock snapshots dump check forget prune backup check snapshots" {
		t.Fatalf("restic ran %q", got)
	}
	forget := loggedLines(t, state)[4]
	if want := "forget " + snapshotID(1) + " " + snapshotID(7) + " " + snapshotID(2); forget != want {
		t.Fatalf("ran %q, want %q", forget, want)
	}
	want := []string{olderPoint, storedPoint, ids[2]}
	sort.Strings(want)
	if got := listedIDs(mountpoint); !reflect.DeepEqual(got, want) {
		t.Fatalf("the list holds %v, want %v", got, want)
	}
	if _, whole, err := RecoveryPoints(mediaID); err != nil || !whole {
		t.Fatalf("the list does not read as whole: %v", err)
	}
}

func TestABackupMadeByHandRemovesNothing(t *testing.T) {
	mediaID, state, ids := oldNights(t, 3)
	if _, err := storeTonight(t, mediaID, "pre-restore"); err != nil {
		t.Fatal(err)
	}
	if got := resticSteps(t, state); got != "unlock backup check snapshots" {
		t.Fatalf("restic ran %q", got)
	}
	if got := listedIDs(mediaMountpoint(mediaID)); len(got) != len(ids)+1 {
		t.Fatalf("the list holds %v", got)
	}
}

// A removal that fails does not stop the backup, and the list says what is left on the drive.
func TestARemovalThatFailsStillStoresTheSet(t *testing.T) {
	for _, failing := range []struct {
		command, steps string
		left           int
	}{
		{"forget", "unlock snapshots check forget backup check snapshots", 4},
		{"prune", "unlock snapshots check forget prune backup check snapshots", 1},
		{"forget-after-one", "unlock snapshots check forget backup check snapshots", 3},
	} {
		mediaID, state, _ := oldNights(t, 4)
		mountpoint := mediaMountpoint(mediaID)
		writeTestFile(t, filepath.Join(state, "fail-"+failing.command), "input/output error")
		result, err := storeTonight(t, mediaID, "scheduled")
		if err != nil || !strings.HasPrefix(result.RetentionError, "Older automatic backups could not be removed from the drive: ") ||
			!strings.Contains(result.RetentionError, "input/output error") {
			t.Fatalf("%s: %#v, %v", failing.command, result, err)
		}
		if got := resticSteps(t, state); got != failing.steps {
			t.Fatalf("%s: restic ran %q", failing.command, got)
		}
		if got := listedIDs(mountpoint); len(got) != failing.left+1 || !slices.Contains(got, storedPoint) {
			t.Fatalf("%s: the list holds %v", failing.command, got)
		}
		// The next automatic backup finishes it, though it may find nothing old; one more has nothing left to do.
		if err := os.Remove(filepath.Join(state, "fail-"+failing.command)); err != nil {
			t.Fatal(err)
		}
		for _, prunes := range []int{1, 0} {
			writeTestFile(t, filepath.Join(state, "log"), "")
			if result, err := storeTonight(t, mediaID, "scheduled"); err != nil || result.RetentionError != "" {
				t.Fatalf("%s: %#v, %v", failing.command, result, err)
			}
			if got := strings.Count(resticSteps(t, state), "prune"); got != prunes {
				t.Fatalf("%s: restic ran %q", failing.command, resticSteps(t, state))
			}
		}
	}
}

// The room of many old backups takes long to give back. A box that stops then leaves a list that is right.
func TestTheListIsRightWhileRoomIsGivenBack(t *testing.T) {
	mediaID, state, ids := oldNights(t, 3)
	mountpoint := mediaMountpoint(mediaID)
	writeTestFile(t, filepath.Join(state, "list"), catalogPath(mountpoint))
	if _, err := storeTonight(t, mediaID, "scheduled"); err != nil {
		t.Fatal(err)
	}
	var then recoveryCatalog
	raw, err := os.ReadFile(filepath.Join(state, "list-at-prune"))
	if err != nil || json.Unmarshal(raw, &then) != nil || len(then.Backups) != 1 || then.Backups[0].BackupID != ids[2] {
		t.Fatalf("when prune began the list said %s, %v", raw, err)
	}
}

// When the backup then fails too, the list already lacks the points that are gone.
func TestTheListFollowsTheRemovalWhenTheBackupFails(t *testing.T) {
	mediaID, state, ids := oldNights(t, 3)
	mountpoint := mediaMountpoint(mediaID)
	writeTestFile(t, filepath.Join(state, "fail-backup"), "input/output error")
	if _, err := storeTonight(t, mediaID, "scheduled"); err == nil {
		t.Fatal("the store ended well")
	}
	if got := listedIDs(mountpoint); !reflect.DeepEqual(got, ids[2:]) {
		t.Fatalf("the list holds %v, want %v", got, ids[2:])
	}
	if _, whole, err := RecoveryPoints(mediaID); err != nil || !whole {
		t.Fatalf("the list does not read as whole: %v", err)
	}
}

// Nothing leaves a repository that does not pass its check; one that can't be listed neither.
func TestNothingIsRemovedFromADamagedRepository(t *testing.T) {
	for _, command := range []string{"check", "snapshots"} {
		mediaID, state, ids := oldNights(t, 3)
		writeTestFile(t, filepath.Join(state, "fail-"+command), "pack 1234 is damaged")
		result, err := storeTonight(t, mediaID, "scheduled")
		if command == "check" && err == nil || !strings.Contains(result.RetentionError, "is damaged") {
			t.Fatalf("%s: %#v, %v", command, result, err)
		}
		if strings.Contains(resticSteps(t, state), "forget") {
			t.Fatalf("%s: restic ran %q", command, resticSteps(t, state))
		}
		for n := range ids {
			if !stateHas(state, "snapshots/"+snapshotID(n+1)) {
				t.Fatalf("%s: snapshot %d is gone", command, n+1)
			}
		}
	}
}

// A list that was lost is read back from the drive before anything is chosen, and kept aside when it is damaged.
func TestOldPointsAreChosenFromALostList(t *testing.T) {
	mediaID, _, ids := oldNights(t, 3)
	mountpoint := mediaMountpoint(mediaID)
	if err := os.Truncate(catalogPath(mountpoint), 0); err != nil {
		t.Fatal(err)
	}
	if result, err := storeTonight(t, mediaID, "scheduled"); err != nil || result.RetentionError != "" {
		t.Fatalf("%#v, %v", result, err)
	}
	if got := listedIDs(mountpoint); !reflect.DeepEqual(got, []string{ids[2], storedPoint}) {
		t.Fatalf("the list holds %v", got)
	}
	if aside, _ := filepath.Glob(catalogPath(mountpoint) + ".damaged-*"); len(aside) != 1 {
		t.Fatalf("kept aside: %v", aside)
	}
}

func TestABackupWithoutRoomIsCleanedUp(t *testing.T) {
	const noRoom = "Fatal: unable to save snapshot: write /drive/tmp: no space left on device"
	// Enough for these small sets, though restic then finds none.
	setDriveRoom(t, 100<<20)
	for _, attempt := range []struct {
		reason, alsoFails, says, steps string
	}{
		{"manual", "", string(driveFullManual), "unlock backup prune"},
		{"scheduled", "", string(driveFullScheduled), "unlock snapshots check forget prune backup prune"},
		{"scheduled", "prune", string(driveFullManual) + " Older automatic backups could not be removed from the drive: exit status 1: I/O error", "unlock snapshots check forget prune backup prune"},
		{"scheduled", "forget", string(driveFullManual) + " Older automatic backups could not be removed from the drive: exit status 1: I/O error", "unlock snapshots check forget backup prune"},
	} {
		mediaID, state, _ := oldNights(t, 2)
		writeTestFile(t, filepath.Join(state, "fail-backup"), noRoom)
		if attempt.alsoFails != "" {
			writeTestFile(t, filepath.Join(state, "fail-"+attempt.alsoFails), "I/O error")
		}
		_, err := storeTonight(t, mediaID, attempt.reason)
		var full DriveFullError
		if !errors.As(err, &full) || err.Error() != attempt.says {
			t.Fatalf("%s: %v", attempt.reason, err)
		}
		if got := resticSteps(t, state); got != attempt.steps {
			t.Fatalf("%s: restic ran %q", attempt.reason, got)
		}
	}

	// The box's own temporary folder is full, not the drive: a larger drive would not help.
	setDriveRoom(t, 1<<30)
	mediaID, state, _ := oldNights(t, 2)
	writeTestFile(t, filepath.Join(state, "fail-backup"), noRoom)
	var full DriveFullError
	if _, err := storeTonight(t, mediaID, "manual"); err == nil || errors.As(err, &full) || !strings.Contains(err.Error(), noRoom) {
		t.Fatalf("a full temporary folder: %v", err)
	}
}

// In a list an older Spine wrote nobody knows the Homes of its points. A point whose Homes the drive fails to read is
// not removed; once they can be read, it is a point like any other.
func TestAPointWhoseHomesAreNotKnownStays(t *testing.T) {
	mediaID, state, ids := oldNights(t, 3)
	mountpoint := mediaMountpoint(mediaID)
	catalog := readCatalog(mountpoint)
	catalog.HomeFoldersListed = false
	if err := writeCatalog(mountpoint, catalog); err != nil {
		t.Fatal(err)
	}
	record := filepath.Join(state, "dump-"+snapshotID(1))
	if err := os.Rename(record, record+"-away"); err != nil {
		t.Fatal(err)
	}
	if result, err := storeTonight(t, mediaID, "scheduled"); err != nil || result.RetentionError != "" {
		t.Fatalf("%#v, %v", result, err)
	}
	if got := listedIDs(mountpoint); !reflect.DeepEqual(got, []string{ids[0], ids[2], storedPoint}) {
		t.Fatalf("the list holds %v", got)
	}
	if err := os.Rename(record+"-away", record); err != nil {
		t.Fatal(err)
	}
	if _, err := storeTonight(t, mediaID, "scheduled"); err != nil {
		t.Fatal(err)
	}
	if got := listedIDs(mountpoint); !reflect.DeepEqual(got, []string{ids[2], storedPoint}) {
		t.Fatalf("the list holds %v", got)
	}
	for _, point := range readCatalog(mountpoint).Backups {
		if point.RebuiltAt != "" || point.RecordUnread {
			t.Fatalf("a listed point reads as one found on the drive: %#v", point)
		}
	}
}

func setDriveRoom(t *testing.T, sizes ...int64) {
	t.Helper()
	measure := driveRoom
	t.Cleanup(func() { driveRoom = measure })
	driveRoom = func(string) (int64, bool) {
		size := sizes[0]
		if len(sizes) > 1 {
			sizes = sizes[1:]
		}
		return size, true
	}
}

// A set that does not fit is not begun: restic can hang when the drive fills up near a set's end.
func TestASetThatDoesNotFitIsNotBegun(t *testing.T) {
	for _, attempt := range []struct {
		reason string
		owed   bool
		room   []int64
		says   string
		steps  string
	}{
		{"manual", false, []int64{60 << 20}, string(driveFullManual), "unlock"},
		{"scheduled", false, []int64{60 << 20}, string(driveFullScheduled), "unlock snapshots check forget prune"},
		// What an earlier backup left goes first, by hand too.
		{"manual", true, []int64{60 << 20}, string(driveFullManual), "unlock prune"},
		{"manual", true, []int64{60 << 20, 70 << 20}, "", "unlock prune backup check snapshots"},
	} {
		mediaID, state, _ := oldNights(t, 2)
		if attempt.owed {
			oweRoom(mediaMountpoint(mediaID))
		}
		setDriveRoom(t, attempt.room...)
		said := ""
		if _, err := storeTonight(t, mediaID, attempt.reason); err != nil {
			said = err.Error()
		}
		if said != attempt.says {
			t.Fatalf("%s: %q", attempt.reason, said)
		}
		if got := resticSteps(t, state); got != attempt.steps {
			t.Fatalf("%s: restic ran %q, want %q", attempt.reason, got, attempt.steps)
		}
		if roomIsOwed(mediaMountpoint(mediaID)) {
			t.Fatalf("%s: room is still owed", attempt.reason)
		}
	}
}

// A backup that stops midway (a power cut, its time limit) leaves part of a set: the next automatic one gives that room
// back although nothing is old.
func TestAStoppedBackupIsCleanedUpByTheNext(t *testing.T) {
	mediaID, state, _ := oldNights(t, 1)
	writeTestFile(t, filepath.Join(state, "fail-backup"), "signal: killed")
	if _, err := storeTonight(t, mediaID, "manual"); err == nil {
		t.Fatal("the store ended well")
	}
	if err := os.Remove(filepath.Join(state, "fail-backup")); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"unlock snapshots check prune backup check snapshots", "unlock snapshots backup check snapshots"} {
		writeTestFile(t, filepath.Join(state, "log"), "")
		if result, err := storeTonight(t, mediaID, "scheduled"); err != nil || result.RetentionError != "" {
			t.Fatalf("%#v, %v", result, err)
		}
		if got := resticSteps(t, state); got != want {
			t.Fatalf("restic ran %q, want %q", got, want)
		}
	}
}

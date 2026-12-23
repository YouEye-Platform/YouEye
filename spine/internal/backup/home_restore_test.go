package backup

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// fakeHomeIncus is fakeSharedIncus whose import gives the copy the config in $FAKE_STATE/import-cfg--<key> (a Home's
// backup carries its own settings) instead of a shared folder's.
var fakeHomeIncus = func() string {
	sharedImport := `		echo shared > "$S/cfg-$6--user.youeye.kind"
		echo media > "$S/cfg-$6--user.youeye.storage_group"
		echo 00000000-0000-0000-0000-00000000000f > "$S/cfg-$6--user.youeye.share_id"
		echo 1 > "$S/cfg-$6--user.youeye.household_access"
`
	if !strings.Contains(fakeSharedIncus, sharedImport) {
		panic("fakeSharedIncus's import changed")
	}
	return strings.Replace(fakeSharedIncus, sharedImport,
		"\t\tfor f in \"$S\"/import-cfg--*; do [ -e \"$f\" ] && cp \"$f\" \"$S/cfg-$6--${f##*--}\"; done\n", 1)
}()

const (
	homePerson  = "1a2b3c4d-0000-4000-8000-000000000001"
	otherPerson = "1a2b3c4d-0000-4000-8000-000000000002"
	homeVolume  = "ye-home-" + homePerson
	homeDevice  = "home-" + homePerson
)

// homeRestoreBox is a box with the person's live Home (marked to go with them), mounted by a stopped youeye-drive,
// and a staging dir with the backup's copy of it: the same person, their uid and username, and a limit.
func homeRestoreBox(t *testing.T) (state string, request HomeFolderRestoreRequest) {
	t.Helper()
	tempBackupTree(t)
	state = fakeCommand(t, "incus", fakeHomeIncus)
	files := map[string]string{
		"vol-" + homeVolume:                                      "live",
		"cfg-" + homeVolume + "--user.youeye.kind":               "home",
		"cfg-" + homeVolume + "--user.youeye.person":             homePerson,
		"cfg-" + homeVolume + "--user.youeye.drive_uid":          "20001",
		"cfg-" + homeVolume + "--user.youeye.username":           "ada",
		"cfg-" + homeVolume + "--user.youeye.delete_with_person": "true",
		"cfg-" + homeVolume + "--size":                           "20GiB",
		"inst-youeye-drive":                                      "Stopped",
		"dev-youeye-drive--" + homeDevice:                        homeVolume,
		"import-cfg--user.youeye.kind":                           "home",
		"import-cfg--user.youeye.person":                         homePerson,
		"import-cfg--user.youeye.drive_uid":                      "20001",
		"import-cfg--user.youeye.username":                       "ada-then",
		"import-cfg--user.youeye.backup":                         "true",
		"import-cfg--size":                                       "10GiB",
	}
	for name, content := range files {
		writeTestFile(t, filepath.Join(state, name), content+"\n")
	}
	staging := filepath.Join(backupStagingRoot, "restore", "home-ada")
	writeTestFile(t, filepath.Join(staging, "incus", "volumes", "default", homeVolume+".tar.gz"), "archive")
	writeTestFile(t, filepath.Join(staging, "incus", "recovery.json"), `{"schema":"youeye.backup.incus.v1","runtimes":[],"volumes":[
		{"pool":"default","name":"`+homeVolume+`","file":"incus/volumes/default/`+homeVolume+`.tar.gz"}]}`)
	return state, HomeFolderRestoreRequest{StagingDir: staging, Pool: "default", Person: homePerson, DriveUID: "20001"}
}

func assertLiveHomeBack(t *testing.T, state string) {
	t.Helper()
	if volumes := volumesIn(t, state); len(volumes) != 1 || readState(t, state, "vol-"+homeVolume) != "live" ||
		readState(t, state, "cfg-"+homeVolume+"--user.youeye.username") != "ada" {
		t.Fatalf("volumes %v; the live Home must be back", volumes)
	}
	if readState(t, state, "dev-youeye-drive--"+homeDevice) != homeVolume {
		t.Fatal("Drive's device on the Home was not put back")
	}
	if _, err := os.Stat(homeFolderKind.journalPath(homePerson)); !os.IsNotExist(err) {
		t.Fatalf("the record must be gone: %v", err)
	}
}

// The backup's copy takes the live Home's name with its own settings, except whether it goes with its person, which
// stays as the admin chose it; Drive gets its device back, and the live Home is deleted only after that.
func TestRestoreHomeFolderSwapsTheCopyIn(t *testing.T) {
	state, request := homeRestoreBox(t)
	result, err := RestoreHomeFolder(context.Background(), request)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Replaced || result.Leftover != "" || result.Volume != homeVolume || strings.Join(result.Instances, ",") != "youeye-drive" {
		t.Fatalf("result = %#v", result)
	}
	if volumes := volumesIn(t, state); len(volumes) != 1 || volumes[0] != homeVolume || readState(t, state, "vol-"+homeVolume) != "backup" {
		t.Fatalf("volumes %v; want only the restored Home", volumes)
	}
	for key, want := range map[string]string{"user.youeye.username": "ada-then", "size": "10GiB", "user.youeye.drive_uid": "20001",
		"user.youeye.delete_with_person": "true", "user.youeye.backup": "true"} {
		if got := readState(t, state, "cfg-"+homeVolume+"--"+key); got != want {
			t.Fatalf("%s = %q, want %q", key, got, want)
		}
	}
	if readState(t, state, "dev-youeye-drive--"+homeDevice) != homeVolume {
		t.Fatal("Drive's device was not put back")
	}
	lines := loggedLines(t, state)
	deleted := -1
	for index, line := range lines {
		if strings.HasPrefix(line, "storage volume delete default ye-replaced-") {
			deleted = index
		}
	}
	if deleted < 0 || deleted < indexOfLine(lines, "config device add youeye-drive "+homeDevice+" disk path=/data pool=default source="+homeVolume) {
		t.Fatalf("the live Home must be deleted last: %v", lines)
	}
	if _, err := os.Stat(homeFolderKind.journalPath(homePerson)); !os.IsNotExist(err) {
		t.Fatalf("a finished swap leaves no record: %v", err)
	}
}

// A copy made under another uid (the person's uid on this box now differs from the backup's) comes back with the
// request's uid, which Drive then gives its files to.
func TestRestoreHomeFolderTakesTheRequestedUID(t *testing.T) {
	state, request := homeRestoreBox(t)
	writeTestFile(t, filepath.Join(state, "import-cfg--user.youeye.drive_uid"), "20000\n")
	if _, err := RestoreHomeFolder(context.Background(), request); err != nil {
		t.Fatal(err)
	}
	if got := readState(t, state, "cfg-"+homeVolume+"--user.youeye.drive_uid"); got != "20001" {
		t.Fatalf("drive_uid = %q, want the request's 20001", got)
	}
}

// A Home not marked to go with its person, or with no live Home at all, comes back unmarked whatever the backup says.
func TestRestoreHomeFolderTakesTheLiveDeleteMark(t *testing.T) {
	state, request := homeRestoreBox(t)
	if err := os.Remove(filepath.Join(state, "cfg-"+homeVolume+"--user.youeye.delete_with_person")); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, filepath.Join(state, "import-cfg--user.youeye.delete_with_person"), "true\n")
	if _, err := RestoreHomeFolder(context.Background(), request); err != nil {
		t.Fatal(err)
	}
	if stateHas(state, "cfg-"+homeVolume+"--user.youeye.delete_with_person") {
		t.Fatal("the backup's delete mark came back with the restore")
	}

	// No live Home (deleted since): the copy simply becomes it, and nothing mounts it until Drive is set again.
	state, request = homeRestoreBox(t)
	for _, name := range []string{"vol-" + homeVolume, "dev-youeye-drive--" + homeDevice} {
		if err := os.Remove(filepath.Join(state, name)); err != nil {
			t.Fatal(err)
		}
	}
	for _, file := range mustGlob(t, filepath.Join(state, "cfg-"+homeVolume+"--*")) {
		if err := os.Remove(file); err != nil {
			t.Fatal(err)
		}
	}
	writeTestFile(t, filepath.Join(state, "import-cfg--user.youeye.delete_with_person"), "true\n")
	result, err := RestoreHomeFolder(context.Background(), request)
	if err != nil {
		t.Fatal(err)
	}
	if result.Replaced || len(result.Instances) != 0 || readState(t, state, "vol-"+homeVolume) != "backup" ||
		stateHas(state, "cfg-"+homeVolume+"--user.youeye.delete_with_person") {
		t.Fatalf("result = %#v", result)
	}
}

// A copy that is not this person's Home (another person's, not a Home) is refused after its import:
// the import goes, and the live Home and Drive's device stay as they were.
func TestRestoreHomeFolderRefusesAnotherCopy(t *testing.T) {
	for name, change := range map[string]func(t *testing.T, state string){
		"another person": func(t *testing.T, state string) {
			writeTestFile(t, filepath.Join(state, "import-cfg--user.youeye.person"), otherPerson+"\n")
		},
		"not a Home": func(t *testing.T, state string) {
			writeTestFile(t, filepath.Join(state, "import-cfg--user.youeye.kind"), "shared\n")
		},
	} {
		t.Run(name, func(t *testing.T) {
			state, request := homeRestoreBox(t)
			change(t, state)
			if _, err := RestoreHomeFolder(context.Background(), request); err == nil || !strings.Contains(err.Error(), "not this person's Home") {
				t.Fatalf("error = %v", err)
			}
			if volumes := volumesIn(t, state); len(volumes) != 1 {
				t.Fatalf("volumes %v; the import must be gone", volumes)
			}
			assertLiveHomeBack(t, state)
			for _, line := range loggedLines(t, state) {
				if strings.HasPrefix(line, "config device") || strings.HasPrefix(line, "storage volume rename") || strings.HasPrefix(line, "storage volume set") {
					t.Fatalf("a refused copy must not touch the live Home or Drive: %s", line)
				}
			}
		})
	}
}

// A failure after the swap began puts the live Home back under its name with Drive's device, and deletes the copy.
func TestRestoreHomeFolderPutsTheLiveHomeBackWhenTheSwapFails(t *testing.T) {
	for _, failure := range []string{"fail-add", "fail-rename-import", "fail-rename-" + homeVolume} {
		t.Run(failure, func(t *testing.T) {
			state, request := homeRestoreBox(t)
			writeTestFile(t, filepath.Join(state, failure), "")
			if _, err := RestoreHomeFolder(context.Background(), request); err == nil || strings.Contains(err.Error(), "kept as") {
				t.Fatalf("error = %v, want a failure that put everything back", err)
			}
			if stateHas(state, failure) {
				t.Fatalf("%s never happened", failure)
			}
			assertLiveHomeBack(t, state)
		})
	}
}

// Nothing changes while Drive still runs, when the backup holds no copy of the Home, for a volume that is not a
// Home, or for a bad request.
func TestRestoreHomeFolderRefusesBeforeChangingAnything(t *testing.T) {
	state, request := homeRestoreBox(t)
	writeTestFile(t, filepath.Join(state, "inst-youeye-drive"), "Running\n")
	if _, err := RestoreHomeFolder(context.Background(), request); err == nil || !strings.Contains(err.Error(), "youeye-drive still runs (running); stop Drive first") {
		t.Fatalf("error = %v", err)
	}
	writeTestFile(t, filepath.Join(state, "inst-youeye-drive"), "Stopped\n")
	writeTestFile(t, filepath.Join(state, "cfg-"+homeVolume+"--user.youeye.person"), otherPerson+"\n")
	if _, err := RestoreHomeFolder(context.Background(), request); err == nil || !strings.Contains(err.Error(), "is not a YouEye Home") {
		t.Fatalf("error = %v", err)
	}
	writeTestFile(t, filepath.Join(state, "cfg-"+homeVolume+"--user.youeye.person"), homePerson+"\n")
	other := request
	other.Person = otherPerson
	if _, err := RestoreHomeFolder(context.Background(), other); err == nil || !strings.Contains(err.Error(), "no copy of this Home") {
		t.Fatalf("error = %v", err)
	}
	for _, bad := range []HomeFolderRestoreRequest{
		{StagingDir: "/tmp", Pool: "default", Person: homePerson},
		{StagingDir: request.StagingDir, Pool: "default", Person: "../" + homePerson},
		{StagingDir: request.StagingDir, Pool: "default", Person: strings.ToUpper(homePerson)},
		{StagingDir: request.StagingDir, Pool: "../default", Person: homePerson},
		{StagingDir: request.StagingDir, Pool: "default", Person: homePerson, DriveUID: ""},
		{StagingDir: request.StagingDir, Pool: "default", Person: homePerson, DriveUID: "1000"},
		{StagingDir: request.StagingDir, Pool: "default", Person: homePerson, DriveUID: "020001"},
	} {
		if _, err := RestoreHomeFolder(context.Background(), bad); err == nil {
			t.Fatalf("%#v must be refused", bad)
		}
	}
	for _, line := range loggedLines(t, state) {
		if !strings.HasPrefix(line, "query") && !strings.HasPrefix(line, "storage show") {
			t.Fatalf("a refused restore ran %s", line)
		}
	}
}

// A rollback that cannot put the live Home back says where its files are and keeps the record (a Home's own, apart
// from the shared folders'); the next start puts the Home and Drive's device back.
func TestRestoreHomeFolderKeepsARecordWhenTheUndoingStops(t *testing.T) {
	state, request := homeRestoreBox(t)
	writeTestFile(t, filepath.Join(state, "fail-add"), "")
	writeTestFile(t, filepath.Join(state, "fail-rename-replaced"), "")
	_, err := RestoreHomeFolder(context.Background(), request)
	var kept *HomeFolderKeptError
	if !errors.As(err, &kept) || !strings.Contains(err.Error(), "the live Home could not be put back yet") ||
		!strings.Contains(err.Error(), "kept whole as ye-replaced-") {
		t.Fatalf("error = %v, want the live Home kept", err)
	}
	if readState(t, state, "vol-"+kept.Replaced) != "live" || stateHas(state, "vol-"+homeVolume) {
		t.Fatalf("volumes %v", volumesIn(t, state))
	}
	if _, err := os.Stat(homeFolderKind.journalPath(homePerson)); err != nil {
		t.Fatalf("the record must stay: %v", err)
	}
	if entries, _ := os.ReadDir(filepath.Join(backupRoot, ".shared-restore")); len(entries) != 0 {
		t.Fatalf("a Home's record went among the shared folders': %v", entries)
	}
	// The shared folders' recovery leaves a Home's record alone.
	if err := RecoverSharedFolderRestores(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(homeFolderKind.journalPath(homePerson)); err != nil {
		t.Fatalf("the shared folders' recovery took the Home's record: %v", err)
	}
	if err := RecoverHomeFolderRestores(context.Background()); err != nil {
		t.Fatal(err)
	}
	assertLiveHomeBack(t, state)
}

// A Spine that stopped after the restored copy read back: the next start finishes the swap; one that stopped before:
// it undoes it.
func TestRecoverHomeFolderRestores(t *testing.T) {
	devices := []sharedDevice{{Instance: "youeye-drive", Name: homeDevice,
		Config: map[string]string{"type": "disk", "pool": "default", "path": "/drive/home/" + homePerson, "source": homeVolume}}}

	state, _ := homeRestoreBox(t)
	writeTestFile(t, filepath.Join(state, "vol-ye-replaced-0123456789abcdef"), "live\n")
	writeTestFile(t, filepath.Join(state, "vol-"+homeVolume), "backup\n")
	if err := os.Remove(filepath.Join(state, "dev-youeye-drive--"+homeDevice)); err != nil {
		t.Fatal(err)
	}
	journal := homeFolderKind.journal("default", homePerson)
	journal.Replaced, journal.Devices, journal.Placed = "ye-replaced-0123456789abcdef", devices, true
	if err := homeFolderKind.writeJournal(journal); err != nil {
		t.Fatal(err)
	}
	raw, _ := os.ReadFile(homeFolderKind.journalPath(homePerson))
	if !strings.Contains(string(raw), `"schema":"youeye.backup.home-restore.v1"`) || !strings.Contains(string(raw), `"person":"`+homePerson+`"`) ||
		strings.Contains(string(raw), `"group"`) {
		t.Fatalf("record %s", raw)
	}
	if err := RecoverHomeFolderRestores(context.Background()); err != nil {
		t.Fatal(err)
	}
	if volumes := volumesIn(t, state); len(volumes) != 1 || readState(t, state, "vol-"+homeVolume) != "backup" ||
		readState(t, state, "dev-youeye-drive--"+homeDevice) != homeVolume {
		t.Fatalf("volumes %v", volumes)
	}

	state, _ = homeRestoreBox(t)
	for _, file := range mustGlob(t, filepath.Join(state, "*"+homeVolume+"*")) {
		if strings.HasPrefix(filepath.Base(file), "vol-") || strings.HasPrefix(filepath.Base(file), "cfg-") {
			if err := os.Rename(file, strings.Replace(file, homeVolume, "ye-replaced-0123456789abcdef", 1)); err != nil {
				t.Fatal(err)
			}
		}
	}
	writeTestFile(t, filepath.Join(state, "vol-"+homeVolume), "backup\n") // the copy took the name, never read back
	journal.Placed = false
	if err := homeFolderKind.writeJournal(journal); err != nil {
		t.Fatal(err)
	}
	if err := RecoverHomeFolderRestores(context.Background()); err != nil {
		t.Fatal(err)
	}
	assertLiveHomeBack(t, state)
}

func mustGlob(t *testing.T, pattern string) []string {
	t.Helper()
	found, err := filepath.Glob(pattern)
	if err != nil {
		t.Fatal(err)
	}
	return found
}

// A Home's import cut off before its swap was recorded leaves only a one-use volume: Spine's start deletes it, so
// the Control Panel does not take it for a Home held aside.
func TestRecoverHomeFolderRestoresDeletesAnUnrecordedImport(t *testing.T) {
	state, _ := homeRestoreBox(t)
	writeTestFile(t, filepath.Join(state, "vol-ye-restore-0123456789abcdef"), "backup\n")
	writeTestFile(t, filepath.Join(state, "cfg-ye-restore-0123456789abcdef--user.youeye.kind"), "home\n")
	writeTestFile(t, filepath.Join(state, "cfg-ye-restore-0123456789abcdef--user.youeye.person"), homePerson+"\n")
	// A server restore's one-use import of an app volume (it may be running now) is not a Home: it stays.
	writeTestFile(t, filepath.Join(state, "vol-ye-restore-fedcba9876543210"), "app data\n")
	writeTestFile(t, filepath.Join(state, "cfg-ye-restore-fedcba9876543210--user.youeye.app"), "memos\n")
	if err := RecoverHomeFolderRestores(context.Background()); err != nil {
		t.Fatal(err)
	}
	if volumes := volumesIn(t, state); len(volumes) != 2 || volumes[0] != homeVolume || volumes[1] != "ye-restore-fedcba9876543210" {
		t.Fatalf("volumes %v; the Home's one-use import must be gone, the live Home and the app's import kept", volumes)
	}
}

package backup

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const testPerson = "0b6d3c1e-4a2f-4e8b-9c1d-2f3e4a5b6c7d"

// A Home's copy is its own entry of the set, apart from every other archive.
func TestHomeBackupTargetAndArchive(t *testing.T) {
	if got := resolveTargetPath("/sets/b", "home", testPerson); got != filepath.Join("/sets/b", "youeye", "home", testPerson) {
		t.Fatalf("home target path %s", got)
	}
	if got := resolveArchiveName("home", testPerson, "20261202-030000"); got != "home-"+testPerson+"-20261202-030000.tar" {
		t.Fatalf("home archive name %s", got)
	}
	ok := BackupConfig{BackupType: "home", HomePerson: testPerson, IncusVolumes: []IncusVolumeRef{{Pool: "default", Name: "ye-home-" + testPerson}},
		Containers: []string{"youeye-drive"}}
	if err := ValidateHomeBackup(ok); err != nil {
		t.Fatal(err)
	}
	if got := archiveSubject(ok); got != testPerson {
		t.Fatalf("a Home's archive is named after %q", got)
	}
	for name, change := range map[string]func(*BackupConfig){
		"a path in the person": func(c *BackupConfig) { c.HomePerson = "../core" },
		"no person":            func(c *BackupConfig) { c.HomePerson = "" },
		"an upper-case person": func(c *BackupConfig) { c.HomePerson = strings.ToUpper(testPerson) },
		"a person too long":    func(c *BackupConfig) { c.HomePerson = strings.Repeat("a", 56) },
		"another volume": func(c *BackupConfig) {
			c.IncusVolumes = []IncusVolumeRef{{Pool: "default", Name: "ye-shared-media"}}
		},
		"another person's Home": func(c *BackupConfig) {
			c.IncusVolumes = []IncusVolumeRef{{Pool: "default", Name: "ye-home-someone-else"}}
		},
		"a second volume": func(c *BackupConfig) {
			c.IncusVolumes = append(c.IncusVolumes, IncusVolumeRef{Pool: "default", Name: "ye-x-y-z"})
		},
		"no volume":      func(c *BackupConfig) { c.IncusVolumes = nil },
		"an app runtime": func(c *BackupConfig) { c.IncusRuntimes = []IncusRuntimeRef{{Name: "app-jellyfin", Type: "oci"}} },
		"an app id":      func(c *BackupConfig) { c.AppID = "jellyfin" },
		"a shared group": func(c *BackupConfig) { c.SharedGroup = "media" },
		"host paths":     func(c *BackupConfig) { c.VolumeMapping = []VolumeMapping{{Source: "/var/lib/youeye/app-x"}} },
	} {
		cfg := ok
		cfg.IncusVolumes = append([]IncusVolumeRef{}, ok.IncusVolumes...)
		change(&cfg)
		if ValidateHomeBackup(cfg) == nil {
			t.Fatalf("%s: a Home backup plan was accepted", name)
		}
	}
	// Run refuses a bad plan before anything starts.
	bad := ok
	bad.HomePerson = "../core"
	if _, err := Run(context.Background(), bad); err == nil || !strings.Contains(err.Error(), "home_person is invalid") {
		t.Fatalf("Run accepted a bad Home plan: %v", err)
	}
}

// The list says which Homes a point holds; a point without (or from before) has none, and older lists still read.
func TestCatalogListsTheHomesAPointHolds(t *testing.T) {
	mountpoint := t.TempDir()
	catalog := recoveryCatalog{Schema: "youeye.recovery.catalog.v1", Backups: []RecoveryPoint{
		{BackupID: "backup-20261101T010203Z-00000001", CreatedAt: "2026-11-01T01:02:03Z", Apps: []string{"notes"}},
		{BackupID: "backup-20261202T010203Z-00000003", CreatedAt: "2026-12-02T01:02:03Z", Apps: []string{"notes"}, HomeFolders: []string{testPerson}},
	}}
	if err := writeCatalog(mountpoint, catalog); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(catalogPath(mountpoint))
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"home_folders": null`, `"home_folders": [`} {
		if !strings.Contains(string(raw), want) {
			t.Fatalf("catalog lacks %s:\n%s", want, raw)
		}
	}
	byID := map[string][]string{}
	for _, point := range readCatalog(mountpoint).Backups {
		byID[point.BackupID] = point.HomeFolders
	}
	if old, homes := byID["backup-20261101T010203Z-00000001"], byID["backup-20261202T010203Z-00000003"]; old != nil || len(homes) != 1 || homes[0] != testPerson {
		t.Fatalf("read back %#v", byID)
	}
	// A list an older Spine wrote has no such field at all.
	var older RecoveryPoint
	if err := json.Unmarshal([]byte(`{"backup_id":"backup-20261101T010203Z-00000001","created_at":"x","apps":[],"shared_folders":null}`), &older); err != nil || older.HomeFolders != nil {
		t.Fatalf("an older point read %#v, %v", older, err)
	}
}

// A store lists the Homes the set holds; a person id that is not one is refused before anything is written.
func TestStoreListsTheHomesTheSetHolds(t *testing.T) {
	const backupID = "backup-20261121T010203Z-0000aaaa"
	tempBackupTree(t)
	state := fakeCommand(t, "restic", fakeRestic)
	t.Setenv("FAKE_SET", backupID)
	mediaID := readyDrive(t)
	writeTestFile(t, filepath.Join(backupSetsRoot, backupID, "backup-set.json"), "{}")
	request := RepositoryStoreRequest{
		MediaID: mediaID, BackupID: backupID, Passphrase: testRecovery, Reason: "manual", Source: testSource(),
		SharedFolders: []string{}, HomeFolders: []string{"../" + testPerson},
	}
	if _, err := StoreBackupSet(context.Background(), request); err == nil || !strings.Contains(err.Error(), "invalid Home folder name") {
		t.Fatalf("a bad person id was stored: %v", err)
	}
	if _, err := os.Stat(filepath.Join(state, "log")); !os.IsNotExist(err) {
		t.Fatal("a refused store ran restic")
	}
	request.HomeFolders = []string{testPerson}
	if _, err := StoreBackupSet(context.Background(), request); err != nil {
		t.Fatal(err)
	}
	if points := readCatalog(mediaMountpoint(mediaID)).Backups; len(points) != 1 || strings.Join(points[0].HomeFolders, ",") != testPerson {
		t.Fatalf("the catalog entry does not list the Home the set holds: %#v", points)
	}
}

// A point read back from the drive lists the Homes its set record names, and none when the record names none.
func TestRebuiltPointListsItsHomes(t *testing.T) {
	state := fakeCommand(t, "restic", fakeCatalogRestic)
	snapshot := repositorySnapshot{ID: snapshotID(1), Time: time.Date(2026, 12, 1, 3, 0, 0, 0, time.UTC), BackupID: olderPoint, Reason: "manual"}
	record := map[string]any{"id": olderPoint, "createdAt": "2026-12-01T03:00:00Z", "apps": []string{"notes"},
		"homeFolders": []string{testPerson, "Not-A-Person"}}
	raw, _ := json.Marshal(record)
	writeTestFile(t, filepath.Join(state, "dump-"+snapshotID(1)), string(raw))
	point, err := rebuildRecoveryPoint(context.Background(), t.TempDir(), testRecovery, snapshot, "2026-12-20T00:00:00Z")
	if err != nil || strings.Join(point.HomeFolders, ",") != testPerson {
		t.Fatalf("rebuilt %#v, %v", point, err)
	}
	record["homeFolders"] = []string{}
	raw, _ = json.Marshal(record)
	writeTestFile(t, filepath.Join(state, "dump-"+snapshotID(1)), string(raw))
	if point, err = rebuildRecoveryPoint(context.Background(), t.TempDir(), testRecovery, snapshot, "2026-12-20T00:00:00Z"); err != nil || point.HomeFolders != nil {
		t.Fatalf("rebuilt %#v, %v", point, err)
	}
}

// The Home folders choice round-trips through youeye.yaml as written, and an absent one stays absent.
func TestHomeFoldersChoiceRoundTrips(t *testing.T) {
	previous := youeyeConfigFile
	youeyeConfigFile = filepath.Join(t.TempDir(), "youeye.yaml")
	t.Cleanup(func() { youeyeConfigFile = previous })
	if err := os.WriteFile(youeyeConfigFile, []byte("domain: box.example\nbackup:\n  enabled: true\n  shared_folders: true\n"), 0644); err != nil {
		t.Fatal(err)
	}
	cfg, err := ReadBackupConfig()
	if err != nil || cfg == nil || cfg.HomeFolders != nil || cfg.SharedFolders == nil {
		t.Fatalf("an older config read %#v, %v; want the Home choice absent", cfg, err)
	}
	if encoded, _ := json.Marshal(cfg); strings.Contains(string(encoded), "homeFolders") {
		t.Fatalf("an absent choice is sent as %s", encoded)
	}
	for _, value := range []bool{true, false} {
		var posted ScheduleConfig
		body := `{"enabled":true,"targetPath":"","sharedFolders":true,"homeFolders":` + map[bool]string{true: "true", false: "false"}[value] + `,"schedule":{}}`
		if err := json.Unmarshal([]byte(body), &posted); err != nil {
			t.Fatal(err)
		}
		if err := SaveBackupConfig(&posted); err != nil {
			t.Fatal(err)
		}
		raw, _ := os.ReadFile(youeyeConfigFile)
		if !strings.Contains(string(raw), "home_folders: "+map[bool]string{true: "true", false: "false"}[value]) || !strings.Contains(string(raw), "domain: box.example") {
			t.Fatalf("wrote:\n%s", raw)
		}
		read, err := ReadBackupConfig()
		if err != nil || read.HomeFolders == nil || *read.HomeFolders != value || read.SharedFolders == nil || !*read.SharedFolders {
			t.Fatalf("wrote %v, read %#v, %v", value, read, err)
		}
	}
}

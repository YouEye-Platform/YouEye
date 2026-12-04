package backup

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A shared folder's copy is its own entry of the set, apart from every app's archive.
func TestSharedBackupTargetAndArchive(t *testing.T) {
	if got := resolveTargetPath("/sets/b", "shared", "media"); got != filepath.Join("/sets/b", "youeye", "shared", "media") {
		t.Fatalf("shared target path %s", got)
	}
	if got := resolveArchiveName("shared", "media", "20261202-030000"); got != "shared-media-20261202-030000.tar" {
		t.Fatalf("shared archive name %s", got)
	}
	ok := BackupConfig{BackupType: "shared", SharedGroup: "media", IncusVolumes: []IncusVolumeRef{{Pool: "default", Name: "ye-shared-media"}},
		Containers: []string{"app-jellyfin", "app-qbittorrent"}}
	if err := ValidateSharedBackup(ok); err != nil {
		t.Fatal(err)
	}
	for name, change := range map[string]func(*BackupConfig){
		"a path in the group": func(c *BackupConfig) { c.SharedGroup = "../core" },
		"no group":            func(c *BackupConfig) { c.SharedGroup = "" },
		"another volume": func(c *BackupConfig) {
			c.IncusVolumes = []IncusVolumeRef{{Pool: "default", Name: "ye-jellyfin-app-config"}}
		},
		"a second volume": func(c *BackupConfig) {
			c.IncusVolumes = append(c.IncusVolumes, IncusVolumeRef{Pool: "default", Name: "ye-x-y-z"})
		},
		"an app runtime": func(c *BackupConfig) { c.IncusRuntimes = []IncusRuntimeRef{{Name: "app-jellyfin", Type: "oci"}} },
		"an app id":      func(c *BackupConfig) { c.AppID = "jellyfin" },
		"host paths":     func(c *BackupConfig) { c.VolumeMapping = []VolumeMapping{{Source: "/var/lib/youeye/app-x"}} },
	} {
		cfg := ok
		cfg.IncusVolumes = append([]IncusVolumeRef{}, ok.IncusVolumes...)
		change(&cfg)
		if ValidateSharedBackup(cfg) == nil {
			t.Fatalf("%s: a shared backup plan was accepted", name)
		}
	}
}

// The catalog tells a point made before shared folders had their own entry (null) from one that holds none ([]).
func TestCatalogTellsOldPointsFromPointsWithoutSharedFolders(t *testing.T) {
	mountpoint := t.TempDir()
	catalog := recoveryCatalog{Schema: "youeye.recovery.catalog.v1", Backups: []RecoveryPoint{
		{BackupID: "backup-20261101T010203Z-00000001", CreatedAt: "2026-11-01T01:02:03Z", Apps: []string{"qbittorrent"}},
		{BackupID: "backup-20261201T010203Z-00000002", CreatedAt: "2026-12-01T01:02:03Z", Apps: []string{"qbittorrent"}, SharedFolders: []string{}},
		{BackupID: "backup-20261202T010203Z-00000003", CreatedAt: "2026-12-02T01:02:03Z", Apps: []string{"qbittorrent"}, SharedFolders: []string{"media"}},
	}}
	if err := writeCatalog(mountpoint, catalog); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(catalogPath(mountpoint))
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"shared_folders": null`, `"shared_folders": []`, `"shared_folders": [`} {
		if !strings.Contains(string(raw), want) {
			t.Fatalf("catalog lacks %s:\n%s", want, raw)
		}
	}
	byID := map[string][]string{}
	for _, point := range readCatalog(mountpoint).Backups {
		byID[point.BackupID] = point.SharedFolders
	}
	old, none, media := byID["backup-20261101T010203Z-00000001"], byID["backup-20261201T010203Z-00000002"], byID["backup-20261202T010203Z-00000003"]
	if old != nil || none == nil || len(none) != 0 || len(media) != 1 || media[0] != "media" {
		t.Fatalf("read back %#v", byID)
	}
}

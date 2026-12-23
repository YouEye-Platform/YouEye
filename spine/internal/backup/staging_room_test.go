package backup

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
)

func TestCheckStagingRoom(t *testing.T) {
	oldFree, oldTree, oldDataset, oldVolume, oldImage, oldSync := stagingFree, treeBytes, datasetBytes, volumeBytes, imageBytes, syncPool
	t.Cleanup(func() {
		stagingFree, treeBytes, datasetBytes, volumeBytes, imageBytes, syncPool = oldFree, oldTree, oldDataset, oldVolume, oldImage, oldSync
	})
	synced := 0
	syncPool = func() { synced++ }
	const gib = uint64(1) << 30
	// Dumps staged by the Control Panel and an app's data folder, as folders on the compressing pool: size, on disk.
	trees := map[string][2]uint64{"/stage": {gib / 2, gib / 4}, "/var/lib/youeye/apps/x": {gib, gib / 2}}
	datasets := map[string]uint64{}
	asked := []string{}
	treeBytes = func(path string) (uint64, uint64) { return trees[path][0], trees[path][1] }
	datasetBytes = func(dataset string) uint64 { asked = append(asked, dataset); return datasets[dataset] }
	free := uint64(0)
	stagingFree = func(string) (uint64, error) { return free, nil }
	volumeBytes = func(volume IncusVolumeRef) uint64 { asked = append(asked, volume.Pool+"/"+volume.Name); return gib / 4 }
	// Two apps on one image, one image that can't be read: the image is exported once, at its stored size.
	imageBytes = func(runtime string) (string, uint64) {
		asked = append(asked, runtime)
		return map[string]string{"app-x": "aa", "app-y": "aa"}[runtime], map[string]uint64{"app-x": gib / 4, "app-y": gib / 4}[runtime]
	}

	cfg := BackupConfig{StagingDir: "/stage",
		IncusVolumes: []IncusVolumeRef{{Pool: "default", Name: "ye-shared-media"}, {Pool: "other", Name: "x"}},
		IncusRuntimes: []IncusRuntimeRef{{Name: "app-x", Type: "oci"}, {Name: "app-y", Type: "oci"}, {Name: "app-z", Type: "oci"},
			{Name: "app-sys", Type: "lxd"}}}
	mappings := []VolumeMapping{{Source: "/var/lib/youeye/apps/x", ArchivePath: "volumes/x"}}
	datasets["default/incus/custom/default_ye-shared-media"] = 2 * gib
	datasets["default/incus/containers/app-x"] = 5 * gib // the unpacked image: not what the backup exports
	datasets["default/incus/containers/app-sys"] = gib / 4
	// The staged dumps are in staging already: their tar on disk and encrypted archive at full size (0.25 + 0.5). The
	// app's folder: its copy and tar on disk, the encrypted archive at full size (1 + 1). Gzip exports: three times on
	// disk and a tenth (3 × 1.1 × (2 + 0.25 + 0.25) = 8.25 GiB). The image: 3 × 0.25. And the margin: 12.75 GiB.
	need := (gib/4 + gib/2) + (2*(gib/2) + gib) + 3*(2*gib+2*gib/10) + 3*(gib/4+gib/40) + 3*(gib/4+gib/40) + 3*(gib/4) + gib
	free = need
	if err := checkStagingRoom(cfg, mappings); err != nil || synced != 1 {
		t.Fatalf("room enough: %v (synced %d)", err, synced)
	}
	if strings.Join(asked, " ") != "default/incus/custom/default_ye-shared-media other/x app-x app-y app-z default/incus/containers/app-sys" {
		t.Fatalf("datasets read %q", asked)
	}
	free = need - 1
	if err := checkStagingRoom(cfg, mappings); err == nil || !strings.Contains(err.Error(), "not enough free space on Data for this backup (it needs about 12.8 GB, 12.7 GB are free)") {
		t.Fatalf("short by a byte: %v", err)
	}
	// A full disk: only the reserve is left, which stagingFree never counts.
	free = 0
	if err := checkStagingRoom(BackupConfig{StagingDir: "/stage"}, nil); err == nil || !strings.Contains(err.Error(), "it needs about 1.8 GB, 0.0 GB are free") {
		t.Fatalf("full disk: %v", err)
	}
	// Free space that can't be read: as before, no refusal.
	stagingFree = func(string) (uint64, error) { return 0, errors.New("statfs") }
	if err := checkStagingRoom(cfg, mappings); err != nil {
		t.Fatalf("unreadable: %v", err)
	}
}

// A shared folder of compressible data: 15 GiB of it takes 5 GiB on disk and exports as about 5 GiB of gzip. The
// backup's peak is the export, its tar and the encrypted archive, about 15 GiB; with 30 GiB free it runs.
func TestCheckStagingRoomCompressibleVolume(t *testing.T) {
	oldFree, oldTree, oldDataset, oldSync := stagingFree, treeBytes, datasetBytes, syncPool
	t.Cleanup(func() { stagingFree, treeBytes, datasetBytes, syncPool = oldFree, oldTree, oldDataset, oldSync })
	syncPool = func() {}
	const gib = uint64(1) << 30
	treeBytes = func(string) (uint64, uint64) { return 0, 0 }
	datasetBytes = func(string) uint64 { return 5 * gib }
	free := 30 * gib
	stagingFree = func(string) (uint64, error) { return free, nil }
	cfg := BackupConfig{StagingDir: "/stage", BackupType: "shared", SharedGroup: "media",
		IncusVolumes: []IncusVolumeRef{{Pool: "default", Name: "ye-shared-media"}}}
	if err := checkStagingRoom(cfg, nil); err != nil {
		t.Fatalf("30 GiB free: %v", err)
	}
	// The estimate is the peak and a little: 3 × 5.5 + 1 = 17.5 GiB.
	free = 17*gib + gib/2 - 1
	if err := checkStagingRoom(cfg, nil); err == nil || !strings.Contains(err.Error(), "it needs about 17.5 GB") {
		t.Fatalf("estimate: %v", err)
	}
}

func TestFolderBytes(t *testing.T) {
	dir := t.TempDir()
	if size, onDisk := folderBytes(dir + "/missing"); size != 0 || onDisk != 0 {
		t.Fatalf("missing: %d %d", size, onDisk)
	}
	writeTestFile(t, dir+"/a", "0123456789")
	writeTestFile(t, dir+"/sub/b", "01234")
	// A sparse file: its size, but almost nothing on disk.
	sparse, err := os.Create(dir + "/sparse")
	if err != nil {
		t.Fatal(err)
	}
	if err := sparse.Truncate(64 << 20); err != nil {
		t.Fatal(err)
	}
	sparse.Close()
	size, onDisk := folderBytes(dir)
	if size != 15+64<<20 || onDisk >= 64<<20 || onDisk == 0 {
		t.Fatalf("folder: %d %d", size, onDisk)
	}
}

// A shared folder on another storage location, with older versions: its export holds only what is there now, so
// Incus's number, which counts the volume's snapshots in, is not used on ZFS. Elsewhere it is all there is.
func TestIncusVolumeUsedLeavesSnapshotsOut(t *testing.T) {
	oldDataset, oldQuery := datasetBytes, roomQuery
	t.Cleanup(func() { datasetBytes, roomQuery = oldDataset, oldQuery })
	const gib = uint64(1) << 30
	answers := map[string]string{
		"/1.0/storage-pools/other": `{"driver":"zfs","config":{"zfs.pool_name":"tank/youeye"}}`,
		"/1.0/storage-pools/card":  `{"driver":"dir","config":{"source":"/mnt/card"}}`,
	}
	for _, pool := range []string{"other", "card", "gone"} {
		answers["/1.0/storage-pools/"+pool+"/volumes/custom/ye-shared-media/state"] = fmt.Sprintf(`{"usage":{"used":%d}}`, 50*gib)
	}
	roomQuery = func(path string, into any) bool {
		answer, ok := answers[path]
		return ok && json.Unmarshal([]byte(answer), into) == nil
	}
	referenced := 10 * gib
	datasetBytes = func(dataset string) uint64 {
		if dataset != "tank/youeye/custom/default_ye-shared-media" {
			t.Fatalf("asked for %s", dataset)
		}
		return referenced
	}
	used := func(pool string) uint64 {
		return incusVolumeUsed(IncusVolumeRef{Pool: pool, Name: "ye-shared-media"}) / gib
	}
	if got := used("other"); got != 10 {
		t.Fatalf("on ZFS: %d GiB, want the 10 it holds now", got)
	}
	for _, pool := range []string{"card", "gone"} {
		if got := used(pool); got != 50 {
			t.Fatalf("on %s: %d GiB, want Incus's 50", pool, got)
		}
	}
	// A dataset that can't be read: Incus's number, rather than none.
	referenced = 0
	if got := used("other"); got != 50 {
		t.Fatalf("unreadable dataset: %d GiB, want Incus's 50", got)
	}
}

package backup

import (
	"context"
	"fmt"
	"io/fs"
	"math"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/storage"
)

// stagingMargin is left free beside a backup's staging, so the box keeps working while it runs.
const stagingMargin = uint64(1) << 30

// youeyeIncusPool is the Incus storage pool on the YouEye pool's incus dataset: a custom volume on it is the dataset
// default/incus/custom/default_<name>.
const youeyeIncusPool = "default"

// gzipSlack: Incus exports volumes and system containers as gzip, which packs a little worse than the pool's zstd,
// so an export is counted at its size on disk and a tenth more.
func gzipSlack(onDisk uint64) uint64 { return onDisk + onDisk/10 }

// What the room check reads (tests replace them): free space at the staging folder outside the system reserve, a
// folder's files, a dataset's size on disk, a custom volume on another Incus pool, and the image an OCI app runs.
var (
	stagingFree = func(dir string) (uint64, error) {
		storage.SettleReserve()
		var stat syscall.Statfs_t
		if err := syscall.Statfs(dir, &stat); err != nil {
			return 0, err
		}
		return storage.OutsideReserve(dir, stat.Bavail*uint64(stat.Bsize)), nil
	}
	treeBytes    = folderBytes
	datasetBytes = zfsReferenced
	volumeBytes  = incusVolumeUsed
	imageBytes   = incusRuntimeImage
	roomQuery    = queryRoom
	syncPool     = func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_ = exec.CommandContext(ctx, "zpool", "sync", storage.PoolName).Run()
	}
)

// checkStagingRoom refuses a backup that would not fit beside the running box. Everything is copied or exported into
// the staging folder, archived next to it (a plain tar) and the archive encrypted, so at the peak Data holds three
// copies of it, each as it lands on the compressing pool:
//   - a folder copied as it is (an app's data folder): the copy and the tar at its size on disk, the encrypted
//     archive at its full size (it does not compress); what the Control Panel staged already (database dumps) is in
//     the staging folder, so only its tar and encrypted archive are still to come;
//   - an Incus custom volume or a system container: exported as gzip, so about its size on disk three times
//     (gzipSlack);
//   - an OCI app: its image as Incus stores it (already compressed), three times, once per image.
//
// And a margin. Free space is counted outside the system reserve: a backup on a full disk is refused before anything
// is frozen or copied, rather than using up the room kept for PostgreSQL and Incus and failing half-way. A size or
// free space that can't be read counts as none (the backup then runs as before).
func checkStagingRoom(cfg BackupConfig, mappings []VolumeMapping) error {
	// ZFS reports the space of what was written in the last seconds (the Control Panel's dumps) only once it is
	// synced: before that, free space and sizes on disk read as if it were not there.
	syncPool()
	free, err := stagingFree(cfg.StagingDir)
	if err != nil {
		return nil
	}
	size, onDisk := treeBytes(cfg.StagingDir)
	need := stagingMargin + onDisk + size
	for _, mapping := range mappings {
		size, onDisk := treeBytes(mapping.Source)
		need += 2*onDisk + size
	}
	for _, volume := range cfg.IncusVolumes {
		if volume.Pool == youeyeIncusPool {
			need += 3 * gzipSlack(datasetBytes(storage.IncusDataset+"/custom/default_"+volume.Name))
		} else {
			need += 3 * gzipSlack(volumeBytes(volume))
		}
	}
	images := map[string]bool{}
	for _, runtime := range cfg.IncusRuntimes {
		if runtime.Type != "oci" {
			need += 3 * gzipSlack(datasetBytes(storage.IncusDataset+"/containers/"+runtime.Name))
			continue
		}
		if fingerprint, size := imageBytes(runtime.Name); !images[fingerprint] {
			images[fingerprint] = fingerprint != ""
			need += 3 * size
		}
	}
	if free >= need {
		return nil
	}
	return fmt.Errorf("not enough free space on Data for this backup (it needs about %s, %s are free): free some space first",
		gigabytes(need, true), gigabytes(free, false))
}

// gigabytes rounds need up and free down (roundUp), so a refusal never reads as needing what is free.
func gigabytes(bytes uint64, roundUp bool) string {
	tenths := float64(bytes) / float64(1<<30) * 10
	if roundUp {
		tenths = math.Ceil(tenths)
	} else {
		tenths = math.Floor(tenths)
	}
	return fmt.Sprintf("%.1f GB", tenths/10)
}

// folderBytes is the size of the regular files under root and what they take on disk (0 when it can't be read).
func folderBytes(root string) (size, onDisk uint64) {
	_ = filepath.WalkDir(root, func(_ string, entry fs.DirEntry, err error) error {
		if err != nil {
			return nil // a file that went or can't be read counts as none
		}
		if entry.Type().IsRegular() {
			if info, err := entry.Info(); err == nil {
				size += uint64(info.Size())
				if stat, ok := info.Sys().(*syscall.Stat_t); ok {
					onDisk += uint64(stat.Blocks) * 512
				}
			}
		}
		return nil
	})
	return size, onDisk
}

// zfsReferenced is what a dataset's data takes on disk, after compression (0 when it can't be read).
func zfsReferenced(dataset string) uint64 {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "zfs", "get", "-Hp", "-o", "value", "referenced", dataset).Output()
	if err != nil {
		return 0
	}
	value, err := strconv.ParseUint(strings.TrimSpace(string(out)), 10, 64)
	if err != nil {
		return 0
	}
	return value
}

// incusVolumeUsed is what a custom volume on another Incus pool takes on disk (0 when it can't be read). On ZFS it is
// what its dataset holds now: Incus's own number counts the volume's snapshots in (Drive's older versions), which the
// export leaves out.
func incusVolumeUsed(volume IncusVolumeRef) uint64 {
	var pool struct {
		Driver string            `json:"driver"`
		Config map[string]string `json:"config"`
	}
	if roomQuery("/1.0/storage-pools/"+volume.Pool, &pool) && pool.Driver == "zfs" && pool.Config["zfs.pool_name"] != "" {
		if held := datasetBytes(pool.Config["zfs.pool_name"] + "/custom/default_" + volume.Name); held > 0 {
			return held
		}
	}
	var state struct {
		Usage *struct {
			Used uint64 `json:"used"`
		} `json:"usage"`
	}
	if !roomQuery("/1.0/storage-pools/"+volume.Pool+"/volumes/custom/"+volume.Name+"/state", &state) || state.Usage == nil {
		return 0
	}
	return state.Usage.Used
}

// incusRuntimeImage is the image an OCI app runs and its size as Incus stores it, what the backup exports ("", 0 when
// it can't be read).
func incusRuntimeImage(runtime string) (string, uint64) {
	var instance struct {
		Config map[string]string `json:"config"`
	}
	if !roomQuery("/1.0/instances/"+runtime, &instance) {
		return "", 0
	}
	fingerprint := instance.Config["volatile.base_image"]
	if !imageFingerprintPattern.MatchString(fingerprint) {
		return "", 0
	}
	var image struct {
		Size uint64 `json:"size"`
	}
	if !roomQuery("/1.0/images/"+fingerprint, &image) {
		return "", 0
	}
	return fingerprint, image.Size
}

// queryRoom reads an Incus API path for the room check, within 10 seconds.
func queryRoom(path string, into any) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	absent, err := incusQuery(ctx, path, into)
	return err == nil && !absent
}

package driveversions

import (
	"context"
	"fmt"
	"os/exec"
	"sort"
	"strconv"
	"strings"
	"time"
)

// SnapshotUseSchema names the answer of GET /api/appliance/storage/snapshot-use (contracts/spine-cp/snapshot-use.json).
const SnapshotUseSchema = "youeye.snapshot-use.v1"

// SnapshotUse is how much room each custom volume's snapshots take (ZFS usedbysnapshots: what deleting all of them
// would free). Incus's volume state does not report it.
type SnapshotUse struct {
	Schema  string              `json:"schema"`
	ReadAt  string              `json:"read_at"`
	Volumes []VolumeSnapshotUse `json:"volumes"`
	// Problems are pools that could not be read (their volumes are left out).
	Problems []string `json:"problems,omitempty"`
}

// VolumeSnapshotUse is one custom volume.
type VolumeSnapshotUse struct {
	Pool          string `json:"pool"`
	Volume        string `json:"volume"`
	SnapshotBytes uint64 `json:"snapshot_bytes"`
}

// ZFSList runs `zfs list -Hp -o name,usedbysnapshots -d 1 <dataset>` (tests replace it).
type ZFSList func(ctx context.Context, dataset string) (string, error)

// LiveZFSList is the box's zfs.
func LiveZFSList(ctx context.Context, dataset string) (string, error) {
	out, err := exec.CommandContext(ctx, "zfs", "list", "-Hp", "-o", "name,usedbysnapshots", "-d", "1", dataset).CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("zfs list %s: %v: %s", dataset, err, strings.TrimSpace(string(out)))
	}
	return string(out), nil
}

// ReadSnapshotUse reads every ZFS pool's custom volumes (only them: no containers, images or the pool itself).
func (h Host) ReadSnapshotUse(ctx context.Context, list ZFSList) SnapshotUse {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	use := SnapshotUse{Schema: SnapshotUseSchema, ReadAt: h.Now().UTC().Format(time.RFC3339), Volumes: []VolumeSnapshotUse{}}
	var pools []string
	if _, err := h.Query(ctx, "/1.0/storage-pools", &pools); err != nil {
		use.Problems = append(use.Problems, err.Error())
		return use
	}
	for _, url := range pools {
		name := url[strings.LastIndex(url, "/")+1:]
		if !poolPattern.MatchString(name) {
			continue
		}
		var pool incusPool
		if absent, err := h.Query(ctx, "/1.0/storage-pools/"+name, &pool); err != nil || absent {
			if err != nil {
				use.Problems = append(use.Problems, err.Error())
			}
			continue
		}
		if pool.Driver != "zfs" {
			continue
		}
		dataset := pool.Config["zfs.pool_name"]
		if dataset == "" {
			dataset = pool.Config["source"]
		}
		if dataset == "" {
			continue
		}
		out, err := list(ctx, dataset+"/custom")
		if err != nil {
			use.Problems = append(use.Problems, err.Error())
			continue
		}
		volumes, err := parseSnapshotUse(out, dataset+"/custom/", name)
		if err != nil {
			use.Problems = append(use.Problems, err.Error())
			continue
		}
		use.Volumes = append(use.Volumes, volumes...)
	}
	sort.Slice(use.Volumes, func(i, j int) bool {
		return use.Volumes[i].Pool+"/"+use.Volumes[i].Volume < use.Volumes[j].Pool+"/"+use.Volumes[j].Volume
	})
	return use
}

// parseSnapshotUse reads `zfs list -Hp -o name,usedbysnapshots` lines: the custom volumes of the default project
// (<prefix>default_<volume>); the parent dataset and anything else are left out.
func parseSnapshotUse(out, prefix, pool string) ([]VolumeSnapshotUse, error) {
	var found []VolumeSnapshotUse
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		fields := strings.Split(line, "\t")
		if len(fields) != 2 {
			return nil, fmt.Errorf("zfs list answered %q", line)
		}
		rest, ok := strings.CutPrefix(fields[0], prefix)
		if !ok || strings.Contains(rest, "/") {
			continue
		}
		volume, ok := strings.CutPrefix(rest, "default_")
		if !ok || volume == "" {
			continue
		}
		bytes, err := strconv.ParseUint(fields[1], 10, 64)
		if err != nil {
			return nil, fmt.Errorf("zfs list usedbysnapshots %q: %w", fields[1], err)
		}
		found = append(found, VolumeSnapshotUse{Pool: pool, Volume: volume, SnapshotBytes: bytes})
	}
	return found, nil
}

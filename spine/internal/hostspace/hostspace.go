// Package hostspace reads how much room the box's own file systems have left: State (YE-STATE, mounted at
// /var/lib/youeye-state: journals, Spine's binaries and backups, the boot images' backups, /var/log), the running
// System image (/, read-only and as full as its build made it) and Data (the ZFS pool on YE-DATA: apps, their data,
// the containers). Spine serves it at GET /api/appliance/space (contracts/spine-cp/host-space.json); the Control
// Panel's Health warns from it. Read-only: statfs and one `zfs list`.
package hostspace

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/appliance"
	"github.com/youeye-platform/YouEye/spine/internal/storage"
)

// Schema names the report's format (v1: only optional fields are ever added).
const Schema = "youeye.host-space.v1"

const (
	AreaState  = "state"
	AreaSystem = "system"
	AreaData   = "data"
)

// Area is one file system's room. The three numbers are df's: total_bytes is Size, used_bytes Used and
// available_bytes Avail (what an ordinary process may still write). free_bytes is every free block, the reserve that
// only root may use included: Spine and the journal write State as root, so State's room is free_bytes. For Data
// (ZFS) used is the pool's whole use, total is used plus available, and free equals available, as `zfs list` shows.
type Area struct {
	Name           string `json:"name"`
	Path           string `json:"path"`
	TotalBytes     uint64 `json:"total_bytes"`
	UsedBytes      uint64 `json:"used_bytes"`
	FreeBytes      uint64 `json:"free_bytes"`
	AvailableBytes uint64 `json:"available_bytes"`
	// Error says why this area could not be read; its numbers are zero then.
	Error string `json:"error,omitempty"`
}

// Report is the whole answer: always the three areas, in this order.
type Report struct {
	Schema string `json:"schema"`
	ReadAt string `json:"read_at"`
	Areas  []Area `json:"areas"`
}

// Host is how the areas are read (tests replace each part).
type Host struct {
	StatePath  string
	SystemPath string
	Pool       string
	// Statfs reads a file system's numbers.
	Statfs func(path string, buf *syscall.Statfs_t) error
	// Stat answers the device a path is on, to tell a mount point from a plain folder.
	Device func(path string) (uint64, error)
	// ZFS runs `zfs list -Hp -o used,available <pool>` and returns its output.
	ZFS func(ctx context.Context, pool string) (string, error)
}

// Live is the running box.
func Live() Host {
	return Host{
		StatePath:  appliance.StateMountpoint,
		SystemPath: "/",
		Pool:       storage.PoolName,
		Statfs:     syscall.Statfs,
		Device: func(path string) (uint64, error) {
			var st syscall.Stat_t
			if err := syscall.Stat(path, &st); err != nil {
				return 0, err
			}
			return uint64(st.Dev), nil
		},
		ZFS: func(ctx context.Context, pool string) (string, error) {
			out, err := exec.CommandContext(ctx, "zfs", "list", "-Hp", "-o", "used,available", pool).CombinedOutput()
			if err != nil {
				return "", fmt.Errorf("zfs list %s: %v: %s", pool, err, strings.TrimSpace(string(out)))
			}
			return string(out), nil
		},
	}
}

// Read reads the three areas. An area it can't read carries an error and zeros; the others are still read.
func (h Host) Read(ctx context.Context, now time.Time) Report {
	report := Report{Schema: Schema, ReadAt: now.UTC().Format(time.RFC3339)}
	state := h.statfsArea(AreaState, h.StatePath)
	if state.Error == "" {
		// A box without a State partition (a mutable host) has a plain folder there, on the root's file system:
		// its numbers would be the root's, not State's.
		if mounted, err := h.isMountPoint(h.StatePath); err != nil {
			state = Area{Name: AreaState, Path: h.StatePath, Error: err.Error()}
		} else if !mounted {
			state = Area{Name: AreaState, Path: h.StatePath, Error: "not a mounted file system"}
		}
	}
	report.Areas = append(report.Areas, state, h.statfsArea(AreaSystem, h.SystemPath), h.zfsArea(ctx))
	return report
}

func (h Host) statfsArea(name, path string) Area {
	area := Area{Name: name, Path: path}
	var buf syscall.Statfs_t
	if err := h.Statfs(path, &buf); err != nil {
		area.Error = err.Error()
		return area
	}
	size := uint64(buf.Bsize)
	if buf.Frsize > 0 {
		size = uint64(buf.Frsize)
	}
	if size == 0 || buf.Blocks == 0 || buf.Bfree > buf.Blocks || buf.Bavail > buf.Bfree {
		area.Error = "the file system reported no usable size"
		return area
	}
	area.TotalBytes = buf.Blocks * size
	area.FreeBytes = buf.Bfree * size
	area.AvailableBytes = buf.Bavail * size
	area.UsedBytes = area.TotalBytes - area.FreeBytes
	return area
}

func (h Host) isMountPoint(path string) (bool, error) {
	clean := filepath.Clean(path)
	parent := filepath.Dir(clean)
	if parent == clean {
		return true, nil
	}
	own, err := h.Device(clean)
	if err != nil {
		return false, err
	}
	above, err := h.Device(parent)
	if err != nil {
		return false, err
	}
	return own != above, nil
}

func (h Host) zfsArea(ctx context.Context) Area {
	area := Area{Name: AreaData, Path: h.Pool}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	out, err := h.ZFS(ctx, h.Pool)
	if err != nil {
		area.Error = err.Error()
		return area
	}
	used, available, err := parseZFSList(out)
	if err != nil {
		area.Error = err.Error()
		return area
	}
	area.UsedBytes = used
	area.FreeBytes = available
	area.AvailableBytes = available
	area.TotalBytes = used + available
	return area
}

// parseZFSList reads one line of `zfs list -Hp -o used,available`.
func parseZFSList(out string) (used, available uint64, err error) {
	lines := strings.Split(strings.TrimSpace(out), "\n")
	if len(lines) != 1 {
		return 0, 0, errors.New("zfs list answered no single line")
	}
	fields := strings.Fields(lines[0])
	if len(fields) != 2 {
		return 0, 0, fmt.Errorf("zfs list answered %q", lines[0])
	}
	if used, err = strconv.ParseUint(fields[0], 10, 64); err != nil {
		return 0, 0, fmt.Errorf("zfs list used %q: %w", fields[0], err)
	}
	if available, err = strconv.ParseUint(fields[1], 10, 64); err != nil {
		return 0, 0, fmt.Errorf("zfs list available %q: %w", fields[1], err)
	}
	if used+available == 0 {
		return 0, 0, errors.New("zfs list reported no size")
	}
	return used, available, nil
}

// Find returns the named area when it was read.
func (r Report) Find(name string) (Area, bool) {
	for _, area := range r.Areas {
		if area.Name == name && area.Error == "" {
			return area, true
		}
	}
	return Area{}, false
}

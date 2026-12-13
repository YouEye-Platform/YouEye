package storage

import (
	"context"
	"os/exec"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

// OutsideReserve is how much of free (what statfs gives at path) YouEye's own staging may use: a System update's
// downloads and checkpoints, a backup's copies, a restore's unpacked archive, an image load's work files. On the
// YouEye pool it is never more than the pool's root dataset has available, which leaves out every unused
// reservation: the system reserve on default/data and default/incus-state. statfs of a dataset with a reservation
// counts its unused part as free, so staging checked against it alone could pass, use up the reserve and then fail,
// leaving the box as full as the reserve is there to prevent. Off the pool, or when ZFS can't be asked, free stands.
func OutsideReserve(path string, free uint64) uint64 {
	free, _ = OutsideReserveOnPool(path, free)
	return free
}

// OutsideReserveOnPool is OutsideReserve, and whether path is on the YouEye pool: two paths on it draw on the same
// space, whatever dataset holds each.
func OutsideReserveOnPool(path string, free uint64) (uint64, bool) {
	onPool, rootAvailable, err := poolRootAvailable(path)
	if err != nil || !onPool {
		return free, false
	}
	return min(free, rootAvailable), true
}

// poolRootAvailable says whether path is on the YouEye pool and what the pool's root dataset has available.
var poolRootAvailable = func(path string) (bool, uint64, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	// zfs get takes a path for the dataset that holds it, and exits 1 for a path on another filesystem or one that
	// does not exist.
	out, err := exec.CommandContext(ctx, "zfs", "get", "-Hp", "-o", "name,value", "available", "--", path, PoolName).Output()
	if err != nil {
		return false, 0, err
	}
	return parsePoolRootAvailable(string(out))
}

// parsePoolRootAvailable reads `zfs get -Hp -o name,value available <path> default`. zfs prints the datasets sorted
// by name, each once: "default" and the one that holds path, or only "default" when that holds it.
func parsePoolRootAvailable(out string) (bool, uint64, error) {
	holder, rootValue, rootSeen := "", "", false
	lines := strings.Split(strings.TrimSpace(out), "\n")
	if len(lines) > 2 {
		return false, 0, errUnexpectedZFSOutput(out)
	}
	for _, line := range lines {
		name, value, ok := strings.Cut(line, "\t")
		if !ok {
			return false, 0, errUnexpectedZFSOutput(out)
		}
		if name == PoolName {
			rootValue, rootSeen = value, true
		} else {
			holder = name
		}
	}
	if !rootSeen {
		return false, 0, errUnexpectedZFSOutput(out)
	}
	if holder != "" && !strings.HasPrefix(holder, PoolName+"/") {
		return false, 0, nil
	}
	available, err := strconv.ParseUint(strings.TrimSpace(rootValue), 10, 64)
	if err != nil {
		return false, 0, errUnexpectedZFSOutput(out)
	}
	return true, available, nil
}

type errUnexpectedZFSOutput string

func (e errUnexpectedZFSOutput) Error() string {
	return "unexpected zfs get output: " + strings.TrimSpace(string(e))
}

// reserveSettler is Spine's system reserve job (SetReserveSettler); nil in a process that does not run it.
var reserveSettler atomic.Pointer[func(context.Context)]

// SetReserveSettler registers what SettleReserve runs.
func SetReserveSettler(settle func(context.Context)) { reserveSettler.Store(&settle) }

// SettleReserve brings the system reserve to what its datasets use now, before a check measures the space free
// outside it. Between its one-minute ticks a reservation can still hold the room of staging that was just deleted
// (one app's backup copies, a database dump): measured then, free space would be short by that much and a check
// would refuse staging that fits. Called before statfs, so both see the settled reserve.
func SettleReserve() {
	settle := reserveSettler.Load()
	if settle == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	(*settle)(ctx)
}

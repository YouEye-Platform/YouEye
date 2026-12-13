package cmd

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"testing"
)

const (
	gib = int64(1) << 30
	mib = int64(1) << 20
)

func TestReserveHeadroom(t *testing.T) {
	data, state := systemReserveTargets[0], systemReserveTargets[1]
	for _, c := range []struct {
		pool, data, state int64
	}{
		{pool: 20 * gib, data: 1 * gib, state: 20 * gib / 100}, // small pool: 5 % and 1 %
		{pool: 100 * gib, data: 2 * gib, state: 512 * mib},     // capped
		{pool: 4000 * gib, data: 2 * gib, state: 512 * mib},
	} {
		if got := data.headroom(c.pool); got != c.data {
			t.Errorf("data headroom on %d: %d, want %d", c.pool, got, c.data)
		}
		if got := state.headroom(c.pool); got != c.state {
			t.Errorf("state headroom on %d: %d, want %d", c.pool, got, c.state)
		}
	}
}

func TestPlanReserve(t *testing.T) {
	headroom := 2 * gib
	for _, c := range []struct {
		name  string
		read  reserveRead
		set   bool
		value int64
		note  string
	}{
		{name: "none yet", read: reserveRead{used: gib, available: 30 * gib}, set: true, value: 3 * gib},
		{name: "ours, close enough", read: reserveRead{used: gib, available: 30 * gib, reservation: 3*gib + 100*mib, marked: "1"}},
		{name: "ours, grown", read: reserveRead{used: 2 * gib, available: 30 * gib, reservation: 3 * gib, marked: "1"}, set: true, value: 4 * gib},
		{name: "ours, shrunk", read: reserveRead{used: gib / 2, available: 30 * gib, reservation: 4 * gib, marked: "1"}, set: true, value: gib/2 + 2*gib},
		{name: "someone else's", read: reserveRead{used: gib, available: 30 * gib, reservation: 10 * gib}, note: "did not set"},
		{name: "the pool can't give it", read: reserveRead{used: gib, available: gib}, note: "can't give"},
		{name: "ours, the pool can't give more", read: reserveRead{used: 3 * gib, available: gib / 2, reservation: 3 * gib, marked: "1"}, note: "stays as it is"},
	} {
		t.Run(c.name, func(t *testing.T) {
			got := planReserve(c.read, headroom)
			if got.set != c.set || got.value != c.value || (c.note == "") != (got.note == "") || !strings.Contains(got.note, c.note) {
				t.Fatalf("got %+v, want set=%v value=%d note~%q", got, c.set, c.value, c.note)
			}
		})
	}
}

type fakeReserveZFS struct {
	reads     map[string]reserveRead
	sets      []string
	logs      []string
	fail      error
	roots     []string
	leftovers []string
	released  []string
}

func (f *fakeReserveZFS) deps() systemReserveDeps {
	return systemReserveDeps{
		poolSize: func(context.Context) (int64, error) { return 100 * gib, nil },
		read: func(_ context.Context, dataset string) (reserveRead, error) {
			read, ok := f.reads[dataset]
			if !ok {
				return reserveRead{}, errors.New("dataset does not exist")
			}
			return read, nil
		},
		set: func(_ context.Context, dataset string, value int64) error {
			if f.fail != nil {
				return f.fail
			}
			f.sets = append(f.sets, fmt.Sprintf("%s=%d", dataset, value))
			read := f.reads[dataset]
			read.reservation, read.marked = value, fmt.Sprint(value)
			f.reads[dataset] = read
			return nil
		},
		coreRoots: func(context.Context) ([]string, error) { return f.roots, nil },
		leftovers: func(context.Context) ([]string, error) { return f.leftovers, nil },
		release: func(_ context.Context, dataset string) error {
			f.released = append(f.released, dataset)
			f.leftovers = nil
			return nil
		},
		logf: func(_ slog.Level, format string, args ...any) { f.logs = append(f.logs, fmt.Sprintf(format, args...)) },
	}
}

func TestCoreRootReserve(t *testing.T) {
	for dataset, want := range map[string]bool{
		"default/incus/containers/youeye-pointer":       true,
		"default/incus/containers/youeye-control":       true,
		"default/incus/containers/app-qbittorrent":      false,
		"default/incus/containers":                      false,
		"default/incus/containers/youeye-x/nested":      false,
		"default/incus/deleted/containers/youeye-ui":    false,
		"default/incus/virtual-machines/youeye-control": false,
	} {
		if isCoreRoot(dataset) != want {
			t.Errorf("isCoreRoot(%q) = %v", dataset, !want)
		}
	}
	if got := coreRootReserve.headroom(100 * gib); got != 64*mib {
		t.Errorf("core root headroom on 100 GiB: %d", got)
	}
	if got := coreRootReserve.headroom(4 * gib); got != 4*gib/100 {
		t.Errorf("core root headroom on 4 GiB: %d", got)
	}
	out := "default/incus/deleted\t-\ndefault/incus/deleted/containers/youeye-ui\tlocal\ndefault/incus/deleted/images/x\tinherited from default/incus/deleted\n"
	if got := markedLeftovers(out); len(got) != 1 || got[0] != "default/incus/deleted/containers/youeye-ui" {
		t.Errorf("leftovers %q", got)
	}

	// A tick keeps a reserve on each core root (never an app's), and releases a marked one Incus kept as deleted.
	zfs := &fakeReserveZFS{reads: map[string]reserveRead{
		"default/data":                             {used: gib, available: 50 * gib, reservation: 3 * gib, marked: "1"},
		"default/incus-state":                      {used: 600 * mib, available: 50 * gib, reservation: 600*mib + 512*mib, marked: "1"},
		"default/incus/containers/youeye-pointer":  {used: mib, available: 50 * gib},
		"default/incus/containers/app-qbittorrent": {used: gib, available: 50 * gib},
	}, roots: []string{"default/incus/containers/youeye-pointer", "default/incus/containers/app-qbittorrent"},
		leftovers: []string{"default/incus/deleted/containers/youeye-ui"}}
	job := &systemReserveJob{deps: zfs.deps()}
	job.tick(context.Background())
	if strings.Join(zfs.sets, " ") != fmt.Sprintf("default/incus/containers/youeye-pointer=%d", mib+64*mib) {
		t.Fatalf("sets %v", zfs.sets)
	}
	if strings.Join(zfs.released, " ") != "default/incus/deleted/containers/youeye-ui" {
		t.Fatalf("released %v", zfs.released)
	}
	states := systemReserveStates(context.Background(), zfs.deps())
	if len(states) != 3 || states[2].Dataset != "default/incus/containers/youeye-pointer" || !states[2].Managed {
		t.Fatalf("states %+v", states)
	}
}

func TestSystemReserveTick(t *testing.T) {
	zfs := &fakeReserveZFS{reads: map[string]reserveRead{
		"default/data":        {used: gib, available: 50 * gib},
		"default/incus-state": {used: 600 * mib, available: 50 * gib, reservation: 5 * gib}, // not Spine's
	}}
	job := &systemReserveJob{deps: zfs.deps()}
	job.tick(context.Background())
	job.tick(context.Background())
	if strings.Join(zfs.sets, " ") != fmt.Sprintf("default/data=%d", 3*gib) {
		t.Fatalf("sets %v", zfs.sets)
	}
	// Each condition is logged once: the reserve set, and the reservation left alone.
	if len(zfs.logs) != 2 || !strings.Contains(zfs.logs[0], "default/data: kept at") || !strings.Contains(zfs.logs[1], "did not set") {
		t.Fatalf("logs %q", zfs.logs)
	}
	// Data grows past the slack: raised, without another log line.
	read := zfs.reads["default/data"]
	read.used = 2 * gib
	zfs.reads["default/data"] = read
	job.tick(context.Background())
	if len(zfs.sets) != 2 || zfs.sets[1] != fmt.Sprintf("default/data=%d", 4*gib) || len(zfs.logs) != 2 {
		t.Fatalf("sets %v logs %q", zfs.sets, zfs.logs)
	}
	// A set that fails is logged once.
	read.used = 3 * gib
	zfs.reads["default/data"] = read
	zfs.fail = errors.New("out of space")
	job.tick(context.Background())
	job.tick(context.Background())
	if len(zfs.logs) != 3 || !strings.Contains(zfs.logs[2], "not set: out of space") {
		t.Fatalf("logs %q", zfs.logs)
	}
	states := systemReserveStates(context.Background(), zfs.deps())
	if len(states) != 2 || !states[0].Managed || states[0].Target != 5*gib || states[1].Managed || states[1].Note == "" {
		t.Fatalf("states %+v", states)
	}
}

func TestSystemReserveSettle(t *testing.T) {
	// A backup's copies were deleted a moment ago: default/data's reservation is still 400 MiB above used + headroom,
	// within the slack, so a tick leaves it; a check's settle lowers it to the target exactly.
	zfs := &fakeReserveZFS{reads: map[string]reserveRead{
		"default/data":        {used: gib, available: 50 * gib, reservation: 3*gib + 400*mib, marked: "1"},
		"default/incus-state": {used: 600 * mib, available: 50 * gib, reservation: 600*mib + 512*mib, marked: "1"},
		// Someone else's reservation above the target stays as it is.
		"default/incus/containers/youeye-ui": {used: mib, available: 50 * gib, reservation: gib},
	}, roots: []string{"default/incus/containers/youeye-ui", "default/incus/containers/youeye-pointer"}}
	job := &systemReserveJob{deps: zfs.deps()}
	job.tick(context.Background())
	if len(zfs.sets) != 0 {
		t.Fatalf("tick sets %v", zfs.sets)
	}
	job.settle(context.Background())
	if strings.Join(zfs.sets, " ") != fmt.Sprintf("default/data=%d", 3*gib) {
		t.Fatalf("settle sets %v", zfs.sets)
	}
	// youeye-pointer was listed but is gone by the read (Incus replaced it): no warning; only the reservation left
	// alone on youeye-ui is logged.
	for _, line := range zfs.logs {
		if strings.Contains(line, "youeye-pointer") {
			t.Fatalf("logs %q", zfs.logs)
		}
	}
	if len(zfs.logs) != 1 || !strings.Contains(zfs.logs[0], "youeye-ui: a reservation YouEye did not set") {
		t.Fatalf("logs %q", zfs.logs)
	}
	// youeye-ui goes: what was noted for it is forgotten, so a new youeye-ui is logged afresh.
	zfs.roots = nil
	job.tick(context.Background())
	if _, ok := job.noted["default/incus/containers/youeye-ui"]; ok {
		t.Fatalf("noted %v", job.noted)
	}
}

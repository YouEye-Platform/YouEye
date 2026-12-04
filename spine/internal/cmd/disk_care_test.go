package cmd

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/diskhealth"
	"github.com/youeye-platform/YouEye/spine/internal/storage"
)

// The pool fixtures are recorded `zpool status -j --json-int -t default` outputs (spine/internal/storage/testdata).
func diskCareFixture(t *testing.T, name string) storage.PoolStatus {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "storage", "testdata", "zpool-status", name+".json"))
	if err != nil {
		t.Fatal(err)
	}
	p, err := storage.ParsePoolStatus(data, "default")
	if err != nil {
		t.Fatal(err)
	}
	return p
}

var (
	berlin, _ = time.LoadLocation("Europe/Berlin")
	// The fixtures were recorded at 2026-12-03 00:56 UTC (01:56 in Berlin).
	diskCareClock = time.Unix(1796259370, 0).UTC()
	idleGuards    = diskCareGuards{systemIdle: true}
)

func at(t *testing.T, value string, location *time.Location) time.Time {
	t.Helper()
	v, err := time.ParseInLocation("2006-01-02 15:04", value, location)
	if err != nil {
		t.Fatal(err)
	}
	return v
}

func TestPlanDiskCareWindowAndGuards(t *testing.T) {
	never := diskCareFixture(t, "never-scrubbed")
	for _, tc := range []struct {
		name     string
		now      time.Time
		location *time.Location
		guards   diskCareGuards
		next     string
		held     string
	}{
		{"01:30 box time", at(t, "2026-12-04 01:30", berlin), berlin, idleGuards, "trim", ""},
		{"00:59 box time", at(t, "2026-12-04 00:59", berlin), berlin, idleGuards, "trim", diskCareHeldWindow},
		{"06:00 box time", at(t, "2026-12-04 06:00", berlin), berlin, idleGuards, "trim", diskCareHeldWindow},
		{"05:59 box time", at(t, "2026-12-04 05:59", berlin), berlin, idleGuards, "trim", ""},
		// 23:30 UTC is 00:30 in Berlin (outside), 02:30 UTC the next day is 03:30 (inside): the window is box time.
		{"before midnight UTC", at(t, "2026-12-03 23:30", time.UTC), berlin, idleGuards, "trim", diskCareHeldWindow},
		{"across midnight", at(t, "2026-12-04 00:30", time.UTC), berlin, idleGuards, "trim", ""},
		{"no zone set: UTC", at(t, "2026-12-04 01:30", time.UTC), time.UTC, idleGuards, "trim", ""},
		{"System request unfinished", at(t, "2026-12-04 02:00", berlin), berlin, diskCareGuards{}, "trim", diskCareHeldSystemUpdate},
		{"not installed", at(t, "2026-12-04 02:00", berlin), berlin, diskCareGuards{installed: errors.New("native core operation requires root")}, "trim", diskCareHeldNotInstalled},
	} {
		plan := planDiskCare(never, tc.now, tc.location, tc.guards)
		if plan.Next != tc.next || plan.Held != tc.held {
			t.Errorf("%s: next %q held %q, want %q %q", tc.name, plan.Next, plan.Held, tc.next, tc.held)
		}
	}
	outside := planDiskCare(never, at(t, "2026-12-04 12:00", berlin), berlin, idleGuards)
	if outside.InWindow || outside.NextWindow != "2026-12-05T01:00:00+01:00" || outside.Window != "01:00–06:00 Europe/Berlin" {
		t.Fatalf("outside %+v", outside)
	}
}

func TestPlanDiskCareOrderAndRunning(t *testing.T) {
	night := at(t, "2026-12-04 02:00", berlin)
	for _, tc := range []struct {
		fixture string
		now     time.Time
		next    string
		running string
		held    string
	}{
		// TRIM first (minutes), then the scrub.
		{"never-scrubbed", night, "trim", "", ""},
		{"trim-complete", night, "", "", ""},
		{"scrub-finished", night, "trim", "", ""},
		{"trim-3-days", night, "", "", ""},
		{"trim-running", night, "", "trim", ""},
		// A scrub running and the TRIM due: one at a time.
		{"scrub-running", night, "trim", "scrub", diskCareHeldRunning},
		{"scrub-paused", night, "trim", "", ""},
		{"trim-unsupported", night, "scrub", "", ""},
		{"trim-complete", diskCareClock.Add(8*24*time.Hour + 12*time.Hour), "trim", "", diskCareHeldWindow},
		{"trim-complete", at(t, "2027-01-03 02:00", berlin), "trim", "", ""},
	} {
		plan := planDiskCare(diskCareFixture(t, tc.fixture), tc.now, berlin, idleGuards)
		if plan.Next != tc.next || plan.Running != tc.running || plan.Held != tc.held {
			t.Errorf("%s at %s: next %q running %q held %q, want %q %q %q", tc.fixture, tc.now, plan.Next, plan.Running, plan.Held, tc.next, tc.running, tc.held)
		}
	}
	// The scrub follows once the TRIM is done.
	trimmed := diskCareFixture(t, "trim-3-days")
	trimmed.Scan = nil
	if plan := planDiskCare(trimmed, night, berlin, idleGuards); plan.Next != "scrub" || plan.Held != "" {
		t.Fatalf("after the TRIM: %+v", plan)
	}
}

type fakeDiskCare struct {
	t        *testing.T
	now      time.Time
	statuses []storage.PoolStatus // returned in turn; the last one repeats
	guards   diskCareGuards
	started  []string
	startErr error
	logs     []string
	stored   []diskhealth.Report
	level    string
}

func (f *fakeDiskCare) deps() diskCareDeps {
	return diskCareDeps{
		now:      func() time.Time { return f.now },
		location: func() *time.Location { return berlin },
		poolStatus: func(context.Context) (storage.PoolStatus, error) {
			if len(f.statuses) == 0 {
				return storage.PoolStatus{}, errors.New("zpool status default: exit status 1 (cannot open 'default': no such pool)")
			}
			s := f.statuses[0]
			if len(f.statuses) > 1 {
				f.statuses = f.statuses[1:]
			}
			return s, nil
		},
		marked: func() bool { return true },
		guards: func() diskCareGuards { return f.guards },
		start: func(_ context.Context, op string) error {
			if f.startErr != nil {
				return f.startErr
			}
			f.started = append(f.started, op)
			return nil
		},
		health: func(_ context.Context, p storage.PoolStatus, now time.Time) diskhealth.Report {
			r := diskhealth.Report{Pool: diskhealth.PoolReport(p, now), Level: f.level}
			if r.Level == "" {
				r.Level = r.Pool.Level
			}
			return r
		},
		store: func(r diskhealth.Report) { f.stored = append(f.stored, r) },
		logf: func(level slog.Level, format string, args ...any) {
			f.logs = append(f.logs, level.String()+" "+fmt.Sprintf(format, args...))
		},
	}
}

func TestDiskCareTickStartsOnceAndLogs(t *testing.T) {
	f := &fakeDiskCare{t: t, now: at(t, "2026-12-04 02:00", berlin), guards: idleGuards,
		statuses: []storage.PoolStatus{diskCareFixture(t, "never-scrubbed"), diskCareFixture(t, "trim-running")}}
	job := &diskCareJob{deps: f.deps()}
	job.tick(context.Background())
	if strings.Join(f.started, ",") != "trim" || len(f.stored) != 1 || f.stored[0].Pool.Trim.State != "running" {
		t.Fatalf("started %v stored %+v", f.started, f.stored)
	}
	if len(f.logs) != 1 || !strings.Contains(f.logs[0], "started the weekly TRIM of pool default (never done on this pool)") {
		t.Fatalf("logs %q", f.logs)
	}
	// The next hour: the TRIM completed (logged once), the scrub starts.
	f.logs, f.started = nil, nil
	f.statuses = []storage.PoolStatus{diskCareFixture(t, "trim-complete")}
	scrubbing := diskCareFixture(t, "trim-complete")
	scrubbing.Scan = &storage.PoolScan{Function: "SCRUB", State: "SCANNING", StartedAt: f.now}
	f.statuses[0].Scan = nil
	f.statuses = append(f.statuses, scrubbing)
	f.now = f.now.Add(time.Hour)
	job.tick(context.Background())
	if strings.Join(f.started, ",") != "scrub" || len(f.logs) != 2 || !strings.Contains(f.logs[0], "the TRIM of pool default completed") || !strings.Contains(f.logs[1], "started the monthly scrub") {
		t.Fatalf("started %v logs %q", f.started, f.logs)
	}
	// The scrub finished: logged once with its result, nothing started.
	f.logs, f.started = nil, nil
	f.statuses = []storage.PoolStatus{diskCareFixture(t, "trim-complete")}
	f.now = f.now.Add(time.Hour)
	job.tick(context.Background())
	job.tick(context.Background())
	if len(f.started) != 0 || len(f.logs) != 1 || !strings.Contains(f.logs[0], "the scrub of pool default finished in 2s: 0 bytes repaired, 0 errors not repaired") {
		t.Fatalf("started %v logs %q", f.started, f.logs)
	}
}

func TestDiskCareTickAfterRestartStartsNothingDone(t *testing.T) {
	// A restarted API service sees the scrub and TRIM it ran earlier as done: nothing starts, nothing is logged.
	f := &fakeDiskCare{t: t, now: at(t, "2026-12-03 03:00", berlin), guards: idleGuards, statuses: []storage.PoolStatus{diskCareFixture(t, "trim-complete")}}
	job := &diskCareJob{deps: f.deps()}
	job.tick(context.Background())
	if len(f.started) != 0 || len(f.logs) != 0 || len(f.stored) != 1 {
		t.Fatalf("started %v logs %q", f.started, f.logs)
	}
}

func TestDiskCareTickHeld(t *testing.T) {
	never := diskCareFixture(t, "never-scrubbed")
	for _, tc := range []struct {
		name   string
		now    time.Time
		guards diskCareGuards
	}{
		{"outside the window", at(t, "2026-12-04 12:00", berlin), idleGuards},
		{"System request unfinished", at(t, "2026-12-04 02:00", berlin), diskCareGuards{}},
		{"not installed", at(t, "2026-12-04 02:00", berlin), diskCareGuards{installed: errors.New("no")}},
	} {
		f := &fakeDiskCare{t: t, now: tc.now, guards: tc.guards, statuses: []storage.PoolStatus{never}}
		job := &diskCareJob{deps: f.deps()}
		job.tick(context.Background())
		if len(f.started) != 0 || len(f.stored) != 1 {
			t.Errorf("%s: started %v stored %d", tc.name, f.started, len(f.stored))
		}
	}
}

func TestDiskCareTickPoolErrorAndHealthLevel(t *testing.T) {
	f := &fakeDiskCare{t: t, now: at(t, "2026-12-04 12:00", berlin), guards: idleGuards}
	job := &diskCareJob{deps: f.deps()}
	job.tick(context.Background())
	job.tick(context.Background())
	if len(f.logs) != 1 || !strings.Contains(f.logs[0], "can't be read") || len(f.stored) != 2 || f.stored[1].Error == "" {
		t.Fatalf("logs %q stored %+v", f.logs, f.stored)
	}
	// The level is logged when it changes, not every hour.
	f.logs, f.statuses = nil, []storage.PoolStatus{diskCareFixture(t, "scrub-repaired")}
	f.statuses[0].Leaves[0].TrimUnsupported = true
	job.tick(context.Background())
	job.tick(context.Background())
	if len(f.logs) != 1 || !strings.HasPrefix(f.logs[0], "WARN disk health: warning (pool: the last scrub repaired 2097152 bytes") {
		t.Fatalf("logs %q", f.logs)
	}
	f.logs, f.statuses = nil, []storage.PoolStatus{diskCareFixture(t, "trim-unsupported")}
	f.statuses[0].Scan = &storage.PoolScan{Function: "SCRUB", State: "FINISHED", StartedAt: f.now.Add(-time.Hour), EndedAt: f.now}
	job.tick(context.Background())
	if len(f.logs) != 2 || !strings.HasPrefix(f.logs[1], "INFO disk health: ok") {
		t.Fatalf("back to ok: %q", f.logs)
	}
}

func TestStorageCareCLI(t *testing.T) {
	oldPoll, oldSettle := diskCareNowPoll, diskCareNowSettle
	diskCareNowPoll, diskCareNowSettle = time.Millisecond, 0
	t.Cleanup(func() { diskCareNowPoll, diskCareNowSettle = oldPoll, oldSettle })
	// Without --now: the plan, nothing started.
	f := &fakeDiskCare{t: t, now: at(t, "2026-12-04 12:00", berlin), guards: idleGuards, statuses: []storage.PoolStatus{diskCareFixture(t, "never-scrubbed")}}
	var out bytes.Buffer
	if err := runStorageCare(context.Background(), &out, false, false, f.deps()); err != nil {
		t.Fatal(err)
	}
	if len(f.started) != 0 || !strings.Contains(out.String(), "Scrub (monthly): due: never done on this pool") || !strings.Contains(out.String(), "--now starts it now") {
		t.Fatalf("out:\n%s", out.String())
	}

	// --now outside the window: the TRIM, then (once it completed) the scrub, then nothing is due.
	scrubbing := diskCareFixture(t, "trim-complete")
	scrubbing.Scan = &storage.PoolScan{Function: "SCRUB", State: "SCANNING"}
	trimmedNoScrub := diskCareFixture(t, "trim-complete")
	trimmedNoScrub.Scan = nil
	f = &fakeDiskCare{t: t, now: at(t, "2026-12-03 12:00", berlin), guards: idleGuards, statuses: []storage.PoolStatus{
		diskCareFixture(t, "never-scrubbed"), trimmedNoScrub, scrubbing, diskCareFixture(t, "trim-complete")}}
	out.Reset()
	if err := runStorageCare(context.Background(), &out, true, false, f.deps()); err != nil {
		t.Fatal(err)
	}
	if strings.Join(f.started, ",") != "trim,scrub" || !strings.Contains(out.String(), "Waiting for the scrub to finish") || !strings.Contains(out.String(), "Scrub (monthly): not due") {
		t.Fatalf("started %v out:\n%s", f.started, out.String())
	}
	if !strings.Contains(out.String(), "Done: nothing else is due.") || f.logs != nil {
		t.Fatalf("logs %v out:\n%s", f.logs, out.String())
	}

	// --now --json: stdout is one JSON answer and nothing else.
	f = &fakeDiskCare{t: t, now: at(t, "2026-12-03 12:00", berlin), guards: idleGuards, statuses: []storage.PoolStatus{
		trimmedNoScrub, scrubbing, diskCareFixture(t, "trim-complete")}}
	out.Reset()
	if err := runStorageCare(context.Background(), &out, true, true, f.deps()); err != nil {
		t.Fatal(err)
	}
	var answer struct {
		Started []string     `json:"started"`
		Plan    diskCarePlan `json:"plan"`
	}
	if err := json.Unmarshal(out.Bytes(), &answer); err != nil || strings.Join(answer.Started, ",") != "scrub" || answer.Plan.Next != "" {
		t.Fatalf("err %v answer %+v out:\n%s", err, answer, out.String())
	}
	if strings.Contains(out.String(), "0001-01-01") {
		t.Fatalf("zero times in the JSON:\n%s", out.String())
	}

	// --now during a System update: refused.
	f = &fakeDiskCare{t: t, now: at(t, "2026-12-04 12:00", berlin), statuses: []storage.PoolStatus{diskCareFixture(t, "never-scrubbed")}}
	out.Reset()
	if err := runStorageCare(context.Background(), &out, true, false, f.deps()); err == nil || len(f.started) != 0 || !strings.Contains(err.Error(), "System update") {
		t.Fatalf("err %v started %v", err, f.started)
	}
}

package cmd

import (
	"context"
	"fmt"
	"log/slog"
	"os/exec"
	"strings"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/autoupdate"
	"github.com/youeye-platform/YouEye/spine/internal/diskhealth"
	"github.com/youeye-platform/YouEye/spine/internal/logging"
	"github.com/youeye-platform/YouEye/spine/internal/storage"
)

// Disk care: the API service checks the pool every hour. It starts a scrub when the last finished one is 30 days old
// (or there was none, or one was paused or cancelled) and a TRIM when the last completed one is 7 days old (or there
// was none) and every disk supports TRIM; one at a time, only between 01:00 and 06:00 box time, never while a System
// update request is unfinished, and only on an installed appliance's marked pool. ZFS keeps the scan and TRIM state
// in the pool and resumes both after an import, so nothing is stored here; no pool property is set (autotrim stays
// off). The same tick reads the disks' health for GET /api/appliance/disk.

const (
	diskCareTick = time.Hour
	diskCarePool = storage.PoolName
)

// How often `youeye storage care --now` looks at a running scrub or TRIM, and how long it gives a new one to show.
var (
	diskCareNowPoll   = 5 * time.Second
	diskCareNowSettle = time.Second
)

// diskCareWindow is the night window, box time.
var diskCareWindow = autoupdate.Window{Start: 1 * 60, End: 6 * 60}

// Why nothing due starts now (diskCarePlan.Held).
const (
	diskCareHeldNotInstalled = "not-installed"
	diskCareHeldRunning      = "running"
	diskCareHeldSystemUpdate = "system-update"
	diskCareHeldWindow       = "outside-window"
)

type diskCarePlan struct {
	Pool      string `json:"pool"`
	State     string `json:"state"`
	CheckedAt string `json:"checked_at"`
	// Window is the night window and its zone ("01:00–06:00 Europe/Berlin").
	Window     string           `json:"window"`
	InWindow   bool             `json:"in_window"`
	NextWindow string           `json:"next_window,omitempty"`
	Scrub      storage.CareTask `json:"scrub"`
	Trim       storage.CareTask `json:"trim"`
	// Running is the scan or TRIM in progress: scrub, resilver, trim.
	Running string `json:"running,omitempty"`
	// Next is what is started now, or would be inside the window: trim (short) before scrub.
	Next string `json:"next,omitempty"`
	// Held is why Next does not start now; HeldDetail says more.
	Held       string `json:"held,omitempty"`
	HeldDetail string `json:"held_detail,omitempty"`
	// Reserve is the system reserve (system_reserve.go), listed by `youeye storage care --json` only.
	Reserve []reserveState `json:"reserve,omitempty"`
}

// diskCareGuards are the checks besides the window.
type diskCareGuards struct {
	// installed is nil on an installed appliance whose pool carries the YouEye marker.
	installed error
	// systemIdle: no System update request is unfinished and the platform is not reserved.
	systemIdle bool
}

func planDiskCare(status storage.PoolStatus, now time.Time, location *time.Location, guards diskCareGuards) diskCarePlan {
	start, _, inside := diskCareWindow.At(now, location)
	plan := diskCarePlan{
		Pool: status.Name, State: status.State, CheckedAt: now.UTC().Format(time.RFC3339),
		Window: diskCareWindow.String() + " " + location.String(), InWindow: inside,
		Scrub: status.ScrubDue(now), Trim: status.TrimDue(now),
	}
	if !inside {
		plan.NextWindow = start.Format(time.RFC3339)
	}
	switch {
	case status.Scan.Running():
		plan.Running = strings.ToLower(status.Scan.Function)
	case status.TrimRunning():
		plan.Running = "trim"
	}
	switch {
	case plan.Trim.Due:
		plan.Next = "trim"
	case plan.Scrub.Due:
		plan.Next = "scrub"
	}
	switch {
	case plan.Next == "":
	case guards.installed != nil:
		plan.Held, plan.HeldDetail = diskCareHeldNotInstalled, guards.installed.Error()
	case plan.Running != "":
		plan.Held = diskCareHeldRunning
	case !guards.systemIdle:
		plan.Held, plan.HeldDetail = diskCareHeldSystemUpdate, "a System update request is unfinished or the platform is reserved"
	case !inside:
		plan.Held = diskCareHeldWindow
	}
	return plan
}

type diskCareDeps struct {
	now        func() time.Time
	location   func() *time.Location
	poolStatus func(context.Context) (storage.PoolStatus, error)
	// marked: the YouEye pool is imported (nothing is read on a machine without one).
	marked func() bool
	guards func() diskCareGuards
	start  func(ctx context.Context, operation string) error
	health func(context.Context, storage.PoolStatus, time.Time) diskhealth.Report
	store  func(diskhealth.Report)
	logf   func(level slog.Level, format string, args ...any)
	// reserve reads the system reserve (nil: not listed).
	reserve func(context.Context) []reserveState
}

// diskCareJob is the API service's hourly disk care. Its fields remember what the previous tick saw, so the log
// says once when a scrub or TRIM finished and when the health level changed.
type diskCareJob struct {
	deps       diskCareDeps
	seeded     bool
	scrubEnded time.Time
	trimmed    time.Time
	lastErr    string
	level      string
}

func (j *diskCareJob) tick(ctx context.Context) {
	if !j.deps.marked() {
		return
	}
	now := j.deps.now()
	status, err := j.deps.poolStatus(ctx)
	if err != nil {
		if err.Error() != j.lastErr {
			j.deps.logf(slog.LevelWarn, "disk care: the pool's status can't be read: %v", err)
		}
		j.lastErr = err.Error()
		j.deps.store(diskhealth.Report{Schema: diskhealth.Schema, ReadAt: now.UTC().Format(time.RFC3339), Level: diskhealth.LevelOK,
			Error: err.Error(), Disks: []diskhealth.Disk{}, Pool: diskhealth.Pool{Name: diskCarePool, Level: diskhealth.LevelOK, Reasons: []diskhealth.Reason{}}})
		return
	}
	j.lastErr = ""
	j.noteFinished(status)
	plan := planDiskCare(status, now, j.deps.location(), j.deps.guards())
	if plan.Next != "" && plan.Held == "" {
		if err := j.deps.start(ctx, plan.Next); err != nil {
			j.deps.logf(slog.LevelWarn, "disk care: the %s of pool %s did not start: %v", diskCareName(plan.Next), status.Name, err)
		} else {
			j.deps.logf(slog.LevelInfo, "disk care: started the %s of pool %s (%s)", diskCareName(plan.Next), status.Name, diskCareWhy(plan, plan.Next))
			if again, err := j.deps.poolStatus(ctx); err == nil {
				status = again
			}
		}
	}
	report := j.deps.health(ctx, status, now)
	j.deps.store(report)
	if report.Level != j.level {
		if j.level != "" || report.Level != diskhealth.LevelOK {
			level := slog.LevelInfo
			if diskhealth.AtLeast(report.Level, diskhealth.LevelWarning) {
				level = slog.LevelWarn
			}
			j.deps.logf(level, "disk health: %s%s", report.Level, diskHealthReasons(report))
		}
		j.level = report.Level
	}
}

// noteFinished logs a scrub or TRIM that ended since the previous tick (the first tick only takes note).
func (j *diskCareJob) noteFinished(status storage.PoolStatus) {
	scan := status.LastScrub()
	if scan != nil && (scan.State == "FINISHED" || scan.State == "CANCELED") && scan.EndedAt.After(j.scrubEnded) {
		if j.seeded {
			if scan.State == "FINISHED" {
				level := slog.LevelInfo
				if scan.Errors > 0 || scan.RepairedBytes > 0 {
					level = slog.LevelWarn
				}
				j.deps.logf(level, "disk care: the scrub of pool %s finished in %s: %d bytes repaired, %d errors not repaired",
					status.Name, scan.EndedAt.Sub(scan.StartedAt).Round(time.Second), scan.RepairedBytes, scan.Errors)
			} else {
				j.deps.logf(slog.LevelInfo, "disk care: the scrub of pool %s was cancelled", status.Name)
			}
		}
		j.scrubEnded = scan.EndedAt
	}
	if last := status.LastTrim(); !last.IsZero() && last.After(j.trimmed) {
		if j.seeded {
			j.deps.logf(slog.LevelInfo, "disk care: the TRIM of pool %s completed", status.Name)
		}
		j.trimmed = last
	}
	j.seeded = true
}

func diskCareName(operation string) string {
	if operation == "trim" {
		return "weekly TRIM"
	}
	return "monthly scrub"
}

// diskCareWhy words why a task is due.
func diskCareWhy(plan diskCarePlan, operation string) string {
	task := plan.Scrub
	if operation == "trim" {
		task = plan.Trim
	}
	switch task.Reason {
	case "never":
		return "never done on this pool"
	case "overdue":
		return "the last one finished " + task.Last.UTC().Format("2006-01-02 15:04 UTC")
	case "paused":
		return "resuming the paused one"
	case "cancelled":
		return "the last one was cancelled"
	}
	return task.Reason
}

func diskHealthReasons(r diskhealth.Report) string {
	var parts []string
	for _, reason := range r.Pool.Reasons {
		parts = append(parts, "pool: "+reason.Text)
	}
	for _, d := range r.Disks {
		for _, reason := range d.Reasons {
			parts = append(parts, d.Name+": "+reason.Text)
		}
	}
	if len(parts) == 0 {
		return ""
	}
	return " (" + strings.Join(parts, "; ") + ")"
}

func startDiskCare() {
	job := &diskCareJob{deps: liveDiskCareDeps()}
	go func() {
		for {
			func() {
				defer func() {
					if r := recover(); r != nil {
						job.deps.logf(slog.LevelError, "disk care: %v", r)
					}
				}()
				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
				defer cancel()
				job.tick(ctx)
			}()
			time.Sleep(diskCareTick)
		}
	}()
}

func diskCareLocation() *time.Location {
	settings, _, err := autoupdate.Read(autoupdate.ConfigPath)
	if err != nil {
		return time.UTC
	}
	location, err := autoupdate.Location(settings.Zone)
	if err != nil {
		return time.UTC
	}
	return location
}

func liveDiskCareGuards() diskCareGuards {
	guards := diskCareGuards{}
	runtime, err := installedCoreRuntime()
	switch {
	case err != nil:
		guards.installed = err
	case !storage.IsYouEyeMarkedPool(diskCarePool):
		guards.installed = fmt.Errorf("pool %s does not carry the YouEye marker", diskCarePool)
	default:
		guards.systemIdle = runtime.NoUnfinishedRequest()
	}
	return guards
}

func startDiskCareOperation(ctx context.Context, operation string) error {
	var args []string
	switch operation {
	case "scrub":
		args = []string{"scrub", diskCarePool}
	case "trim":
		args = []string{"trim", diskCarePool}
	default:
		return fmt.Errorf("unknown disk care operation %q", operation)
	}
	out, err := exec.CommandContext(ctx, "zpool", args...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("zpool %s: %w (%s)", strings.Join(args, " "), err, strings.TrimSpace(string(out)))
	}
	return nil
}

func liveDiskCareDeps() diskCareDeps {
	host := diskhealth.LiveHost()
	return diskCareDeps{
		now:      time.Now,
		location: diskCareLocation,
		poolStatus: func(ctx context.Context) (storage.PoolStatus, error) {
			return storage.ReadPoolStatus(ctx, diskCarePool)
		},
		marked: func() bool { return storage.ZpoolExists(diskCarePool) },
		guards: liveDiskCareGuards,
		start:  startDiskCareOperation,
		health: host.Read,
		store:  diskhealth.Store,
		reserve: func(ctx context.Context) []reserveState {
			return systemReserveStates(ctx, liveSystemReserveDeps())
		},
		logf: func(level slog.Level, format string, args ...any) {
			logging.LineAt(level, "disk-care", "", format, args...)
		},
	}
}

// Package diskhealth reads the health of the pool's disks without a tool on the image: the NVMe SMART / Health
// Information log (log page 02h) through the NVMe admin ioctl, and ATA SMART through SG_IO with an ATA
// PASS-THROUGH(16) command (SATA disks and USB bridges that speak SAT). It gives every disk and the pool a level
// (ok, warning, error, critical) with reasons, by the drive's own verdict and thresholds first.
//
// A disk it cannot read (a virtual disk, a bridge that refuses pass-through, an SD card) is "not readable": that is
// never a warning.
package diskhealth

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/storage"
)

// Schema names the report's shape (contracts/spine-cp/disk-health.json).
const Schema = "youeye.disk-health.v1"

// Levels, from best to worst.
const (
	LevelOK       = "ok"
	LevelWarning  = "warning"
	LevelError    = "error"
	LevelCritical = "critical"
)

var levelRank = map[string]int{LevelOK: 0, LevelWarning: 1, LevelError: 2, LevelCritical: 3}

// Worse returns the worse of two levels.
func Worse(a, b string) string {
	if levelRank[b] > levelRank[a] {
		return b
	}
	return a
}

// AtLeast reports whether level is at least min.
func AtLeast(level, min string) bool { return levelRank[level] >= levelRank[min] }

// Reason is one finding behind a level. Code is stable (the Control Panel words it); Value is the number it is about
// (a percentage, a count, an attribute id) and State a pool or vdev state; Text is the English line for the CLI and
// the log.
type Reason struct {
	Code  string `json:"code"`
	Level string `json:"level"`
	Value *int64 `json:"value,omitempty"`
	State string `json:"state,omitempty"`
	Text  string `json:"text"`
}

func reason(level, code, text string) Reason { return Reason{Code: code, Level: level, Text: text} }

func reasonValue(level, code string, value int64, text string) Reason {
	return Reason{Code: code, Level: level, Value: &value, Text: text}
}

// ErrDiskAnswered: the disk took the health read and answered it with an error status (NotReadable "read-failed"):
// its readings are unknown, which is never "ok, 0 % worn".
var ErrDiskAnswered = errors.New("the disk answered the health read with an error")

// Report is the disk health of the box: the pool and its disks.
type Report struct {
	Schema string `json:"schema"`
	ReadAt string `json:"read_at"`
	// Level is the worst of the pool's and the disks' levels.
	Level string `json:"level"`
	Pool  Pool   `json:"pool"`
	Disks []Disk `json:"disks"`
	Error string `json:"error,omitempty"`
}

// Pool is the pool's state, error counters and the last scrub and TRIM.
type Pool struct {
	Name           string   `json:"name"`
	State          string   `json:"state"`
	Level          string   `json:"level"`
	Reasons        []Reason `json:"reasons"`
	ReadErrors     uint64   `json:"read_errors"`
	WriteErrors    uint64   `json:"write_errors"`
	ChecksumErrors uint64   `json:"checksum_errors"`
	DataErrors     uint64   `json:"data_errors"`
	SizeBytes      uint64   `json:"size_bytes"`
	AllocBytes     uint64   `json:"alloc_bytes"`
	Scrub          Scrub    `json:"scrub"`
	Trim           Trim     `json:"trim"`
}

// Scrub is the last or running scrub.
type Scrub struct {
	// State: never, running, paused, finished, cancelled.
	State      string  `json:"state"`
	StartedAt  string  `json:"started_at,omitempty"`
	FinishedAt string  `json:"finished_at,omitempty"`
	Progress   float64 `json:"progress,omitempty"`
	// RepairedBytes is what the scrub repaired; Errors what it found and could not repair.
	RepairedBytes uint64 `json:"repaired_bytes"`
	Errors        uint64 `json:"errors"`
	// NextDue is when the next scrub falls due ("" when it is due now).
	NextDue string `json:"next_due,omitempty"`
}

// Trim is the last or running TRIM of the pool's disks.
type Trim struct {
	// State: never, running, paused, cancelled, complete, unsupported.
	State       string `json:"state"`
	CompletedAt string `json:"completed_at,omitempty"`
	NextDue     string `json:"next_due,omitempty"`
}

// Disk is one of the pool's disks.
type Disk struct {
	Device string `json:"device"`
	Name   string `json:"name"`
	// Kind: nvme, ata, other.
	Kind      string `json:"kind"`
	Model     string `json:"model,omitempty"`
	Serial    string `json:"serial,omitempty"`
	Firmware  string `json:"firmware,omitempty"`
	SizeBytes uint64 `json:"size_bytes,omitempty"`
	// Readable: the health was read. Otherwise NotReadable says why (virtual, pass-through-refused, unsupported,
	// not-found, open-failed, read-failed: the disk answered the read with an error) and NotReadableDetail the error.
	Readable          bool     `json:"readable"`
	NotReadable       string   `json:"not_readable,omitempty"`
	NotReadableDetail string   `json:"not_readable_detail,omitempty"`
	Level             string   `json:"level"`
	Reasons           []Reason `json:"reasons"`
	// What was read; absent when the disk does not report it.
	TemperatureC     *int64 `json:"temperature_c,omitempty"`
	PercentUsed      *int64 `json:"percent_used,omitempty"`
	AvailableSpare   *int64 `json:"available_spare,omitempty"`
	SpareThreshold   *int64 `json:"available_spare_threshold,omitempty"`
	PowerOnHours     *int64 `json:"power_on_hours,omitempty"`
	UnsafeShutdowns  *int64 `json:"unsafe_shutdowns,omitempty"`
	MediaErrors      *int64 `json:"media_errors,omitempty"`
	DataWrittenBytes *int64 `json:"data_written_bytes,omitempty"`
	CriticalWarning  *int64 `json:"critical_warning,omitempty"`
	// ATA: the drive's overall verdict (passed, failing) and the counters behind the levels.
	SmartStatus           string `json:"smart_status,omitempty"`
	ReallocatedSectors    *int64 `json:"reallocated_sectors,omitempty"`
	PendingSectors        *int64 `json:"pending_sectors,omitempty"`
	OfflineUncorrectable  *int64 `json:"offline_uncorrectable,omitempty"`
	ReportedUncorrectable *int64 `json:"reported_uncorrectable,omitempty"`
}

func i64(v int64) *int64 { return &v }

// clampInt64 keeps a counter from a 64-bit unsigned field in JSON's safe range.
func clampInt64(v uint64) *int64 {
	const maxSafe = 1<<53 - 1
	if v > maxSafe {
		v = maxSafe
	}
	return i64(int64(v))
}

func formatTime(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return t.UTC().Format(time.RFC3339)
}

// PoolReport gives the pool its level and its scrub and TRIM summary.
func PoolReport(p storage.PoolStatus, now time.Time) Pool {
	out := Pool{
		Name: p.Name, State: p.State, Level: LevelOK, Reasons: []Reason{}, ReadErrors: p.ReadErrors,
		WriteErrors: p.WriteErrors, ChecksumErrors: p.ChecksumErrors, DataErrors: p.DataErrors,
		SizeBytes: p.SizeBytes, AllocBytes: p.AllocBytes,
	}
	add := func(r Reason) {
		out.Reasons = append(out.Reasons, r)
		out.Level = Worse(out.Level, r.Level)
	}
	if p.State != "ONLINE" {
		r := reason(LevelCritical, "pool_state", fmt.Sprintf("the pool is %s", p.State))
		r.State = p.State
		add(r)
	}
	if p.DataErrors > 0 {
		add(reasonValue(LevelError, "pool_data_errors", int64(p.DataErrors), fmt.Sprintf("%d permanent data errors (damaged files ZFS could not repair)", p.DataErrors)))
	}
	if io := p.ReadErrors + p.WriteErrors + p.ChecksumErrors; io > 0 {
		add(reasonValue(LevelError, "pool_io_errors", int64(io), fmt.Sprintf("%d read, %d write and %d checksum errors since the pool was imported", p.ReadErrors, p.WriteErrors, p.ChecksumErrors)))
	}

	scrubDue := p.ScrubDue(now)
	out.Scrub = Scrub{State: "never", NextDue: formatTime(scrubDue.NextDue)}
	if scan := p.LastScrub(); scan != nil {
		out.Scrub.StartedAt = formatTime(scan.StartedAt)
		switch {
		case scan.Running():
			out.Scrub.State, out.Scrub.Progress = "running", scan.Progress()
		case scan.Paused:
			out.Scrub.State, out.Scrub.Progress = "paused", scan.Progress()
		case scan.State == "CANCELED":
			out.Scrub.State = "cancelled"
		case scan.State == "FINISHED":
			out.Scrub.State, out.Scrub.FinishedAt = "finished", formatTime(scan.EndedAt)
			out.Scrub.RepairedBytes, out.Scrub.Errors = scan.RepairedBytes, scan.Errors
			if scan.Errors > 0 {
				add(reasonValue(LevelError, "scrub_errors", int64(scan.Errors), fmt.Sprintf("the last scrub found %d errors it could not repair", scan.Errors)))
			} else if scan.RepairedBytes > 0 {
				add(reasonValue(LevelWarning, "scrub_repaired", int64(scan.RepairedBytes), fmt.Sprintf("the last scrub repaired %d bytes of damaged data", scan.RepairedBytes)))
			}
		}
	}

	trimDue := p.TrimDue(now)
	out.Trim = Trim{State: "never", NextDue: formatTime(trimDue.NextDue)}
	switch trimDue.Reason {
	case "unsupported", "no-disks":
		out.Trim.State = "unsupported"
	case "running":
		out.Trim.State = "running"
	case "paused":
		out.Trim.State = "paused"
	case "cancelled":
		out.Trim.State = "cancelled"
	}
	if last := p.LastTrim(); !last.IsZero() && out.Trim.State == "never" {
		out.Trim.State, out.Trim.CompletedAt = "complete", formatTime(last)
	}
	return out
}

// Host is where disks are read from; tests replace the readers.
type Host struct {
	// SysRoot is /sys and DevRoot /dev.
	SysRoot string
	DevRoot string
	// EvalSymlinks resolves a vdev path (/dev/disk/by-partuuid/…) to its device node.
	EvalSymlinks func(string) (string, error)
	// NVMeHealthLog reads the 512-byte SMART / Health log of an NVMe device.
	NVMeHealthLog func(device string) ([]byte, error)
	// ATASmart reads ATA SMART data, thresholds and the overall status through SG_IO.
	ATASmart func(device string) (ATASmartRaw, error)
}

// Read reads the pool's disks and returns the report. It never fails: what can't be read is said in the report.
func (h Host) Read(ctx context.Context, p storage.PoolStatus, now time.Time) Report {
	report := Report{Schema: Schema, ReadAt: formatTime(now), Pool: PoolReport(p, now), Disks: []Disk{}}
	report.Level = report.Pool.Level
	seen := map[string]bool{}
	for _, leaf := range p.Leaves {
		if ctx.Err() != nil {
			break
		}
		name, err := h.wholeDisk(leaf.Path)
		if err != nil {
			disk := Disk{Device: leaf.Path, Name: leaf.Name, Kind: "other", NotReadable: "not-found", NotReadableDetail: err.Error(), Level: LevelOK, Reasons: []Reason{}}
			report.Disks = append(report.Disks, disk)
			continue
		}
		if seen[name] {
			continue
		}
		seen[name] = true
		disk := h.readDisk(name)
		report.Disks = append(report.Disks, disk)
		report.Level = Worse(report.Level, disk.Level)
	}
	return report
}

// ReadPool reads the pool's status and its disks.
func (h Host) ReadPool(ctx context.Context, pool string, now time.Time) (Report, storage.PoolStatus, error) {
	status, err := storage.ReadPoolStatus(ctx, pool)
	if err != nil {
		return Report{Schema: Schema, ReadAt: formatTime(now), Level: LevelOK, Disks: []Disk{}, Error: err.Error(),
			Pool: Pool{Name: pool, Level: LevelOK, Reasons: []Reason{}}}, status, err
	}
	return h.Read(ctx, status, now), status, nil
}

// The last report the API service read; the Control Panel gets it from GET /api/appliance/disk.
var (
	latestMu sync.Mutex
	latest   *Report
)

// Store keeps a report as the latest.
func Store(r Report) {
	latestMu.Lock()
	defer latestMu.Unlock()
	latest = &r
}

// Latest returns the latest report, if one was read.
func Latest() (Report, bool) {
	latestMu.Lock()
	defer latestMu.Unlock()
	if latest == nil {
		return Report{}, false
	}
	return *latest, true
}

package storage

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os/exec"
	"sort"
	"strconv"
	"strings"
	"time"
)

// PoolStatus is what disk care and the disk health read need from `zpool status -j --json-int -t <pool>` (OpenZFS
// 2.3): the pool's state and error counters, its last or running scan, and each leaf vdev with its TRIM state.
type PoolStatus struct {
	Name  string `json:"name"`
	State string `json:"state"`
	// ReadErrors, WriteErrors and ChecksumErrors are the I/O error counters since the pool was imported: the leaves'
	// sum, or the root's own when larger.
	ReadErrors     uint64 `json:"read_errors"`
	WriteErrors    uint64 `json:"write_errors"`
	ChecksumErrors uint64 `json:"checksum_errors"`
	// DataErrors is the number of permanent data errors (damaged files or metadata ZFS could not repair).
	DataErrors uint64 `json:"data_errors"`
	SizeBytes  uint64 `json:"size_bytes"`
	AllocBytes uint64 `json:"alloc_bytes"`
	// Scan is the last or running scrub or resilver (nil: the pool was never scanned).
	Scan   *PoolScan  `json:"scan,omitempty"`
	Leaves []PoolLeaf `json:"leaves"`
}

// PoolScan is the pool's last or running scan.
type PoolScan struct {
	// Function is SCRUB, RESILVER or ERRORSCRUB.
	Function string `json:"function"`
	// State is SCANNING, FINISHED or CANCELED.
	State string `json:"state"`
	// Paused: a scrub paused with `zpool scrub -p` (its State stays SCANNING).
	Paused    bool      `json:"paused,omitempty"`
	StartedAt time.Time `json:"started_at"`
	// EndedAt is when it finished or was cancelled (zero while it runs).
	EndedAt       time.Time `json:"ended_at,omitempty"`
	ToExamine     uint64    `json:"to_examine"`
	Issued        uint64    `json:"issued"`
	RepairedBytes uint64    `json:"repaired_bytes"`
	// Errors are the errors the scan found and could not repair.
	Errors uint64 `json:"errors"`
}

// Running reports a scan in progress (a paused scrub is not).
func (s *PoolScan) Running() bool { return s != nil && s.State == "SCANNING" && !s.Paused }

// Progress is the share of the scan's work issued so far (0–1).
func (s *PoolScan) Progress() float64 {
	if s == nil || s.ToExamine == 0 {
		return 0
	}
	if s.Issued >= s.ToExamine {
		return 1
	}
	return float64(s.Issued) / float64(s.ToExamine)
}

// PoolLeaf is a leaf vdev (a disk or partition).
type PoolLeaf struct {
	Name           string `json:"name"`
	Path           string `json:"path"`
	State          string `json:"state"`
	ReadErrors     uint64 `json:"read_errors"`
	WriteErrors    uint64 `json:"write_errors"`
	ChecksumErrors uint64 `json:"checksum_errors"`
	// TrimState is UNTRIMMED, ACTIVE, CANCELED, SUSPENDED or COMPLETE.
	TrimState       string `json:"trim_state"`
	TrimUnsupported bool   `json:"trim_unsupported,omitempty"`
	// TrimAt is when the last TRIM started (ACTIVE, SUSPENDED) or completed (COMPLETE).
	TrimAt time.Time `json:"trim_at,omitempty"`
}

// ZpoolStatusArgs is the command PoolStatus reads.
func ZpoolStatusArgs(pool string) []string {
	return []string{"status", "-j", "--json-int", "-t", pool}
}

// ReadPoolStatus runs `zpool status -j --json-int -t <pool>` and parses it.
func ReadPoolStatus(ctx context.Context, pool string) (PoolStatus, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "zpool", ZpoolStatusArgs(pool)...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return PoolStatus{}, fmt.Errorf("zpool status %s: %w (%s)", pool, err, strings.TrimSpace(stderr.String()))
	}
	return ParsePoolStatus(out, pool)
}

// jsonUint reads a number written as a JSON number or, without --json-int, as a string.
type jsonUint uint64

func (u *jsonUint) UnmarshalJSON(data []byte) error {
	text := strings.Trim(string(data), `"`)
	if text == "" || text == "null" || text == "-" {
		*u = 0
		return nil
	}
	v, err := strconv.ParseUint(text, 10, 64)
	if err != nil {
		return fmt.Errorf("not a count: %s", data)
	}
	*u = jsonUint(v)
	return nil
}

type zpoolJSON struct {
	Pools map[string]struct {
		Name       string        `json:"name"`
		State      string        `json:"state"`
		ErrorCount jsonUint      `json:"error_count"`
		ScanStats  *zpoolScan    `json:"scan_stats"`
		Vdevs      map[string]zv `json:"vdevs"`
	} `json:"pools"`
}

type zpoolScan struct {
	Function   string   `json:"function"`
	State      string   `json:"state"`
	StartTime  jsonUint `json:"start_time"`
	EndTime    jsonUint `json:"end_time"`
	ToExamine  jsonUint `json:"to_examine"`
	Issued     jsonUint `json:"issued"`
	Processed  jsonUint `json:"processed"`
	Errors     jsonUint `json:"errors"`
	ScrubPause jsonUint `json:"scrub_pause"`
}

type zv struct {
	Name         string        `json:"name"`
	VdevType     string        `json:"vdev_type"`
	Path         string        `json:"path"`
	State        string        `json:"state"`
	AllocSpace   jsonUint      `json:"alloc_space"`
	TotalSpace   jsonUint      `json:"total_space"`
	ReadErrors   jsonUint      `json:"read_errors"`
	WriteErrors  jsonUint      `json:"write_errors"`
	ChecksumErrs jsonUint      `json:"checksum_errors"`
	TrimState    string        `json:"trim_state"`
	TrimNotSup   jsonUint      `json:"trim_notsup"`
	TrimTime     jsonUint      `json:"trim_time"`
	Vdevs        map[string]zv `json:"vdevs"`
}

func unixTime(v jsonUint) time.Time {
	if v == 0 {
		return time.Time{}
	}
	return time.Unix(int64(v), 0).UTC()
}

// ParsePoolStatus reads the pool's part of `zpool status -j --json-int -t` output.
func ParsePoolStatus(data []byte, pool string) (PoolStatus, error) {
	var doc zpoolJSON
	if err := json.Unmarshal(data, &doc); err != nil {
		return PoolStatus{}, fmt.Errorf("zpool status output is not JSON this Spine reads: %w", err)
	}
	p, ok := doc.Pools[pool]
	if !ok {
		return PoolStatus{}, fmt.Errorf("zpool status has no pool %q", pool)
	}
	out := PoolStatus{Name: pool, State: p.State, DataErrors: uint64(p.ErrorCount), Leaves: []PoolLeaf{}}
	if s := p.ScanStats; s != nil && s.Function != "" && s.Function != "NONE" && s.State != "NONE" {
		out.Scan = &PoolScan{
			Function: s.Function, State: s.State, Paused: s.State == "SCANNING" && s.ScrubPause != 0,
			StartedAt: unixTime(s.StartTime), EndedAt: unixTime(s.EndTime), ToExamine: uint64(s.ToExamine),
			Issued: uint64(s.Issued), RepairedBytes: uint64(s.Processed), Errors: uint64(s.Errors),
		}
	}
	var rootRead, rootWrite, rootChecksum uint64
	if root, ok := p.Vdevs[pool]; ok {
		out.SizeBytes, out.AllocBytes = uint64(root.TotalSpace), uint64(root.AllocSpace)
		rootRead, rootWrite, rootChecksum = uint64(root.ReadErrors), uint64(root.WriteErrors), uint64(root.ChecksumErrs)
	}
	var walk func(map[string]zv, bool)
	walk = func(vdevs map[string]zv, top bool) {
		names := make([]string, 0, len(vdevs))
		for name := range vdevs {
			names = append(names, name)
		}
		sort.Strings(names)
		for _, name := range names {
			v := vdevs[name]
			if len(v.Vdevs) > 0 || (top && v.VdevType == "root") {
				walk(v.Vdevs, false)
				continue
			}
			out.Leaves = append(out.Leaves, PoolLeaf{
				Name: v.Name, Path: v.Path, State: v.State, ReadErrors: uint64(v.ReadErrors),
				WriteErrors: uint64(v.WriteErrors), ChecksumErrors: uint64(v.ChecksumErrs),
				TrimState: v.TrimState, TrimUnsupported: v.TrimNotSup != 0, TrimAt: unixTime(v.TrimTime),
			})
			out.ReadErrors += uint64(v.ReadErrors)
			out.WriteErrors += uint64(v.WriteErrors)
			out.ChecksumErrors += uint64(v.ChecksumErrs)
		}
	}
	walk(p.Vdevs, true)
	out.ReadErrors = max(out.ReadErrors, rootRead)
	out.WriteErrors = max(out.WriteErrors, rootWrite)
	out.ChecksumErrors = max(out.ChecksumErrors, rootChecksum)
	return out, nil
}

// Disk care intervals: a scrub every 30 days, a TRIM every 7.
const (
	ScrubEvery = 30 * 24 * time.Hour
	TrimEvery  = 7 * 24 * time.Hour
)

// CareTask says whether a scrub or a TRIM is due, and why.
type CareTask struct {
	Due bool `json:"due"`
	// Reason: never, overdue, recent, paused, cancelled, running, other-scan, unsupported, no-disks.
	Reason string `json:"reason"`
	// Last is when the last one finished (zero: never, or not known).
	Last time.Time `json:"last,omitzero"`
	// NextDue is when the next one falls due (zero when due now or never possible).
	NextDue time.Time `json:"next_due,omitzero"`
}

// LastScrub is the last finished scrub, nil when the pool's last scan is something else.
func (p PoolStatus) LastScrub() *PoolScan {
	if p.Scan != nil && p.Scan.Function == "SCRUB" {
		return p.Scan
	}
	return nil
}

// ScrubDue: the last finished scrub is ScrubEvery old, or there was none (a paused or cancelled one is due again).
func (p PoolStatus) ScrubDue(now time.Time) CareTask {
	scan := p.Scan
	switch {
	case scan == nil:
		return CareTask{Due: true, Reason: "never"}
	case scan.Running():
		if scan.Function == "SCRUB" {
			return CareTask{Reason: "running"}
		}
		return CareTask{Reason: "other-scan"}
	case scan.Function != "SCRUB":
		// The last scan was a resilver: when the last scrub finished is not known any more.
		return CareTask{Due: true, Reason: "never"}
	case scan.Paused:
		return CareTask{Due: true, Reason: "paused"}
	case scan.State == "CANCELED":
		return CareTask{Due: true, Reason: "cancelled"}
	case scan.State != "FINISHED" || scan.EndedAt.IsZero():
		return CareTask{Due: true, Reason: "never"}
	}
	next := scan.EndedAt.Add(ScrubEvery)
	if !now.Before(next) {
		return CareTask{Due: true, Reason: "overdue", Last: scan.EndedAt}
	}
	return CareTask{Reason: "recent", Last: scan.EndedAt, NextDue: next}
}

// TrimSupported: every leaf supports TRIM (false with no leaves).
func (p PoolStatus) TrimSupported() bool {
	if len(p.Leaves) == 0 {
		return false
	}
	for _, leaf := range p.Leaves {
		if leaf.TrimUnsupported {
			return false
		}
	}
	return true
}

// LastTrim is when every leaf had last completed a TRIM (the oldest of them); zero when one never did.
func (p PoolStatus) LastTrim() time.Time {
	var oldest time.Time
	for _, leaf := range p.Leaves {
		if leaf.TrimState != "COMPLETE" || leaf.TrimAt.IsZero() {
			return time.Time{}
		}
		if oldest.IsZero() || leaf.TrimAt.Before(oldest) {
			oldest = leaf.TrimAt
		}
	}
	return oldest
}

// TrimRunning reports a TRIM in progress on any leaf.
func (p PoolStatus) TrimRunning() bool {
	for _, leaf := range p.Leaves {
		if leaf.TrimState == "ACTIVE" {
			return true
		}
	}
	return false
}

// TrimDue: the last completed TRIM is TrimEvery old, or there was none, and every leaf supports TRIM.
func (p PoolStatus) TrimDue(now time.Time) CareTask {
	if len(p.Leaves) == 0 {
		return CareTask{Reason: "no-disks"}
	}
	if !p.TrimSupported() {
		return CareTask{Reason: "unsupported"}
	}
	if p.TrimRunning() {
		return CareTask{Reason: "running"}
	}
	last := p.LastTrim()
	if last.IsZero() {
		for _, leaf := range p.Leaves {
			switch leaf.TrimState {
			case "SUSPENDED":
				return CareTask{Due: true, Reason: "paused"}
			case "CANCELED":
				return CareTask{Due: true, Reason: "cancelled"}
			}
		}
		return CareTask{Due: true, Reason: "never"}
	}
	next := last.Add(TrimEvery)
	if !now.Before(next) {
		return CareTask{Due: true, Reason: "overdue", Last: last}
	}
	return CareTask{Reason: "recent", Last: last, NextDue: next}
}

package api

import (
	"context"
	"net/http"
	"sync"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/diskhealth"
	"github.com/youeye-platform/YouEye/spine/internal/storage"
)

// diskHealthMaxAge: a report older than this is read again when asked for, so the Control Panel sees a scrub or
// TRIM started by hand (`youeye storage care --now`) without waiting for the hourly read. A read is one
// `zpool status` and one health readout per disk.
const diskHealthMaxAge = time.Minute

// What the handler reads (tests replace them): the report the API service's hourly disk care read last, and a
// fresh read of the pool.
var (
	diskHealthLatest = diskhealth.Latest
	diskHealthRead   = func(ctx context.Context, now time.Time) (diskhealth.Report, error) {
		report, _, err := diskhealth.LiveHost().ReadPool(ctx, storage.PoolName, now)
		return report, err
	}
	diskHealthStore = diskhealth.Store
	diskHealthNow   = time.Now
	diskHealthMu    sync.Mutex // one fresh read at a time
)

// handleDiskHealth serves the pool's state, its last scrub and TRIM and the disks' health
// (contracts/spine-cp/disk-health.json): the hourly read, read again when it is older than a minute. 503 until the
// hourly disk care read it first (it reads nothing on a machine without the YouEye pool).
func (s *Server) handleDiskHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		errorResponse(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	report, ok := freshDiskHealth(r.Context())
	if !ok {
		jsonStatusResponse(w, map[string]any{"code": "not_read_yet", "message": "the disks have not been read yet"}, http.StatusServiceUnavailable)
		return
	}
	jsonResponse(w, report)
}

func freshDiskHealth(ctx context.Context) (diskhealth.Report, bool) {
	diskHealthMu.Lock()
	defer diskHealthMu.Unlock()
	report, ok := diskHealthLatest()
	if !ok {
		return report, false
	}
	now := diskHealthNow()
	if readAt, err := time.Parse(time.RFC3339, report.ReadAt); err == nil && now.Sub(readAt) < diskHealthMaxAge {
		return report, true
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	fresh, err := diskHealthRead(ctx, now)
	if err != nil {
		return report, true // the last good read (or the hourly read's error) stands
	}
	diskHealthStore(fresh)
	return fresh, true
}

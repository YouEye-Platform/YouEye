package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/driveversions"
)

// driveVersionsHost is how Drive's version mounts are made (tests replace it).
var driveVersionsHost = driveversions.Live

// snapshotUseList reads a dataset's children's snapshot use (tests replace it).
var snapshotUseList driveversions.ZFSList = driveversions.LiveZFSList

type driveVersionsRelease struct {
	Pool      string   `json:"pool"`
	Volume    string   `json:"volume"`
	Snapshots []string `json:"snapshots,omitempty"`
}

// handleDriveVersions keeps Drive's older versions mounted for youeye-drive (docs/spine.md "Drive's older versions"):
// PUT with the whole wanted state (every Home and shared folder that keeps versions, with its Drive snapshots) mounts
// what is named and lets go of the rest; GET answers what is mounted.
func (s *Server) handleDriveVersions(w http.ResponseWriter, r *http.Request) {
	host := driveVersionsHost()
	var (
		result driveversions.Result
		err    error
	)
	switch r.Method {
	case http.MethodGet:
		result, err = host.Mounted()
	case http.MethodPut:
		var request driveversions.Request
		decoder := json.NewDecoder(io.LimitReader(r.Body, 1<<20))
		decoder.DisallowUnknownFields()
		if decodeErr := decoder.Decode(&request); decodeErr != nil {
			errorResponse(w, "invalid Drive versions request", http.StatusBadRequest)
			return
		}
		ctx, cancel := driveVersionsContext(r)
		defer cancel()
		result, err = host.Sync(ctx, request)
	default:
		errorResponse(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	writeDriveVersions(w, result, err)
}

// handleDriveVersionsRelease lets go of a volume's version mounts (or only the snapshots named) before the Control
// Panel deletes them or the volume.
func (s *Server) handleDriveVersionsRelease(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		errorResponse(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var request driveVersionsRelease
	decoder := json.NewDecoder(io.LimitReader(r.Body, 64*1024))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&request); err != nil {
		errorResponse(w, "invalid Drive versions release", http.StatusBadRequest)
		return
	}
	ctx, cancel := driveVersionsContext(r)
	defer cancel()
	result, err := driveVersionsHost().Release(ctx, request.Pool, request.Volume, request.Snapshots)
	writeDriveVersions(w, result, err)
}

// driveVersionsContext is a mount change's own context: it goes on when the Control Panel stops waiting (a first pass
// after a reboot mounts every snapshot), so no mount is left half made, and ends after driveVersionsTimeout.
func driveVersionsContext(r *http.Request) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(r.Context()), driveVersionsTimeout)
}

const driveVersionsTimeout = 15 * time.Minute

func writeDriveVersions(w http.ResponseWriter, result driveversions.Result, err error) {
	var refused *driveversions.RequestError
	if errors.As(err, &refused) {
		errorResponse(w, refused.Message, http.StatusBadRequest)
		return
	}
	if err != nil {
		errorResponse(w, err.Error(), http.StatusInternalServerError)
		return
	}
	jsonResponse(w, result)
}

// handleSnapshotUse answers how much room each custom volume's snapshots take (contracts/spine-cp/snapshot-use.json),
// read when asked with one `zfs list` per ZFS pool.
func (s *Server) handleSnapshotUse(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		errorResponse(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	jsonResponse(w, driveVersionsHost().ReadSnapshotUse(r.Context(), snapshotUseList))
}

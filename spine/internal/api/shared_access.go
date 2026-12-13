package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"

	"github.com/youeye-platform/YouEye/spine/internal/sharedaccess"
)

// sharedAccessService runs the household access passes over shared folders (sharedaccess.Manager).
type sharedAccessService interface {
	Status(pool, volume string) (sharedaccess.Status, error)
	Start(ctx context.Context, pool, volume string, remove bool) (sharedaccess.Status, error)
	Forget(pool, volume string)
	Resume(ctx context.Context)
}

type sharedAccessRequest struct {
	Pool   string `json:"pool"`
	Volume string `json:"volume"`
	Remove bool   `json:"remove"`
}

// handleSharedFolderAccess is the household access of a shared folder (`ye-shared-<name>` in an Incus pool):
//
//	GET  /api/appliance/shared-folders/access?pool=P&volume=V   the pass's status (state none: never asked)
//	POST /api/appliance/shared-folders/access {pool, volume, remove}
//	     starts the pass that gives the household group access (remove: the one that takes it off again); a pass
//	     already running goes on. Answers at once with the status: running, or waiting while no app that uses the
//	     folder runs (the folder is not mounted then).
//
// The Control Panel calls it for every shared folder; a Spine before it answers 404.
func (s *Server) handleSharedFolderAccess(w http.ResponseWriter, r *http.Request) {
	var (
		status sharedaccess.Status
		err    error
	)
	switch r.Method {
	case http.MethodGet:
		query := r.URL.Query()
		status, err = s.sharedAccess.Status(query.Get("pool"), query.Get("volume"))
	case http.MethodPost:
		var request sharedAccessRequest
		decoder := json.NewDecoder(io.LimitReader(r.Body, 4*1024))
		decoder.DisallowUnknownFields()
		if decodeErr := decoder.Decode(&request); decodeErr != nil {
			errorResponse(w, "invalid shared folder access request", http.StatusBadRequest)
			return
		}
		status, err = s.sharedAccess.Start(r.Context(), request.Pool, request.Volume, request.Remove)
	default:
		errorResponse(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var refused *sharedaccess.RequestError
	if errors.As(err, &refused) {
		errorResponse(w, refused.Message, http.StatusBadRequest)
		return
	}
	if err != nil {
		errorResponse(w, err.Error(), http.StatusInternalServerError)
		return
	}
	jsonResponse(w, status)
}

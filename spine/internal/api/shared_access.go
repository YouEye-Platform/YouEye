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
	MakePlaces(ctx context.Context, pool, volume string, places []string) ([]string, error)
}

type sharedPlacesRequest struct {
	Pool   string   `json:"pool"`
	Volume string   `json:"volume"`
	Places []string `json:"places"`
}

// handleSharedFolderPlaces makes household folder places in a shared folder's volume:
//
//	POST /api/appliance/shared-folders/places {pool, volume, places: ["media/movies", …]}
//	     → {made: [the places it made or repaired]}
//
// Each part of each place is opened without following a link, or made 2775 with the household group (gid 1000) and
// its default ACL; a folder Incus made because it was missing (root 0711) is given the same. Only a volume Incus marks
// as a YouEye shared folder; one Incus has not mounted is mounted privately for the call. A part that is a link or
// not a folder answers 409 naming it, and nothing is made. The Control Panel calls it before an app with household
// folders is made, updated, restored or started; a Spine before it answers 404.
func (s *Server) handleSharedFolderPlaces(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		errorResponse(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var request sharedPlacesRequest
	decoder := json.NewDecoder(io.LimitReader(r.Body, 32*1024))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&request); err != nil {
		errorResponse(w, "invalid shared folder places request", http.StatusBadRequest)
		return
	}
	made, err := s.sharedAccess.MakePlaces(r.Context(), request.Pool, request.Volume, request.Places)
	var refused *sharedaccess.RequestError
	var place *sharedaccess.PlaceError
	switch {
	case errors.As(err, &refused):
		errorResponse(w, refused.Message, http.StatusBadRequest)
	case errors.As(err, &place):
		errorResponse(w, place.Error(), http.StatusConflict)
	case err != nil:
		errorResponse(w, err.Error(), http.StatusInternalServerError)
	default:
		jsonResponse(w, map[string][]string{"made": made})
	}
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

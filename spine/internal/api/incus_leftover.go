package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"

	"github.com/youeye-platform/YouEye/spine/internal/incus"
)

// leftoverClearer clears what a deleted instance left at its path in an Incus storage pool (incus.ClearLeftoverInstancePath).
type leftoverClearer func(ctx context.Context, pool, name string) (incus.LeftoverResult, error)

func defaultLeftoverClearer(ctx context.Context, pool, name string) (incus.LeftoverResult, error) {
	return incus.ClearLeftoverInstancePath(ctx, incus.DefaultLeftoverHost(), pool, name)
}

type leftoverInstancePathRequest struct {
	Pool string `json:"pool"`
	Name string `json:"name"`
}

// handleIncusLeftoverPath is POST /api/appliance/incus/leftover-instance-path {pool, name}: an app update's rollback
// asks it after deleting the failed instance and before renaming the restore copy onto its name. It never answers
// 404 (the Control Panel reads a 404 as a Spine without this route).
func (s *Server) handleIncusLeftoverPath(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		errorResponse(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	// Sealed appliances only; the Control Panel reads this refusal (409 appliance_required) as it reads an older
	// Spine's 404: the rollback goes on as before.
	if !s.requireSealedAppliance(w) {
		return
	}
	var request leftoverInstancePathRequest
	decoder := json.NewDecoder(io.LimitReader(r.Body, 4*1024))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&request); err != nil {
		errorResponse(w, "invalid leftover instance path request", http.StatusBadRequest)
		return
	}
	result, err := s.leftoverClearer(stepRequestContext(r), request.Pool, request.Name)
	var refusal *incus.LeftoverRefusal
	if errors.As(err, &refusal) {
		jsonStatusResponse(w, map[string]string{"code": "leftover_refused", "error": refusal.Message, "path": refusal.Path}, refusal.Status)
		return
	}
	if err != nil {
		errorResponse(w, err.Error(), http.StatusInternalServerError)
		return
	}
	jsonResponse(w, result)
}

package api

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/incus"
)

// containerRebaser moves a stopped container onto the pinned base image (incus.RebaseOntoPinnedBase).
type containerRebaser func(ctx context.Context, name string) (incus.RebaseResult, error)

// rebaseRefusedPrefixes name the containers this call never moves: YouEye's own (a System update moves the Control
// Panel, the dashboard and Pointer under its checkpoint; the rest are not Debian system containers) and an update's
// copies (ye-rollback-*, ye-retained-*).
var rebaseRefusedPrefixes = []string{"youeye-", "ye-"}

// rebaseTimeout bounds one move: unpacking a base and copying an app's root take minutes on a slow disk.
const rebaseTimeout = 25 * time.Minute

type containerRebaseRequest struct {
	Name string `json:"name"`
}

// handleIncusRebase is POST /api/appliance/incus/rebase {name}: a native app's update asks it, with the app's
// container stopped, to move the container onto the base image the System image pins (the same move a System update
// makes for the Control Panel, the dashboard and Pointer). 200 with state "current" or "rebased"; 409 with code
// rebase_refused when nothing was changed (the update goes on on the old base); 500 when the move failed after a
// change (the update's rollback brings the container back). It never answers 404 (the Control Panel reads a 404 as a
// Spine without this route).
func (s *Server) handleIncusRebase(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		errorResponse(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !s.requireSealedAppliance(w) {
		return
	}
	var request containerRebaseRequest
	decoder := json.NewDecoder(io.LimitReader(r.Body, 4*1024))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&request); err != nil || request.Name == "" {
		errorResponse(w, "invalid rebase request", http.StatusBadRequest)
		return
	}
	if slices.ContainsFunc(rebaseRefusedPrefixes, func(prefix string) bool { return strings.HasPrefix(request.Name, prefix) }) {
		jsonStatusResponse(w, map[string]string{"code": "rebase_refused",
			"error": request.Name + " is not moved this way"}, http.StatusConflict)
		return
	}
	// The move runs to its end once started, within rebaseTimeout: a caller that hangs up mid-way would otherwise cut
	// it at a random point (each point is safe, but the work is lost). The Control Panel waits longer than this.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(stepRequestContext(r)), rebaseTimeout)
	defer cancel()
	result, err := s.containerRebaser(ctx, request.Name)
	if incus.IsRebaseRefusal(err) {
		jsonStatusResponse(w, map[string]string{"code": "rebase_refused", "error": err.Error()}, http.StatusConflict)
		return
	}
	if err != nil {
		errorResponse(w, err.Error(), http.StatusInternalServerError)
		return
	}
	jsonResponse(w, result)
}

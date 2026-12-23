package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/apihost"
	"github.com/youeye-platform/YouEye/spine/internal/container"
	"github.com/youeye-platform/YouEye/spine/internal/corepart"
	"github.com/youeye-platform/YouEye/spine/internal/identityhost"
	"github.com/youeye-platform/YouEye/spine/internal/identityplace"
)

// The core parts run from images without a shell: the Control Panel cannot reach into them, so what it used to do
// inside them (make the dashboard, restart YouEye ID) it asks Spine for. Tests replace these.
var (
	coreEnsureUI = container.EnsureUI
	// coreRestartIdentity restarts youeye-id and waits until YouEye ID serves its signing keys again.
	coreRestartIdentity = func(ctx context.Context) error {
		if err := corepart.Native().Restart(ctx, identityplace.Container); err != nil {
			return err
		}
		return identityhost.Native().Ready(ctx)
	}
)

// handleCoreUI makes youeye-ui from the installed release's dashboard image, or starts or restarts the one there
// (its folder changed: the bridge token, the env file the Control Panel or the sign-in settings wrote).
// POST /api/core/ui {"start": bool, "restart": bool}; start false leaves a new one stopped (a fresh install's
// dashboard waits for its database).
func (s *Server) handleCoreUI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		errorResponse(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		Start   bool `json:"start"`
		Restart bool `json:"restart"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
		errorResponse(w, "invalid request body", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Minute)
	defer cancel()
	if err := coreEnsureUI(ctx, container.UIOptions{Start: req.Start, Restart: req.Restart}); err != nil {
		errorResponse(w, "the dashboard's container: "+err.Error(), http.StatusInternalServerError)
		return
	}
	jsonResponse(w, map[string]string{"status": "ok"})
}

// handleCoreIdentityRestart restarts YouEye ID's container and answers once it serves its signing keys
// (POST /api/core/identity/restart; after the box's address changed, so no state of the old one stays).
func (s *Server) handleCoreIdentityRestart(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		errorResponse(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 4*time.Minute)
	defer cancel()
	if err := coreRestartIdentity(ctx); err != nil {
		errorResponse(w, "YouEye ID did not restart: "+err.Error(), http.StatusInternalServerError)
		return
	}
	jsonResponse(w, map[string]string{"status": "ok"})
}

// handleCoreAPIStatus is the agent server's state (GET /api/core/api): running, starting, retrying (with the last
// error; Spine tries again) or absent (no youeye-id yet). Settings → Keys and access shows it.
func (s *Server) handleCoreAPIStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		errorResponse(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	jsonResponse(w, apihost.CurrentStatus())
}

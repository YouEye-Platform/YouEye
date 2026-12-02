package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/appexec"
)

// appExecService is the apps' Docker API stand-in; tests replace it.
type appExecService interface {
	Put(ctx context.Context, reg appexec.Registration) (appexec.Status, error)
	Get(appID string) (appexec.Status, bool)
	List() []appexec.Status
	Delete(appID string) bool
}

// handleAppExec serves the Control Panel's registrations of the apps whose manifest has `exec:`:
//
//	GET    /api/app-exec            every registration
//	GET    /api/app-exec/<app>      one registration
//	PUT    /api/app-exec/<app>      register or update (Spine checks every instance and the network are the app's)
//	DELETE /api/app-exec/<app>      stop it
func (s *Server) handleAppExec(w http.ResponseWriter, r *http.Request) {
	if s.appExec == nil {
		errorResponse(w, "App exec is not available", http.StatusServiceUnavailable)
		return
	}
	appID := strings.Trim(strings.TrimPrefix(r.URL.Path, "/api/app-exec"), "/")
	if appID == "" {
		if r.Method != http.MethodGet {
			errorResponse(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}
		jsonResponse(w, map[string]any{"apps": s.appExec.List()})
		return
	}
	if strings.Contains(appID, "/") {
		errorResponse(w, "Not found", http.StatusNotFound)
		return
	}
	switch r.Method {
	case http.MethodGet:
		status, ok := s.appExec.Get(appID)
		if !ok {
			errorResponse(w, "No exec registration for "+appID, http.StatusNotFound)
			return
		}
		jsonResponse(w, status)
	case http.MethodPut:
		var reg appexec.Registration
		decoder := json.NewDecoder(io.LimitReader(r.Body, 64<<10))
		decoder.DisallowUnknownFields()
		if err := decoder.Decode(&reg); err != nil {
			errorResponse(w, "Invalid registration: "+err.Error(), http.StatusBadRequest)
			return
		}
		if reg.AppID == "" {
			reg.AppID = appID
		}
		if reg.AppID != appID {
			errorResponse(w, "appId does not match the path", http.StatusBadRequest)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
		defer cancel()
		status, err := s.appExec.Put(ctx, reg)
		var refused *appexec.ValidationError
		switch {
		case errors.As(err, &refused):
			errorResponse(w, err.Error(), http.StatusBadRequest)
		case err != nil:
			jsonStatusResponse(w, map[string]any{"error": err.Error(), "status": status}, http.StatusInternalServerError)
		default:
			jsonResponse(w, status)
		}
	case http.MethodDelete:
		jsonResponse(w, map[string]any{"removed": s.appExec.Delete(appID)})
	default:
		errorResponse(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

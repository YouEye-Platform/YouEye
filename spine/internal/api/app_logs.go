package api

import (
	"context"
	"net/http"
	"regexp"
	"strconv"
	"time"
)

// An app's recent log lines, redacted as the diagnostics report is (supportreport's redactor, taught this box's
// names, people and addresses): what an admin's AI agent reads through the Control Panel's agent door (`app_logs`).
// The command package supplies the reader (the log readers of `youeye logs` live there).

// AppLogPart is one container's lines: its name, its role in the app (main or a sidecar's name) and the text.
type AppLogPart struct {
	Container string `json:"container"`
	Role      string `json:"role"`
	Text      string `json:"text"`
	// Error: why this container's log could not be read (no console output yet, a stopped native app).
	Error string `json:"error,omitempty"`
}

// AppLogsReader reads the newest `lines` lines of each of an app's containers, already redacted. A nil slice and nil
// error: no such app.
type AppLogsReader func(ctx context.Context, appID string, lines int) ([]AppLogPart, error)

// SetAppLogs wires the reader.
func (s *Server) SetAppLogs(read AppLogsReader) { s.appLogsRead = read }

const (
	appLogsDefaultLines = 100
	appLogsMaxLines     = 500
	appLogsTimeout      = 30 * time.Second
)

var appLogsIDRe = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)

// GET /api/apps/logs?app=<id>&lines=<n> → {app, lines, redacted: true, containers: [AppLogPart]}; 404 for no app.
func (s *Server) handleAppLogs(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		errorResponse(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if s.appLogsRead == nil {
		errorResponse(w, "app logs are not available in this build", http.StatusNotImplemented)
		return
	}
	appID := r.URL.Query().Get("app")
	if !appLogsIDRe.MatchString(appID) {
		errorResponse(w, "app must be an app id", http.StatusBadRequest)
		return
	}
	lines := appLogsDefaultLines
	if raw := r.URL.Query().Get("lines"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 1 {
			errorResponse(w, "lines must be a positive number", http.StatusBadRequest)
			return
		}
		lines = min(n, appLogsMaxLines)
	}
	ctx, cancel := context.WithTimeout(r.Context(), appLogsTimeout)
	defer cancel()
	parts, err := s.appLogsRead(ctx, appID, lines)
	if err != nil {
		errorResponse(w, err.Error(), http.StatusInternalServerError)
		return
	}
	if parts == nil {
		errorResponse(w, "no app "+appID, http.StatusNotFound)
		return
	}
	jsonResponse(w, map[string]any{"app": appID, "lines": lines, "redacted": true, "containers": parts})
}

package api

import (
	"context"
	"net/http"
	"regexp"
	"strconv"
)

// One container's recent log lines, redacted, for the Control Panel's page of that container. As the app logs
// (app_logs.go), but for any container of the default project: YouEye's own parts and ones YouEye doesn't know too.

// Why a log has no text.
const (
	ContainerLogNone       = "no-log"     // nothing was ever written, or YouEye can't read it from outside
	ContainerLogStopped    = "stopped"    // a journal is only readable while the container runs
	ContainerLogUnreadable = "unreadable" // see Detail
)

// ContainerLog is one container's newest lines.
type ContainerLog struct {
	Name string `json:"name"`
	// Source: "console" (what its program printed) or "journal" (an app with a whole system in its container).
	Source string `json:"source"`
	Text   string `json:"text"`
	Reason string `json:"reason,omitempty"`
	Detail string `json:"detail,omitempty"`
}

// ContainerLogReader reads the newest lines of a container of the default project. Nil and no error: no such container.
type ContainerLogReader func(ctx context.Context, name string, lines int) (*ContainerLog, error)

// SetContainerLogs wires the reader.
func (s *Server) SetContainerLogs(read ContainerLogReader) { s.containerLogsRead = read }

var containerNameRe = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9-]{0,62}$`)

// GET /api/containers/logs?name=<container>&lines=<n> → {name, source, text, reason?, detail?, lines, redacted: true}
func (s *Server) handleContainerLogs(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		errorResponse(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if s.containerLogsRead == nil {
		errorResponse(w, "container logs are not available in this build", http.StatusNotImplemented)
		return
	}
	name := r.URL.Query().Get("name")
	if !containerNameRe.MatchString(name) {
		errorResponse(w, "name must be a container's name", http.StatusBadRequest)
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
	log, err := s.containerLogsRead(ctx, name, lines)
	if err != nil {
		errorResponse(w, err.Error(), http.StatusInternalServerError)
		return
	}
	if log == nil {
		errorResponse(w, "no container "+name, http.StatusNotFound)
		return
	}
	jsonResponse(w, struct {
		*ContainerLog
		Lines    int  `json:"lines"`
		Redacted bool `json:"redacted"`
	}{log, lines, true})
}

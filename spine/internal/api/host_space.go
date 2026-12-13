package api

import (
	"context"
	"net/http"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/hostspace"
)

// hostSpaceRead reads State, the running System image and Data (tests replace it).
var hostSpaceRead = func(ctx context.Context, now time.Time) hostspace.Report {
	return hostspace.Live().Read(ctx, now)
}

// handleHostSpace serves how much room State, the System image and Data have left
// (contracts/spine-cp/host-space.json), read when asked: statfs and one `zfs list`. An area that can't be read
// carries an error and no numbers; the answer is still 200.
func (s *Server) handleHostSpace(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		errorResponse(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	jsonResponse(w, hostSpaceRead(r.Context(), time.Now()))
}

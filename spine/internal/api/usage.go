package api

import (
	"context"
	"net/http"
	"time"
)

// UsageReader answers GET /api/appliance/usage (package usage).
type UsageReader interface {
	Usage(ctx context.Context, period string) (any, error)
}

// SetUsage wires the collector.
func (s *Server) SetUsage(read UsageReader) { s.usageRead = read }

const usageTimeout = 60 * time.Second

// GET /api/appliance/usage → what every container takes now and the last storage count; ?range=day|month|year → the
// history instead of the live numbers (contracts/spine-cp/usage.json, usage-history.json).
func (s *Server) handleUsage(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		errorResponse(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	period := r.URL.Query().Get("range")
	if period != "" && period != "day" && period != "month" && period != "year" {
		errorResponse(w, "range must be day, month or year", http.StatusBadRequest)
		return
	}
	if s.usageRead == nil {
		errorResponse(w, "usage is not measured in this build", http.StatusNotImplemented)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), usageTimeout)
	defer cancel()
	report, err := s.usageRead.Usage(ctx, period)
	if err != nil {
		errorResponse(w, err.Error(), http.StatusServiceUnavailable)
		return
	}
	jsonResponse(w, report)
}

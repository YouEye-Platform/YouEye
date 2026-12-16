package api

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"regexp"
	"time"

	"github.com/youeye-platform/YouEye/releasecache"
	"github.com/youeye-platform/YouEye/spine/internal/appliance"
	"github.com/youeye-platform/YouEye/spine/internal/logging"
	"github.com/youeye-platform/YouEye/spine/internal/networkchange"
	"github.com/youeye-platform/YouEye/spine/internal/systemupdate"
)

type CoreUpdateCandidate struct {
	Release         releasecache.CoreRelease `json:"release"`
	ManifestSHA256  string                   `json:"manifest_sha256"`
	RestartRequired bool                     `json:"restart_required"`
	// Behind is set when the channel head is older than the installed
	// release: the box never downgrades and waits for the channel.
	Behind  bool   `json:"behind,omitempty"`
	Message string `json:"message,omitempty"`
	// SteppingStone is set when Release is an intermediate release on the way
	// to ChannelHead, which this box can't install directly.
	SteppingStone bool `json:"stepping_stone,omitempty"`
	// ReinstallRequired is set when Release, the channel's head, can't be
	// installed as an update from this box (its minimum_release is above the
	// box's line and no stepping stone leads there): Message says to back up,
	// install it from its installer and restore. Nothing is offered.
	ReinstallRequired bool   `json:"reinstall_required,omitempty"`
	ChannelHead       string `json:"channel_head,omitempty"`
	// PostgresMove is set when a request for Release has the move-postgres
	// step (it installs something): the Control Panel's offer then says the
	// system database moves when that move is due.
	PostgresMove bool `json:"postgres_move,omitempty"`
}
type CoreUpdateRequest struct {
	RequestID      string `json:"request_id"`
	CommandID      string `json:"command_id"`
	ManifestSHA256 string `json:"manifest_sha256"`
}
type CoreUpdateActionResult struct {
	RequestID      string                              `json:"request_id"`
	ManifestSHA256 string                              `json:"manifest_sha256"`
	Phase          string                              `json:"phase"`
	Control        systemupdate.CoreControlObservation `json:"control"`
}
type CoreUpdateOperations interface {
	Check(context.Context) (CoreUpdateCandidate, error)
	Submit(context.Context, string, CoreUpdateRequest) (CoreUpdateActionResult, error)
}

func (s *Server) SetCoreUpdateOperations(operations CoreUpdateOperations) {
	s.coreUpdateOperations = operations
}

var coreAPIRequest = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`)
var coreAPIDigest = regexp.MustCompile(`^[a-f0-9]{64}$`)

func (s *Server) handleCoreUpdateCheck(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		errorResponse(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !s.runtimeCapabilityGuard(w, appliance.ActionImageUpdate) {
		return
	}
	if s.coreUpdateOperations == nil {
		errorResponse(w, "native core operations unavailable", http.StatusServiceUnavailable)
		return
	}
	candidate, err := s.coreUpdateOperations.Check(r.Context())
	if err != nil {
		code, message := releaseErrorCode(err)
		jsonStatusResponse(w, map[string]string{"error": message, "code": code}, http.StatusBadGateway)
		return
	}
	jsonResponse(w, candidate)
}

// How long an action waits for a gap in the pruning of finished updates, and how often it looks.
var (
	coreActionPruneWait = 90 * time.Second
	coreActionPrunePoll = 500 * time.Millisecond
)

func (s *Server) handleCoreUpdateAction(action string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			errorResponse(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if !s.runtimeCapabilityGuard(w, appliance.ActionImageUpdate) {
			return
		}
		if s.coreUpdateOperations == nil {
			errorResponse(w, "native core operations unavailable", http.StatusServiceUnavailable)
			return
		}
		var request CoreUpdateRequest
		decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
		decoder.DisallowUnknownFields()
		if decodeOne(decoder, &request) != nil || !coreAPIRequest.MatchString(request.RequestID) || !coreAPIRequest.MatchString(request.CommandID) || !coreAPIDigest.MatchString(request.ManifestSHA256) {
			errorResponse(w, "exact update, delivery and manifest identities required", http.StatusBadRequest)
			return
		}
		result, err := s.coreUpdateOperations.Submit(r.Context(), action, request)
		// The pruning of finished updates holds the coordinator lock for one finished request at a time. The
		// refused call has left it a request to yield (systemupdate: lock.wanted) and it ends its run after that
		// request: wait for that instead of refusing an Update or Cancel pressed just then.
		for deadline := time.Now().Add(coreActionPruneWait); err != nil && errors.Is(err, systemupdate.ErrCorePruning) && time.Now().Before(deadline); {
			select {
			case <-r.Context().Done():
				deadline = time.Time{}
			case <-time.After(coreActionPrunePoll):
				result, err = s.coreUpdateOperations.Submit(r.Context(), action, request)
			}
		}
		if errors.Is(err, networkchange.ErrPending) {
			jsonStatusResponse(w, map[string]string{"error": networkchange.ErrPending.Error(), "code": "network_change_pending"}, http.StatusConflict)
			return
		}
		if err != nil {
			// The answer names no cause (it may carry paths and identities); the journal does, or a refusal
			// leaves no trace anywhere (journalctl -u youeye | grep core-update).
			logging.LineAt(slog.LevelWarn, "core-update", request.RequestID, "%s of request %s was refused: %v", action, request.RequestID, err)
			errorResponse(w, "System action requires reconciliation; retain the same update and delivery IDs", http.StatusConflict)
			return
		}
		jsonResponse(w, result)
	}
}

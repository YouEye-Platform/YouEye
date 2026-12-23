package api

import (
	"encoding/json"
	"github.com/youeye-platform/YouEye/spine/internal/mdns"
	"io"
	"net/http"
)

var announcePath = mdns.StatePath

func (s *Server) handleLANAnnounce(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPut {
		errorResponse(w, "method not allowed", 405)
		return
	}
	var req struct {
		SMB         *bool   `json:"smb"`
		TimeMachine *string `json:"time_machine"`
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024))
	dec.DisallowUnknownFields()
	if dec.Decode(&req) != nil || dec.Decode(new(any)) != io.EOF || req.SMB == nil ||
		(req.TimeMachine != nil && (!*req.SMB || *req.TimeMachine != "Time Machine")) {
		errorResponse(w, "invalid Drive announcement", 400)
		return
	}
	state := mdns.Drive{SMB: *req.SMB}
	if req.TimeMachine != nil {
		state.TimeMachine = *req.TimeMachine
	}
	if err := state.Save(announcePath); err != nil {
		errorResponse(w, "could not save Drive announcement", 500)
		return
	}
	jsonResponse(w, state)
}

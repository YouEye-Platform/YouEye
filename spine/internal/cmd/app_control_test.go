package cmd

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/youeye-platform/YouEye/spine/internal/controlapi"
)

// A refused start or restart is told in the Control Panel's own words, not as its raw answer.
func TestAppControlShowsTheRefusalsOwnWords(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/apps/reader/control" {
			return // the check that the Control Panel answers
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusConflict)
		_, _ = w.Write([]byte(`{"error":"music in media/music is a link, not a folder","code":"folder-place","refusedPlace":{"place":"media/music"}}`))
	}))
	defer server.Close()
	old := controlClient
	defer func() { controlClient = old }()
	controlClient = controlapi.NewClientAt(server.URL, "token")
	for _, action := range []string{"start", "restart"} {
		command := newAppControlCmd(action)
		if err := command.RunE(command, []string{"reader"}); err == nil || err.Error() != "music in media/music is a link, not a folder" {
			t.Errorf("%s: err = %v", action, err)
		}
	}
}

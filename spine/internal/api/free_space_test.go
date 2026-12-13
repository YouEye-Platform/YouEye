package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
)

func TestHandleFreeSpace(t *testing.T) {
	old := freeSpaceRead
	t.Cleanup(func() { freeSpaceRead = old })
	asked := ""
	freeSpaceRead = func(path string) (uint64, error) { asked = path; return 4 << 30, nil }
	server := &Server{}

	response := httptest.NewRecorder()
	server.handleFreeSpace(response, httptest.NewRequest(http.MethodGet, "/api/appliance/free-space?path="+url.QueryEscape("/var/lib/youeye/backups"), nil))
	var got struct {
		Path      string `json:"path"`
		FreeBytes uint64 `json:"free_bytes"`
	}
	if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &got) != nil || got.FreeBytes != 4<<30 || asked != "/var/lib/youeye/backups" {
		t.Fatalf("GET: %d %s (asked %q)", response.Code, response.Body.String(), asked)
	}

	for _, path := range []string{"", "backups", "/etc", "/var/lib/youeye/../../etc", "/var/lib/youeyeX", "/var/lib/youeye/"} {
		asked = ""
		response = httptest.NewRecorder()
		server.handleFreeSpace(response, httptest.NewRequest(http.MethodGet, "/api/appliance/free-space?path="+url.QueryEscape(path), nil))
		if response.Code != http.StatusBadRequest || asked != "" {
			t.Fatalf("%q: %d %s", path, response.Code, response.Body.String())
		}
	}
	response = httptest.NewRecorder()
	server.handleFreeSpace(response, httptest.NewRequest(http.MethodPost, "/api/appliance/free-space?path=/var/lib/youeye", nil))
	if response.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST: %d", response.Code)
	}
}

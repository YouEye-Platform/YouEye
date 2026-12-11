package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/youeye-platform/YouEye/spine/internal/appliance"
	"github.com/youeye-platform/YouEye/spine/internal/config"
	"github.com/youeye-platform/YouEye/spine/internal/incus"
)

func TestIncusRebaseAPI(t *testing.T) {
	server := NewServer("test", config.Default())
	server.runtimeDetect = func() (appliance.RuntimeStatus, *appliance.Manifest, error) {
		return appliance.RuntimeStatus{Kind: appliance.RuntimeApplianceImage, ManifestValid: true}, &appliance.Manifest{}, nil
	}
	var asked []string
	server.containerRebaser = func(_ context.Context, name string) (incus.RebaseResult, error) {
		asked = append(asked, name)
		switch name {
		case "app-running":
			return incus.RebaseResult{}, &incus.RebaseRefusal{Message: "app-running is running; it must be stopped"}
		case "app-broken":
			return incus.RebaseResult{}, errors.New("unpacking the image's root: no space left")
		}
		return incus.RebaseResult{State: "rebased", Name: name, From: "old", To: "new", Release: "trixie"}, nil
	}
	post := func(body string) *httptest.ResponseRecorder {
		response := httptest.NewRecorder()
		server.mux.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/appliance/incus/rebase", strings.NewReader(body)))
		return response
	}
	response := post(`{"name":"app-notes"}`)
	var result incus.RebaseResult
	if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &result) != nil || result.State != "rebased" || result.Release != "trixie" {
		t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
	}
	var refusal map[string]string
	response = post(`{"name":"app-running"}`)
	if response.Code != http.StatusConflict || json.Unmarshal(response.Body.Bytes(), &refusal) != nil || refusal["code"] != "rebase_refused" || !strings.Contains(refusal["error"], "must be stopped") {
		t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
	}
	if response = post(`{"name":"app-broken"}`); response.Code != http.StatusInternalServerError || !strings.Contains(response.Body.String(), "no space left") {
		t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
	}
	// The System update's own containers and the recovery copies are never moved here; nothing is asked.
	for _, name := range []string{"youeye-control", "youeye-ui", "youeye-postgres", "youeye-caddy", "youeye-pihole", "youeye-pointer", "ye-rollback-0123-0"} {
		if response = post(`{"name":"` + name + `"}`); response.Code != http.StatusConflict {
			t.Fatalf("%s status=%d", name, response.Code)
		}
	}
	for _, body := range []string{`{}`, `{"name":"app-notes","image":"x"}`, `not json`} {
		if response = post(body); response.Code != http.StatusBadRequest {
			t.Fatalf("%s status=%d", body, response.Code)
		}
	}
	if strings.Join(asked, ",") != "app-notes,app-running,app-broken" {
		t.Fatalf("asked %v", asked)
	}
	response = httptest.NewRecorder()
	server.mux.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/appliance/incus/rebase", nil))
	if response.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET status=%d", response.Code)
	}
	server.runtimeDetect = func() (appliance.RuntimeStatus, *appliance.Manifest, error) {
		return appliance.RuntimeStatus{Kind: appliance.RuntimeMutableHost}, nil, nil
	}
	if response = post(`{"name":"app-notes"}`); response.Code != http.StatusConflict || len(asked) != 3 {
		t.Fatalf("development status=%d asked=%v", response.Code, asked)
	}
}

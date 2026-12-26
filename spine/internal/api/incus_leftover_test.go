package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/youeye-platform/YouEye/spine/internal/appliance"
	"github.com/youeye-platform/YouEye/spine/internal/config"
	"github.com/youeye-platform/YouEye/spine/internal/incus"
)

func TestIncusLeftoverPathAPI(t *testing.T) {
	server := NewServer("test", config.Default())
	server.runtimeDetect = func() (appliance.RuntimeStatus, *appliance.Manifest, error) {
		return appliance.RuntimeStatus{Kind: appliance.RuntimeApplianceImage, ManifestValid: true}, &appliance.Manifest{}, nil
	}
	var asked []string
	server.leftoverClearer = func(_ context.Context, pool, name string) (incus.LeftoverResult, error) {
		asked = append(asked, pool+"/"+name)
		switch name {
		case "app-busy":
			return incus.LeftoverResult{}, &incus.LeftoverRefusal{Status: http.StatusConflict, Path: "/p/app-busy", Message: "Incus has an instance named app-busy"}
		case "bad/name":
			return incus.LeftoverResult{}, &incus.LeftoverRefusal{Status: http.StatusBadRequest, Message: "invalid instance name"}
		}
		return incus.LeftoverResult{State: "removed", Path: "/p/" + name, Unmounted: 1}, nil
	}
	post := func(body string) *httptest.ResponseRecorder {
		response := httptest.NewRecorder()
		server.mux.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/appliance/incus/leftover-instance-path", strings.NewReader(body)))
		return response
	}
	response := post(`{"pool":"default","name":"app-memos"}`)
	var result incus.LeftoverResult
	if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &result) != nil || result.State != "removed" || result.Unmounted != 1 {
		t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
	}
	response = post(`{"pool":"default","name":"app-busy"}`)
	var refusal map[string]string
	if response.Code != http.StatusConflict || json.Unmarshal(response.Body.Bytes(), &refusal) != nil || refusal["path"] != "/p/app-busy" || !strings.Contains(refusal["error"], "instance named") {
		t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
	}
	if response = post(`{"pool":"default","name":"bad/name"}`); response.Code != http.StatusBadRequest {
		t.Fatalf("bad name status=%d", response.Code)
	}
	// A path is never taken from the caller.
	if response = post(`{"pool":"default","name":"app-memos","path":"/etc"}`); response.Code != http.StatusBadRequest {
		t.Fatalf("path field status=%d", response.Code)
	}
	if len(asked) != 3 {
		t.Fatalf("asked %v", asked)
	}
	response = httptest.NewRecorder()
	server.mux.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/appliance/incus/leftover-instance-path", nil))
	if response.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET status=%d", response.Code)
	}
	// Only on a sealed appliance image: elsewhere 409 appliance_required, nothing asked.
	server.runtimeDetect = func() (appliance.RuntimeStatus, *appliance.Manifest, error) {
		return appliance.RuntimeStatus{Kind: appliance.RuntimeMutableHost}, nil, nil
	}
	response = post(`{"pool":"default","name":"app-memos"}`)
	if response.Code != http.StatusConflict || len(asked) != 3 || !strings.Contains(response.Body.String(), `"appliance_required"`) {
		t.Fatalf("unsealed status=%d body=%s asked=%v", response.Code, response.Body.String(), asked)
	}
}

func TestIncusStoppedRootAPI(t *testing.T) {
	server := NewServer("test", config.Default())
	server.runtimeDetect = func() (appliance.RuntimeStatus, *appliance.Manifest, error) {
		return appliance.RuntimeStatus{Kind: appliance.RuntimeApplianceImage, ManifestValid: true}, &appliance.Manifest{}, nil
	}
	server.leftoverClearer = func(context.Context, string, string) (incus.LeftoverResult, error) {
		t.Fatal("the leftover path was cleared: that removes the instance's directory")
		return incus.LeftoverResult{}, nil
	}
	server.stoppedRootReleaser = func(_ context.Context, pool, name string) (incus.LeftoverResult, error) {
		if name == "app-on" {
			return incus.LeftoverResult{}, &incus.LeftoverRefusal{Status: http.StatusConflict, Path: "/p/app-on", Message: "Incus does not say that the container app-on is stopped (Running)"}
		}
		return incus.LeftoverResult{State: "released", Path: "/" + pool + "/" + name, Unmounted: 1}, nil
	}
	post := func(body string) *httptest.ResponseRecorder {
		response := httptest.NewRecorder()
		server.mux.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/appliance/incus/stopped-instance-root", strings.NewReader(body)))
		return response
	}
	response := post(`{"pool":"default","name":"app-memos"}`)
	var result incus.LeftoverResult
	if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &result) != nil || result.State != "released" || result.Path != "/default/app-memos" {
		t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
	}
	if response = post(`{"pool":"default","name":"app-on"}`); response.Code != http.StatusConflict || !strings.Contains(response.Body.String(), `"leftover_refused"`) {
		t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
	}
	server.runtimeDetect = func() (appliance.RuntimeStatus, *appliance.Manifest, error) {
		return appliance.RuntimeStatus{Kind: appliance.RuntimeMutableHost}, nil, nil
	}
	if response = post(`{"pool":"default","name":"app-memos"}`); response.Code != http.StatusConflict || !strings.Contains(response.Body.String(), `"appliance_required"`) {
		t.Fatalf("unsealed status=%d body=%s", response.Code, response.Body.String())
	}
}

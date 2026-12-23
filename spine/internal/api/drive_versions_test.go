package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/driveversions"
)

// driveVersionsTestHost has no youeye-drive and no mounts: Sync refuses (500), the rest answers.
func driveVersionsTestHost(t *testing.T) {
	t.Helper()
	dir := t.TempDir()
	old, oldList := driveVersionsHost, snapshotUseList
	t.Cleanup(func() { driveVersionsHost, snapshotUseList = old, oldList })
	driveVersionsHost = func() driveversions.Host {
		return driveversions.Host{
			Root: filepath.Join(dir, "versions"), RawRoot: filepath.Join(dir, "raw"), StateFile: filepath.Join(dir, "state.json"),
			Query: func(_ context.Context, path string, into any) (bool, error) {
				if path == "/1.0/storage-pools" {
					return false, json.Unmarshal([]byte(`[]`), into)
				}
				return true, nil
			},
			Run:       func(context.Context, string, ...string) error { return errors.New("no mounts here") },
			MountInfo: func() ([]byte, error) { return os.ReadFile("/dev/null") },
			Now:       time.Now,
		}
	}
	snapshotUseList = func(context.Context, string) (string, error) { return "", errors.New("no zfs here") }
}

func serveDriveVersions(handler http.HandlerFunc, method, path, body string) *httptest.ResponseRecorder {
	response := httptest.NewRecorder()
	handler(response, httptest.NewRequest(method, path, strings.NewReader(body)))
	return response
}

func TestHandleDriveVersions(t *testing.T) {
	driveVersionsTestHost(t)
	server := &Server{}
	if r := serveDriveVersions(server.handleDriveVersions, http.MethodGet, "/api/appliance/drive-versions", ""); r.Code != http.StatusOK ||
		!strings.Contains(r.Body.String(), `"mounted":[]`) {
		t.Fatalf("GET: %d %s", r.Code, r.Body.String())
	}
	for body, code := range map[string]int{
		`{"schema":"youeye.drive-versions.v1","volumes":[]}`:                                                   http.StatusInternalServerError, // no youeye-drive here
		`{"schema":"other","volumes":[]}`:                                                                      http.StatusBadRequest,
		`{"schema":"youeye.drive-versions.v1","volumes":[{"pool":"default","volume":"app-x","snapshots":[]}]}`: http.StatusBadRequest,
		`{"schema":"youeye.drive-versions.v1","volumes":[],"extra":1}`:                                         http.StatusBadRequest,
		`not json`: http.StatusBadRequest,
	} {
		if r := serveDriveVersions(server.handleDriveVersions, http.MethodPut, "/api/appliance/drive-versions", body); r.Code != code {
			t.Fatalf("PUT %s: %d %s", body, r.Code, r.Body.String())
		}
	}
	if r := serveDriveVersions(server.handleDriveVersions, http.MethodPost, "/api/appliance/drive-versions", "{}"); r.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST: %d", r.Code)
	}
}

func TestHandleDriveVersionsRelease(t *testing.T) {
	driveVersionsTestHost(t)
	server := &Server{}
	for body, code := range map[string]int{
		`{"pool":"default","volume":"ye-home-ada"}`:                                     http.StatusOK,
		`{"pool":"default","volume":"ye-home-ada","snapshots":["drive-20261221-1000"]}`: http.StatusOK,
		`{"pool":"default","volume":"ye-home-ada","snapshots":["../../etc"]}`:           http.StatusBadRequest,
		`{"pool":"default","volume":"app-jellyfin-config"}`:                             http.StatusBadRequest,
		`{"pool":"default","volume":"ye-home-ada","force":true}`:                        http.StatusBadRequest,
	} {
		if r := serveDriveVersions(server.handleDriveVersionsRelease, http.MethodPost, "/api/appliance/drive-versions/release", body); r.Code != code {
			t.Fatalf("POST %s: %d %s", body, r.Code, r.Body.String())
		}
	}
	if r := serveDriveVersions(server.handleDriveVersionsRelease, http.MethodGet, "/api/appliance/drive-versions/release", ""); r.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET: %d", r.Code)
	}
}

func TestHandleSnapshotUse(t *testing.T) {
	driveVersionsTestHost(t)
	server := &Server{}
	r := serveDriveVersions(server.handleSnapshotUse, http.MethodGet, "/api/appliance/storage/snapshot-use", "")
	var use driveversions.SnapshotUse
	if r.Code != http.StatusOK || json.Unmarshal(r.Body.Bytes(), &use) != nil || use.Schema != driveversions.SnapshotUseSchema || use.Volumes == nil {
		t.Fatalf("GET: %d %s", r.Code, r.Body.String())
	}
	if r := serveDriveVersions(server.handleSnapshotUse, http.MethodPost, "/api/appliance/storage/snapshot-use", ""); r.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST: %d", r.Code)
	}
}
